const RELOAD_GUARD_KEY = "se_chunk_reload_at";
const RELOAD_COOLDOWN_MS = 15_000;

let recoveryInFlight = false;

export function canAttemptChunkRecovery(now = Date.now()): boolean {
  if (typeof window === "undefined") return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  try {
    const raw = window.sessionStorage.getItem(RELOAD_GUARD_KEY);
    if (raw) {
      const prev = Number.parseInt(raw, 10);
      if (Number.isFinite(prev) && now - prev < RELOAD_COOLDOWN_MS) {
        return false;
      }
    }
    window.sessionStorage.setItem(RELOAD_GUARD_KEY, String(now));
    return true;
  } catch {
    return true;
  }
}

export async function recoverFromStaleChunk(): Promise<boolean> {
  if (recoveryInFlight || !canAttemptChunkRecovery()) {
    return false;
  }
  recoveryInFlight = true;
  try {
    if (typeof caches !== "undefined") {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith("se-shell-") || k.startsWith("se-assets-"))
          .map((k) => caches.delete(k)),
      );
    }
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      const reg = await navigator.serviceWorker.getRegistration().catch(() => undefined);
      await reg?.update().catch(() => {});
      if (reg?.waiting) {
        reg.waiting.postMessage({ type: "SKIP_WAITING" });
      }
    }
  } catch {
    // Best-effort cache cleanup prior to hard navigation
  }
  window.location.reload();
  return true;
}

export function installChunkRecovery(): () => void {
  if (typeof window === "undefined") return () => {};
  const onPreloadError = (ev: Event) => {
    ev.preventDefault();
    void recoverFromStaleChunk();
  };
  window.addEventListener("vite:preloadError", onPreloadError);
  return () => window.removeEventListener("vite:preloadError", onPreloadError);
}

