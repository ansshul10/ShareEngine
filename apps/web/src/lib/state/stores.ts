import type { PeerInfo, TransferFileMeta } from "$lib/proto/index.js";
import type { SpeedUnit } from "./format.js";
import type { SpeedDoctorDiagnosis } from "./speed-doctor.js";
import type { TransferStatus } from "./transfer-machine.js";

export type ThemeChoice = "dark" | "light" | "system";

export interface Store<T> {
  subscribe: (run: (value: T) => void) => () => void;
  set: (value: T) => void;
  update: (fn: (value: T) => T) => void;
  get: () => T;
}

export function createStore<T>(initial: T): Store<T> {
  let value = initial;
  const subs = new Set<(val: T) => void>();
  return {
    subscribe(run) {
      subs.add(run);
      run(value);
      return () => subs.delete(run);
    },
    set(next) {
      value = next;
      for (const fn of subs) fn(value);
    },
    update(fn) {
      value = fn(value);
      for (const fnSub of subs) fnSub(value);
    },
    get: () => value,
  };
}

export interface SettingsState {
  deviceName: string;
  unit: SpeedUnit;
  allowStun: boolean;
}

function loadSettings(): SettingsState {
  if (typeof localStorage === "undefined") {
    return { deviceName: "This device", unit: "MB/s", allowStun: false };
  }
  try {
    const raw = localStorage.getItem("se_settings");
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SettingsState>;
      return {
        deviceName: typeof parsed.deviceName === "string" && parsed.deviceName.trim() ? parsed.deviceName : defaultDeviceName(),
        unit: parsed.unit === "Mbps" ? "Mbps" : "MB/s",
        allowStun: parsed.allowStun === true,
      };
    }
  } catch {
    // ignore storage errors
  }
  return { deviceName: defaultDeviceName(), unit: "MB/s", allowStun: false };
}

function defaultDeviceName(): string {
  if (typeof navigator === "undefined") return "ShareEngine Device";
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return "Android Phone";
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Macintosh/i.test(ua)) return "Mac";
  if (/Windows/i.test(ua)) return "Windows PC";
  if (/Linux/i.test(ua)) return "Linux PC";
  return "ShareEngine Device";
}

export const settingsStore = createStore<SettingsState>(loadSettings());

export function updateSettings(patch: Partial<SettingsState>): void {
  settingsStore.update((prev) => {
    const next = { ...prev, ...patch };
    if (typeof localStorage !== "undefined") {
      localStorage.setItem("se_settings", JSON.stringify(next));
    }
    return next;
  });
}

function loadThemeChoice(): ThemeChoice {
  if (typeof localStorage === "undefined") return "dark";
  const stored = localStorage.getItem("se_theme");
  if (stored === "light" || stored === "dark" || stored === "system") return stored;
  return "dark";
}

export const themeStore = createStore<ThemeChoice>(loadThemeChoice());

export function applyTheme(choice: ThemeChoice): void {
  themeStore.set(choice);
  if (typeof localStorage !== "undefined") {
    localStorage.setItem("se_theme", choice);
  }
  if (typeof document === "undefined") return;
  const resolved =
    choice === "system"
      ? window.matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark"
      : choice;
  document.documentElement.setAttribute("data-theme", resolved);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content", resolved === "light" ? "#F5F4EB" : "#111111");
  }
}

export interface HistoryEntry {
  id: string;
  timestamp: number;
  direction: "send" | "receive";
  peerName: string;
  fileName: string;
  fileSize: number;
  status: "done" | "failed" | "canceled";
  avgBytesPerSec: number | null;
}

const HISTORY_KEY = "se_history";

function loadHistory(): HistoryEntry[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    return raw ? (JSON.parse(raw) as HistoryEntry[]) : [];
  } catch {
    return [];
  }
}

export const historyStore = createStore<HistoryEntry[]>(loadHistory());

export function appendHistory(entry: HistoryEntry): void {
  historyStore.update((items) => {
    const next = [entry, ...items].slice(0, 100);
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
    }
    return next;
  });
}

export function clearHistory(): void {
  historyStore.set([]);
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem(HISTORY_KEY);
  }
}

export interface SignalConnectionState {
  connected: boolean;
  sessionId: string | null;
  roomCode: string | null;
  roomCodeExpiresAt: number | null;
  error: string | null;
}

export const signalStateStore = createStore<SignalConnectionState>({
  connected: false,
  sessionId: null,
  roomCode: null,
  roomCodeExpiresAt: null,
  error: null,
});

export const peersStore = createStore<PeerInfo[]>([]);

export interface ActiveTransferView {
  transferId: number | null;
  status: TransferStatus;
  direction: "send" | "receive" | null;
  peer: PeerInfo | null;
  file: TransferFileMeta | null;
  bytesTransferred: number;
  totalBytes: number;
  speedBytesPerSec: number | null;
  etaSeconds: number | null;
  peerConnections: number;
  pathBadge: "Verified on your network" | "Router NAT path" | null;
  diagnosis: SpeedDoctorDiagnosis | null;
  error: string | null;
  liveAnnouncement: string;
  storageAvailableBytes: number | null;
  storageInsufficient: boolean;
  downloadUrl: string | null;
  downloadName: string | null;
  savedViaFsa: boolean;
}

export const INITIAL_TRANSFER_VIEW: ActiveTransferView = {
  transferId: null,
  status: "idle",
  direction: null,
  peer: null,
  file: null,
  bytesTransferred: 0,
  totalBytes: 0,
  speedBytesPerSec: null,
  etaSeconds: null,
  peerConnections: 2,
  pathBadge: null,
  diagnosis: null,
  error: null,
  liveAnnouncement: "",
  storageAvailableBytes: null,
  storageInsufficient: false,
  downloadUrl: null,
  downloadName: null,
  savedViaFsa: false,
};

export const transferStore = createStore<ActiveTransferView>(INITIAL_TRANSFER_VIEW);

