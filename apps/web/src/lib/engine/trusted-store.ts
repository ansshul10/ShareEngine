import type { DeviceKind, PeerInfo } from "$lib/proto/index.js";

export interface TrustedDeviceRecord {
  deviceId: string;
  nickname: string;
  originalName: string;
  kind: DeviceKind;
  browser: string;
  pubKey: string;
  sasWords: string[];
  verified: boolean;
  autoAccept: boolean;
  blocked: boolean;
  pairedAt: number;
  lastSeenAt: number;
}

const DB_NAME = "se_devices_v1";
const DB_VERSION = 1;
const STORE_NAME = "devices";

const memoryDevices = new Map<string, TrustedDeviceRecord>();

function openDevicesDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "deviceId" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function putRecord(record: TrustedDeviceRecord): Promise<void> {
  memoryDevices.set(record.deviceId, record);
  const db = await openDevicesDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IDB put failed"));
    });
  } finally {
    db.close();
  }
}

export async function listTrustedDevices(): Promise<TrustedDeviceRecord[]> {
  const db = await openDevicesDb();
  if (!db) {
    return Array.from(memoryDevices.values()).sort((a, b) => b.pairedAt - a.pairedAt);
  }
  try {
    const records = await new Promise<TrustedDeviceRecord[]>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as TrustedDeviceRecord[]) ?? []);
      req.onerror = () => resolve([]);
    });
    for (const r of records) memoryDevices.set(r.deviceId, r);
    return records.sort((a, b) => b.pairedAt - a.pairedAt);
  } finally {
    db.close();
  }
}

export async function getTrustedDevice(deviceId: string): Promise<TrustedDeviceRecord | null> {
  const mem = memoryDevices.get(deviceId);
  if (mem) return mem;
  const all = await listTrustedDevices();
  return all.find((d) => d.deviceId === deviceId) ?? null;
}

export async function pairTrustedDevice(params: {
  peer: PeerInfo;
  sasWords: string[];
  nickname?: string;
}): Promise<TrustedDeviceRecord> {
  const existing = await getTrustedDevice(params.peer.deviceId);
  const now = Date.now();
  const next: TrustedDeviceRecord = {
    deviceId: params.peer.deviceId,
    nickname: params.nickname?.trim() || existing?.nickname || params.peer.name,
    originalName: params.peer.name,
    kind: params.peer.kind,
    browser: params.peer.browser,
    pubKey: params.peer.pubKey,
    sasWords: params.sasWords,
    verified: true,
    autoAccept: existing?.verified ? existing.autoAccept : false,
    blocked: false,
    pairedAt: existing?.pairedAt ?? now,
    lastSeenAt: now,
  };
  await putRecord(next);
  return next;
}

export async function renameTrustedDevice(deviceId: string, nickname: string): Promise<void> {
  const existing = await getTrustedDevice(deviceId);
  if (!existing) return;
  const clean = nickname.trim().slice(0, 48);
  if (!clean) return;
  await putRecord({ ...existing, nickname: clean, lastSeenAt: Date.now() });
}

export async function setTrustedAutoAccept(deviceId: string, enabled: boolean): Promise<void> {
  const existing = await getTrustedDevice(deviceId);
  if (!existing || !existing.verified || existing.blocked) {
    throw new Error("Only verified, unblocked devices can enable Always Accept.");
  }
  await putRecord({ ...existing, autoAccept: enabled, lastSeenAt: Date.now() });
}

export async function setPeerBlocked(peer: PeerInfo, blocked: boolean): Promise<TrustedDeviceRecord> {
  const existing = await getTrustedDevice(peer.deviceId);
  const now = Date.now();
  const next: TrustedDeviceRecord = existing
    ? {
        ...existing,
        blocked,
        autoAccept: blocked ? false : existing.autoAccept,
        lastSeenAt: now,
      }
    : {
        deviceId: peer.deviceId,
        nickname: peer.name,
        originalName: peer.name,
        kind: peer.kind,
        browser: peer.browser,
        pubKey: peer.pubKey,
        sasWords: [],
        verified: false,
        autoAccept: false,
        blocked,
        pairedAt: now,
        lastSeenAt: now,
      };
  await putRecord(next);
  return next;
}

export async function forgetTrustedDevice(deviceId: string): Promise<void> {
  memoryDevices.delete(deviceId);
  const db = await openDevicesDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(deviceId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IDB delete failed"));
    });
  } finally {
    db.close();
  }
}

export async function verifyPinnedPubKey(
  deviceId: string,
  livePubKey: string,
): Promise<"unpaired" | "matched" | "mismatch" | "blocked"> {
  const rec = await getTrustedDevice(deviceId);
  if (!rec) return "unpaired";
  if (rec.blocked) return "blocked";
  if (!rec.verified) return "unpaired";
  return rec.pubKey === livePubKey ? "matched" : "mismatch";
}

export function resetTrustedMemoryForTests(): void {
  memoryDevices.clear();
}

/**
 * Per-sender incoming offer rate limiter (Section 8 mitigation against LAN request spam).
 */
export class OfferRateLimiter {
  private readonly maxOffers: number;
  private readonly windowMs: number;
  private readonly cooldownMs: number;
  private readonly buckets = new Map<string, number[]>();
  private readonly blockedUntil = new Map<string, number>();

  constructor(maxOffers = 5, windowMs = 10_000, cooldownMs = 15_000) {
    this.maxOffers = maxOffers;
    this.windowMs = windowMs;
    this.cooldownMs = cooldownMs;
  }

  allow(senderId: string, nowMs = Date.now()): boolean {
    const cooldown = this.blockedUntil.get(senderId);
    if (typeof cooldown === "number" && nowMs < cooldown) {
      return false;
    }
    if (typeof cooldown === "number" && nowMs >= cooldown) {
      this.blockedUntil.delete(senderId);
    }

    const cutoff = nowMs - this.windowMs;
    const recent = (this.buckets.get(senderId) ?? []).filter((t) => t > cutoff);
    recent.push(nowMs);
    this.buckets.set(senderId, recent);

    if (recent.length > this.maxOffers) {
      this.blockedUntil.set(senderId, nowMs + this.cooldownMs);
      return false;
    }
    return true;
  }
}

