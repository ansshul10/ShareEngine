import type {
  PeerInfo,
  TransferFileMeta,
  TransferManifestSummary,
  TurboLanCaps,
  TurboPeerInfo,
} from "$lib/proto/index.js";
import type { CompressionSetting } from "$lib/engine/compression.js";
import {
  appendHistoryToIdb,
  clearHistoryFromIdb,
  loadHistoryFromIdb,
  type HistoryRecord,
} from "$lib/engine/history-store.js";
import type { ResumeTransferRecord } from "$lib/engine/resume-store.js";
import type { TrustedDeviceRecord } from "$lib/engine/trusted-store.js";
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
  compression: CompressionSetting;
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

export function loadSettings(): SettingsState {
  if (typeof localStorage === "undefined") {
    return { deviceName: "This device", unit: "MB/s", allowStun: true, compression: "auto" };
  }
  try {
    const raw = localStorage.getItem("se_settings");
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SettingsState>;
      const compression: CompressionSetting =
        parsed.compression === "off" || parsed.compression === "on" ? parsed.compression : "auto";
      return {
        deviceName:
          typeof parsed.deviceName === "string" && parsed.deviceName.trim()
            ? parsed.deviceName
            : defaultDeviceName(),
        unit: parsed.unit === "Mbps" ? "Mbps" : "MB/s",
        allowStun: parsed.allowStun !== false,
        compression,
      };
    }
  } catch {
    // ignore storage errors
  }
  return { deviceName: defaultDeviceName(), unit: "MB/s", allowStun: true, compression: "auto" };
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

export type HistoryEntry = HistoryRecord;

const COMPLETED_COUNT_KEY = "se_completed_transfers";

function loadCompletedCount(): number {
  if (typeof localStorage === "undefined") return 0;
  const val = Number.parseInt(localStorage.getItem(COMPLETED_COUNT_KEY) ?? "0", 10);
  return Number.isFinite(val) && val >= 0 ? val : 0;
}

export const completedTransfersCountStore = createStore<number>(loadCompletedCount());

export function incrementCompletedTransfers(): void {
  completedTransfersCountStore.update((n) => {
    const next = n + 1;
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(COMPLETED_COUNT_KEY, String(next));
    }
    return next;
  });
}

export const historyStore = createStore<HistoryEntry[]>([]);

export async function refreshHistoryStore(): Promise<void> {
  const entries = await loadHistoryFromIdb();
  historyStore.set(entries);
}

export function appendHistory(entry: HistoryEntry): void {
  historyStore.update((items) => [entry, ...items.filter((i) => i.id !== entry.id)].slice(0, 500));
  void appendHistoryToIdb(entry).then((next) => historyStore.set(next));
  if (entry.status === "done") {
    incrementCompletedTransfers();
  }
}

export function clearHistory(): void {
  historyStore.set([]);
  void clearHistoryFromIdb();
}

export interface RoomNoticeState {
  kind: "info" | "success" | "error";
  text: string;
}

export interface SignalConnectionState {
  connected: boolean;
  sessionId: string | null;
  roomCode: string | null;
  roomCodeExpiresAt: number | null;
  roomAction: "idle" | "creating" | "joining";
  roomNotice: RoomNoticeState | null;
  error: string | null;
}

export const signalStateStore = createStore<SignalConnectionState>({
  connected: false,
  sessionId: null,
  roomCode: null,
  roomCodeExpiresAt: null,
  roomAction: "idle",
  roomNotice: null,
  error: null,
});

export function clearRoomNotice(): void {
  const cur = signalStateStore.get();
  if (cur.roomNotice && cur.roomAction === "idle") {
    signalStateStore.update((s) => ({ ...s, roomNotice: null, error: null }));
  }
}

export function expireRoomCodeIfNeeded(): void {
  const cur = signalStateStore.get();
  if (cur.roomCode && cur.roomCodeExpiresAt && Date.now() >= cur.roomCodeExpiresAt) {
    signalStateStore.update((s) => ({
      ...s,
      roomCode: null,
      roomCodeExpiresAt: null,
      roomNotice: {
        kind: "info",
        text: "Previous room code expired (5 min limit). Create a new code if needed.",
      },
    }));
  }
}

export const peersStore = createStore<PeerInfo[]>([]);
export const resumableStore = createStore<ResumeTransferRecord[]>([]);
export const trustedDevicesStore = createStore<TrustedDeviceRecord[]>([]);
export const sharedDraftFilesStore = createStore<{ files: File[]; text?: string; url?: string } | null>(null);

export interface PendingPairingPrompt {
  pairingId: string;
  direction: "outgoing" | "incoming";
  peer: PeerInfo;
  initiatorName: string;
  sasDigest: string;
  sasWords: string[];
  remoteConfirmed: boolean;
  localConfirmed: boolean;
}

export const pairingPromptStore = createStore<PendingPairingPrompt | null>(null);

