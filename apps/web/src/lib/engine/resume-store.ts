import type { TransferFingerprint } from "$lib/proto/index.js";
import type { ManifestEntryWire } from "./control.js";

export type ResumeStorageMode = "fsa-file" | "fsa-dir" | "opfs";

export interface ResumeTransferRecord {
  fingerprintKey: string;
  fingerprint: TransferFingerprint;
  transferId: number;
  direction: "send" | "receive";
  peerDeviceId: string;
  peerName: string;
  isFolder: boolean;
  rootName: string;
  totalBlocks: number;
  blockSize: number;
  bitmapBase64: string;
  completedBlocks: number;
  verifiedHashes?: Record<number, string>;
  storageMode: ResumeStorageMode;
  opfsFileName: string;
  entries?: ManifestEntryWire[];
  packTotalBytes?: number[];
  fileHandle?: FileSystemFileHandle;
  dirHandle?: FileSystemDirectoryHandle;
  updatedAt: number;
}

const DB_NAME = "se_resume_v1";
const DB_VERSION = 1;
const STORE_NAME = "transfers";

const memoryFallback = new Map<string, ResumeTransferRecord>();

export function buildFingerprintKey(fp: TransferFingerprint): string {
  return `${fp.name}|${fp.totalBytes}|${Math.round(fp.mtimeMs)}|${fp.firstBlockHash}|${fp.lastBlockHash}`;
}

function openResumeDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "fingerprintKey" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveResumeRecord(record: ResumeTransferRecord): Promise<void> {
  memoryFallback.set(record.fingerprintKey, record);
  const db = await openResumeDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IDB put failed"));
    });
  } catch {
    // non-fatal fallback already persisted in memory
  } finally {
    db.close();
  }
}

export async function updateResumeBitmap(
  fingerprintKey: string,
  bitmapBase64: string,
  completedBlocks: number,
  newHashes?: Record<number, string>,
): Promise<void> {
  const existingMem = memoryFallback.get(fingerprintKey);
  if (existingMem) {
    memoryFallback.set(fingerprintKey, {
      ...existingMem,
      bitmapBase64,
      completedBlocks,
      verifiedHashes: { ...(existingMem.verifiedHashes ?? {}), ...(newHashes ?? {}) },
      updatedAt: Date.now(),
    });
  }
  const db = await openResumeDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(fingerprintKey);
      getReq.onsuccess = () => {
        const cur = getReq.result as ResumeTransferRecord | undefined;
        if (cur) {
          store.put({
            ...cur,
            bitmapBase64,
            completedBlocks,
            verifiedHashes: { ...(cur.verifiedHashes ?? {}), ...(newHashes ?? {}) },
            updatedAt: Date.now(),
          });
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IDB bitmap update failed"));
    });
  } catch {
    // ignore background persistence glitches
  } finally {
    db.close();
  }
}

export async function findResumeRecord(
  fingerprint: TransferFingerprint,
): Promise<ResumeTransferRecord | null> {
  const key = buildFingerprintKey(fingerprint);
  const db = await openResumeDb();
  if (!db) {
    return memoryFallback.get(key) ?? null;
  }
  try {
    const rec = await new Promise<ResumeTransferRecord | null>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve((req.result as ResumeTransferRecord | undefined) ?? null);
      req.onerror = () => resolve(null);
    });
    return rec ?? memoryFallback.get(key) ?? null;
  } finally {
    db.close();
  }
}

export async function listResumableTransfers(): Promise<ResumeTransferRecord[]> {
  const db = await openResumeDb();
  if (!db) {
    return Array.from(memoryFallback.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  try {
    const all = await new Promise<ResumeTransferRecord[]>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as ResumeTransferRecord[]) ?? []);
      req.onerror = () => resolve([]);
    });
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  } finally {
    db.close();
  }
}

export async function deleteResumeRecord(fingerprintKey: string): Promise<void> {
  memoryFallback.delete(fingerprintKey);
  const db = await openResumeDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(fingerprintKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } finally {
    db.close();
  }
}

