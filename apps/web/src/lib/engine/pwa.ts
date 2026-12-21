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

const UPDATE_CHECK_INTERVAL_MS = 3 * 60 * 1000;
const MIN_UPDATE_CHECK_GAP_MS = 15_000;

let waitingWorker: ServiceWorker | null = null;
let activeRegistration: ServiceWorkerRegistration | null = null;
let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
let installDismissed = false;
let lastUpdateCheckAt = 0;
let hadControllerAtInit = false;
let controllerReloading = false;
let reloadFallbackTimer: number | null = null;

function refreshInstallFlag(): void {
  const ready =
    !installDismissed &&
    deferredInstallPrompt !== null &&
    completedTransfersCountStore.get() >= 1;
  pwaStateStore.update((s) => ({ ...s, canPromptInstall: ready }));
}

export function getLocalBuildId(): string | null {
  if (typeof document === "undefined") return null;
  const meta = document.querySelector('meta[name="se-build"]');
  const value = meta?.getAttribute("content")?.trim() ?? "";
  if (!value || value === "__SE_BUILD_ID__" || value === "dev") {
    return null;
  }
  return value;
}

function markUpdateAvailable(worker: ServiceWorker | null): void {
  if (worker) {
    waitingWorker = worker;
  }
  pwaStateStore.update((s) => (s.updateAvailable ? s : { ...s, updateAvailable: true }));
}

async function clearShellCachesAndReload(): Promise<void> {
  if (reloadFallbackTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(reloadFallbackTimer);
    reloadFallbackTimer = null;
  }
  try {
    if (typeof caches !== "undefined") {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => k.startsWith("se-shell-")).map((k) => caches.delete(k)),
      );
    }
  } catch {
    // Ignore cache storage cleanup errors
  }
  if (typeof window !== "undefined") {
    window.location.reload();
  }
}

export function applyServiceWorkerUpdate(): void {
  if (waitingWorker) {
    waitingWorker.postMessage({ type: "SKIP_WAITING" });
    if (typeof window !== "undefined") {
      if (reloadFallbackTimer !== null) {
        window.clearTimeout(reloadFallbackTimer);
      }
      reloadFallbackTimer = window.setTimeout(() => {
        void clearShellCachesAndReload();
      }, 1500);
    }
    return;
  }
  void clearShellCachesAndReload();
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

function sanitizeExtText(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length && out.length < 65536; i++) {
    const c = raw.charCodeAt(i);
    if ((c <= 0x1f && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) continue;
    out += raw[i];
  }
  return out.trim();
}

function consumeExtensionFragmentDraft(): void {
  if (typeof window === "undefined") return;
  const hash = window.location.hash || "";
  if (!hash.startsWith("#se-ext=")) return;
  try {
    const b64url = hash.slice("#se-ext=".length);
    const b64 =
      b64url.replaceAll("-", "+").replaceAll("_", "/") +
      "=".repeat((4 - (b64url.length % 4)) % 4);
    const json = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
    const parsed = JSON.parse(json) as { text?: string; url?: string };
    let safeUrl: string | undefined;
    if (typeof parsed.url === "string") {
      try {
        const u = new URL(parsed.url);
        if (u.protocol === "http:" || u.protocol === "https:") {
          safeUrl = u.toString();
        }
      } catch {
        // ignore invalid url
      }
    }
    const safeText = typeof parsed.text === "string" ? sanitizeExtText(parsed.text) : undefined;
    if (safeUrl || safeText) {
      sharedDraftFilesStore.set({
        files: [],
        ...(safeText ? { text: safeText } : {}),
        ...(safeUrl ? { url: safeUrl } : {}),
      });
    }
  } catch {
    // ignore malformed fragment
  } finally {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }
}

export function attachRegistrationWatchers(reg: ServiceWorkerRegistration): void {
  activeRegistration = reg;
  if (reg.waiting) {
    markUpdateAvailable(reg.waiting);
  }

  const watchInstalling = (worker: ServiceWorker | null): void => {
    if (!worker) return;
    worker.addEventListener("statechange", () => {
      const hasActiveController =
        hadControllerAtInit ||
        (typeof navigator !== "undefined" && Boolean(navigator.serviceWorker?.controller));
      if (worker.state === "installed" && hasActiveController) {
        markUpdateAvailable(worker);
      }
    });
  };

  if (reg.installing) {
    watchInstalling(reg.installing);
  }

  reg.addEventListener("updatefound", () => {
    watchInstalling(reg.installing);
  });
}

export async function checkVersionManifest(
  fetchImpl: typeof fetch = fetch,
  localBuildIdOverride?: string | null,
): Promise<boolean> {
  const localBuild =
    localBuildIdOverride !== undefined ? localBuildIdOverride : getLocalBuildId();
  if (!localBuild) return false;

  try {
    const res = await fetchImpl("/version.json", { cache: "no-store" });
    if (!res.ok) return false;
    const data = (await res.json()) as { build?: unknown };
    if (typeof data.build === "string" && data.build.length > 0 && data.build !== localBuild) {
      markUpdateAvailable(activeRegistration?.waiting ?? waitingWorker);
      if (activeRegistration) {
        void activeRegistration.update().catch(() => {});
      }
      return true;
    }
  } catch {
    // Ignore transient network or offline errors
  }
  return false;
}

export async function checkForAppUpdate(force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastUpdateCheckAt < MIN_UPDATE_CHECK_GAP_MS) {
    return;
  }
  lastUpdateCheckAt = now;

  if (activeRegistration) {
    try {
      await activeRegistration.update();
    } catch {
      // Ignore update errors while offline
    }
    if (activeRegistration.waiting) {
      markUpdateAvailable(activeRegistration.waiting);
    }
  }

  await checkVersionManifest();
}