export interface BroadcastRecipientView {
  peerId: string;
  peerName: string;
  status: "offered" | "accepted" | "transferring" | "paused" | "verifying" | "done" | "declined" | "failed";
  bytesTransferred: number;
  verifiedBlocks: number;
  totalBytes: number;
  speedBytesPerSec: number;
  verifiedIntegrity: boolean;
  paced?: boolean;
  errorReason?: string;
}

export interface TurboIncomingOfferView {
  transferId: number;
  senderDeviceId: string;
  senderName: string;
  rootName: string;
  entryCount: number;
  totalBytes: number;
  sasWords: string[];
  verified: boolean;
  autoAccepted: boolean;
}

export interface TurboViewState {
  status: "disconnected" | "connecting" | "connected" | "denied" | "unavailable";
  port: number | null;
  deviceId: string | null;
  deviceName: string | null;
  certFp: string | null;
  transport: "tcpTls" | "quic" | null;
  startAtLogin: boolean;
  downloadDir: string;
  lanTlsConfigured: boolean;
  lanHttps: TurboLanCaps | null;
  peers: TurboPeerInfo[];
  eventChannel: "ws" | "sse" | null;
  error: string | null;
  incomingOffer: TurboIncomingOfferView | null;
}

export const INITIAL_TURBO_VIEW: TurboViewState = {
  status: "disconnected",
  port: null,
  deviceId: null,
  deviceName: null,
  certFp: null,
  transport: null,
  startAtLogin: false,
  downloadDir: "",
  lanTlsConfigured: false,
  lanHttps: null,
  peers: [],
  eventChannel: null,
  error: null,
  incomingOffer: null,
};

export const turboStore = createStore<TurboViewState>(INITIAL_TURBO_VIEW);

export interface ActiveTransferView {
  transferId: number | null;
  status: TransferStatus;
  mode: "web" | "turbo" | "one-sided-turbo";
  usesLocalTurboDisk: boolean;
  turboTransport: "tcpTls" | "quic" | null;
  turboStreams: number;
  turboSavePath: string | null;
  direction: "send" | "receive" | null;
  offerKind: "bundle" | "text";
  peer: PeerInfo | null;
  file: TransferFileMeta | null;
  manifest: TransferManifestSummary | null;
  bytesTransferred: number;
  totalBytes: number;
  startedAtMs: number | null;
  durationMs: number | null;
  speedBytesPerSec: number | null;
  best1sBps: number | null;
  probeCapacityBps: number | null;
  linkEfficiencyPct: number | null;
  etaSeconds: number | null;
  peerConnections: number;
  pathBadge: "Verified on your network" | "Router NAT path" | null;
  diagnosis: SpeedDoctorDiagnosis | null;
  compressionNote: string | null;
  verifiedBlocks: number;
  totalBlocks: number;
  verifiedIntegrity: boolean;
  rootHashHex: string | null;
  error: string | null;
  liveAnnouncement: string;
  storageAvailableBytes: number | null;
  storageInsufficient: boolean;
  downloadUrl: string | null;
  downloadName: string | null;
  savedViaFsa: boolean;
  savedViaDirectory: boolean;
  textPayload: string | null;
  textSafeUrl: string | null;
  sasWords: string[] | null;
  peerTrusted: boolean;
  peerAutoAccepted: boolean;
  senderAllowStun: boolean;
  canRetryWithStun: boolean;
  keyMismatchWarning: string | null;
  broadcastRecipients: BroadcastRecipientView[];
}

export const INITIAL_TRANSFER_VIEW: ActiveTransferView = {
  transferId: null,
  status: "idle",
  mode: "web",
  usesLocalTurboDisk: false,
  turboTransport: null,
  turboStreams: 4,
  turboSavePath: null,
  direction: null,
  offerKind: "bundle",
  peer: null,
  file: null,
  manifest: null,
  bytesTransferred: 0,
  totalBytes: 0,
  startedAtMs: null,
  durationMs: null,
  speedBytesPerSec: null,
  best1sBps: null,
  probeCapacityBps: null,
  linkEfficiencyPct: null,
  etaSeconds: null,
  peerConnections: 2,
  pathBadge: null,
  diagnosis: null,
  compressionNote: null,
  verifiedBlocks: 0,
  totalBlocks: 0,
  verifiedIntegrity: false,
  rootHashHex: null,
  error: null,
  liveAnnouncement: "",
  storageAvailableBytes: null,
  storageInsufficient: false,
  downloadUrl: null,
  downloadName: null,
  savedViaFsa: false,
  savedViaDirectory: false,
  textPayload: null,
  textSafeUrl: null,
  sasWords: null,
  peerTrusted: false,
  peerAutoAccepted: false,
  senderAllowStun: false,
  canRetryWithStun: false,
  keyMismatchWarning: null,
  broadcastRecipients: [],
};

export const transferStore = createStore<ActiveTransferView>(INITIAL_TRANSFER_VIEW);
