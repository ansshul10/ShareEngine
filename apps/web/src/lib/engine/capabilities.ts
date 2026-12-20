export interface CapabilityRow {
  id: string;
  label: string;
  detected: boolean;
  detectedText: string;
  chromeEdge: string;
  firefox: string;
  safariIos: string;
}

export function detectCapabilityMatrix(): CapabilityRow[] {
  const win = typeof window !== "undefined" ? (window as unknown as Record<string, unknown>) : {};
  const nav = typeof navigator !== "undefined" ? (navigator as unknown as Record<string, unknown>) : {};
  const hasWebRtc = typeof RTCPeerConnection !== "undefined";
  const hasFsaFile = typeof win.showSaveFilePicker === "function";
  const hasFsaDir = typeof win.showDirectoryPicker === "function";
  const hasOpfs =
    typeof navigator !== "undefined" &&
    typeof navigator.storage?.getDirectory === "function";
  const isCrossOriginIsolated =
    typeof globalThis !== "undefined" &&
    Boolean((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated);
  const hasSab = typeof SharedArrayBuffer !== "undefined" && isCrossOriginIsolated;
  const hasWakeLock = "wakeLock" in nav;
  const hasClipboard =
    typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function";
  const hasCryptoEd25519 =
    typeof crypto !== "undefined" && typeof crypto.subtle !== "undefined";
  const hasServiceWorker = "serviceWorker" in nav;
  const isMobileUa =
    typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);

  return [
    {
      id: "parallel-webrtc",
      label: "Parallel WebRTC PeerConnections",
      detected: hasWebRtc,
      detectedText: hasWebRtc ? "Supported" : "Unavailable",
      chromeEdge: "Yes (1-8)",
      firefox: "Yes (1-8)",
      safariIos: "Yes (probed)",
    },
    {
      id: "fsa-save",
      label: "Save directly to disk (File / Folder Picker)",
      detected: hasFsaFile && hasFsaDir,
      detectedText: hasFsaFile && hasFsaDir ? "Supported" : "OPFS / ZIP64 fallback",
      chromeEdge: "Yes",
      firefox: "OPFS then save",
      safariIos: "OPFS then save",
    },
    {
      id: "opfs",
      label: "OPFS SyncAccessHandle (4 MiB aligned writes)",
      detected: hasOpfs,
      detectedText: hasOpfs ? "Available" : "Unavailable",
      chromeEdge: "Yes",
      firefox: "Yes",
      safariIos: "Yes (15.2+)",
    },
    {
      id: "sab-blake3",
      label: "Threaded BLAKE3 WASM (COOP/COEP + SharedArrayBuffer)",
      detected: hasSab,
      detectedText: hasSab ? "Threaded pool" : "Single-worker fallback",
      chromeEdge: "Yes",
      firefox: "Yes",
      safariIos: "Single-worker / SAB",
    },
    {
      id: "device-crypto",
      label: "Device signing keys (Ed25519 / ECDSA P-256)",
      detected: hasCryptoEd25519,
      detectedText: hasCryptoEd25519 ? "WebCrypto ready" : "Unavailable",
      chromeEdge: "Ed25519 / P-256",
      firefox: "Ed25519 / P-256",
      safariIos: "Ed25519 / P-256",
    },
    {
      id: "wakelock",
      label: "Screen Wake Lock during active transfers",
      detected: hasWakeLock,
      detectedText: hasWakeLock ? "Available" : "Unsupported",
      chromeEdge: "Yes",
      firefox: "Yes",
      safariIos: "Partial (16.4+)",
    },
    {
      id: "clipboard",
      label: "One-click Copy & Clipboard snippets",
      detected: hasClipboard,
      detectedText: hasClipboard ? "Available" : "Prompt / Manual",
      chromeEdge: "Yes",
      firefox: "Yes (gesture)",
      safariIos: "Yes (gesture)",
    },
    {
      id: "pwa-share",
      label: "Offline PWA & Web Share Target",
      detected: hasServiceWorker,
      detectedText: hasServiceWorker ? "Service Worker ready" : "Standard web tab",
      chromeEdge: "Android + Desktop",
      firefox: "Standard PWA",
      safariIos: "Home Screen PWA",
    },
    {
      id: "turbo-agent",
      label: "Turbo desktop helper (127.0.0.1 loopback)",
      detected: !isMobileUa,
      detectedText: isMobileUa ? "Desktop only" : "Ready via explicit connect",
      chromeEdge: "Yes (Local Network Access prompt)",
      firefox: "Supported",
      safariIos: "Not supported",
    },
  ];
}

