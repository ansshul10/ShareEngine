export type DesktopPlatformId = "windows" | "macos" | "linux";

export const RELEASES_LATEST_URL = "https://github.com/ansshul10/ShareEngine/releases/latest";
export const REPO_EXTENSION_README_URL =
  "https://github.com/ansshul10/ShareEngine/blob/main/README.md#3-browser-extension-appsextension";
export const REPO_MOBILE_URL =
  "https://github.com/ansshul10/ShareEngine/tree/main/apps/mobile";
export const REPO_LICENSE_URL =
  "https://github.com/ansshul10/ShareEngine/blob/main/LICENSE";
export const TURBO_PROTOCOL_START_URL = "shareengine://start";

export function detectDesktopPlatform(
  nav: { platform?: string; userAgent?: string } | undefined =
    typeof navigator !== "undefined" ? navigator : undefined,
): { id: DesktopPlatformId; label: string } {
  const hint = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`.toLowerCase();
  if (hint.includes("mac") || hint.includes("darwin")) {
    return { id: "macos", label: "macOS" };
  }
  if (hint.includes("linux") && !hint.includes("android")) {
    return { id: "linux", label: "Linux" };
  }
  return { id: "windows", label: "Windows" };
}

/**
 * Triggers the OS `shareengine://start` custom protocol handler without leaving the active tab,
 * then automatically invokes `onRetryConnect` after `retryDelayMs`.
 */
export function triggerTurboProtocolLaunch(
  onRetryConnect: (() => void | Promise<void>) | undefined,
  retryDelayMs = 1500,
): () => void {
  if (typeof document !== "undefined") {
    const link = document.createElement("a");
    link.href = TURBO_PROTOCOL_START_URL;
    link.rel = "noopener";
    link.className = "sr-only";
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      link.remove();
    }
  }
  if (!onRetryConnect) return () => {};
  const timer = globalThis.setTimeout(() => {
    void onRetryConnect();
  }, retryDelayMs);
  return () => globalThis.clearTimeout(timer);
}
