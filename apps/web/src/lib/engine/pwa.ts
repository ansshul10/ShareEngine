import {
  completedTransfersCountStore,
  createStore,
  sharedDraftFilesStore,
} from "$lib/state/stores.js";

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export interface PwaState {
  updateAvailable: boolean;
  canPromptInstall: boolean;
}

export const pwaStateStore = createStore<PwaState>({
  updateAvailable: false,
  canPromptInstall: false,
});

let waitingWorker: ServiceWorker | null = null;
let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
let installDismissed = false;

function refreshInstallFlag(): void {
  const ready =
    !installDismissed &&
    deferredInstallPrompt !== null &&
    completedTransfersCountStore.get() >= 1;
  pwaStateStore.update((s) => ({ ...s, canPromptInstall: ready }));
}

export function applyServiceWorkerUpdate(): void {
  if (waitingWorker) {
    waitingWorker.postMessage({ type: "SKIP_WAITING" });
  } else {
    window.location.reload();
  }
}

export async function triggerPwaInstall(): Promise<void> {
  if (!deferredInstallPrompt) return;
  try {
    await deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
  } finally {
    deferredInstallPrompt = null;
    refreshInstallFlag();
  }
}

export function dismissPwaInstall(): void {
  installDismissed = true;
  refreshInstallFlag();
}

async function consumeSharedTargetDraft(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const params = new URLSearchParams(window.location.search);
  if (params.get("shared") !== "1") return;

  await new Promise<void>((resolve) => {
    try {
      const req = indexedDB.open("se_share_target_v1", 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains("drafts")) {
          req.result.createObjectStore("drafts");
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction("drafts", "readwrite");
        const store = tx.objectStore("drafts");
        const getReq = store.get("latest");
        getReq.onsuccess = () => {
          const val = getReq.result as
            | { files?: File[]; title?: string; text?: string; url?: string }
            | undefined;
          if (val && ((val.files && val.files.length > 0) || val.text || val.url)) {
            sharedDraftFilesStore.set({
              files: val.files ?? [],
              ...(val.text ? { text: val.text } : {}),
              ...(val.url ? { url: val.url } : {}),
            });
            store.delete("latest");
          }
        };
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          resolve();
        };
      };
      req.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function initPwa(): void {
  void consumeSharedTargetDraft();

  window.addEventListener("beforeinstallprompt", (ev) => {
    ev.preventDefault();
    deferredInstallPrompt = ev as BeforeInstallPromptEvent;
    refreshInstallFlag();
  });

  completedTransfersCountStore.subscribe(() => {
    refreshInstallFlag();
  });

  if (!("serviceWorker" in navigator)) return;

  let refreshing = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (refreshing) return;
    refreshing = true;
    window.location.reload();
  });

  void navigator.serviceWorker
    .register("/sw.js")
    .then((reg) => {
      if (reg.waiting) {
        waitingWorker = reg.waiting;
        pwaStateStore.update((s) => ({ ...s, updateAvailable: true }));
      }
      reg.addEventListener("updatefound", () => {
        const nextWorker = reg.installing;
        if (!nextWorker) return;
        nextWorker.addEventListener("statechange", () => {
          if (nextWorker.state === "installed" && navigator.serviceWorker.controller) {
            waitingWorker = nextWorker;
            pwaStateStore.update((s) => ({ ...s, updateAvailable: true }));
          }
        });
      });
    })
    .catch(() => {
      // ignore registration issues in restricted environments
    });
}
