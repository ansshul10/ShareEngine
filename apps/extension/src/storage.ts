import { DEFAULT_SHAREENGINE_ORIGIN, sanitizeShareEngineOrigin } from "./sanitize.js";

export interface RecentDeviceRecord {
  deviceId: string;
  name: string;
  kind: "desktop" | "mobile" | "tablet";
  source: "turbo" | "web";
  lastSeenAt: number;
  port?: number;
  certFp?: string;
  address?: string;
}

export interface StoredTurboAuth {
  port: number;
  token: string;
  expiresAt: number;
  agentName: string;
}

export interface ExtensionState {
  theme: "dark" | "light";
  shareOrigin: string;
  lastTabId: number | null;
  recentDevices: RecentDeviceRecord[];
  turboAuth: StoredTurboAuth | null;
}

const STORAGE_KEY = "se_extension_state_v1";

const DEFAULT_STATE: ExtensionState = {
  theme: "dark",
  shareOrigin: DEFAULT_SHAREENGINE_ORIGIN,
  lastTabId: null,
  recentDevices: [],
  turboAuth: null,
};

export async function loadExtensionState(): Promise<ExtensionState> {
  try {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const raw = data[STORAGE_KEY] as Partial<ExtensionState> | undefined;
    if (!raw || typeof raw !== "object") return { ...DEFAULT_STATE };
    return {
      theme: raw.theme === "light" ? "light" : "dark",
      shareOrigin: sanitizeShareEngineOrigin(raw.shareOrigin),
      lastTabId: typeof raw.lastTabId === "number" ? raw.lastTabId : null,
      recentDevices: Array.isArray(raw.recentDevices) ? raw.recentDevices.slice(0, 8) : [],
      turboAuth:
        raw.turboAuth &&
        typeof raw.turboAuth.port === "number" &&
        typeof raw.turboAuth.token === "string"
          ? raw.turboAuth
          : null,
    };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

export async function updateExtensionState(
  updater: (prev: ExtensionState) => ExtensionState,
): Promise<ExtensionState> {
  const prev = await loadExtensionState();
  const next = updater(prev);
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

export async function upsertRecentDevices(devices: RecentDeviceRecord[]): Promise<ExtensionState> {
  return await updateExtensionState((prev) => {
    const merged = new Map<string, RecentDeviceRecord>();
    for (const d of prev.recentDevices) {
      merged.set(d.deviceId, d);
    }
    for (const d of devices) {
      merged.set(d.deviceId, d);
    }
    const sorted = Array.from(merged.values())
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
      .slice(0, 6);
    return { ...prev, recentDevices: sorted };
  });
}