export function resetPwaStateForTest(): void {
  waitingWorker = null;
  activeRegistration = null;
  lastUpdateCheckAt = 0;
  hadControllerAtInit = false;
  controllerReloading = false;
  if (reloadFallbackTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(reloadFallbackTimer);
    reloadFallbackTimer = null;
  }
  pwaStateStore.set({ updateAvailable: false, canPromptInstall: false });
}

export function initPwa(): () => void {
  void consumeSharedTargetDraft();
  consumeExtensionFragmentDraft();
  window.addEventListener("hashchange", consumeExtensionFragmentDraft);

  const onBeforeInstallPrompt = (ev: Event) => {
    ev.preventDefault();
    deferredInstallPrompt = ev as BeforeInstallPromptEvent;
    refreshInstallFlag();
  };
  window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);

  const unsubCompleted = completedTransfersCountStore.subscribe(() => {
    refreshInstallFlag();
  });

  const onVisibilityOrFocus = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      return;
    }
    void checkForAppUpdate(false);
  };
  const onOnline = () => {
    void checkForAppUpdate(true);
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityOrFocus);
  }
  window.addEventListener("focus", onVisibilityOrFocus);
  window.addEventListener("online", onOnline);
  const pollTimer = window.setInterval(() => {
    if (typeof document === "undefined" || document.visibilityState === "visible") {
      void checkForAppUpdate(false);
    }
  }, UPDATE_CHECK_INTERVAL_MS);

  const cleanupFns = () => {
    window.removeEventListener("hashchange", consumeExtensionFragmentDraft);
    window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityOrFocus);
    }
    window.removeEventListener("focus", onVisibilityOrFocus);
    window.removeEventListener("online", onOnline);
    window.clearInterval(pollTimer);
    unsubCompleted();
  };

  if (!("serviceWorker" in navigator)) {
    void checkVersionManifest();
    return cleanupFns;
  }

  hadControllerAtInit = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadControllerAtInit || controllerReloading) return;
    controllerReloading = true;
    if (reloadFallbackTimer !== null) {
      window.clearTimeout(reloadFallbackTimer);
      reloadFallbackTimer = null;
    }
    window.location.reload();
  });

  void navigator.serviceWorker
    .register("/sw.js", { updateViaCache: "none" })
    .then((reg) => {
      attachRegistrationWatchers(reg);
      void checkForAppUpdate(true);
    })
    .catch(() => {
      void checkVersionManifest();
    });

  return cleanupFns;
}
