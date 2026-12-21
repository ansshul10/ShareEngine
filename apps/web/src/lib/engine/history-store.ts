export type HistoryItemKind = "file" | "folder" | "text" | "broadcast";
export type HistoryChecksumStatus = "verified" | "failed" | "unverified";

export interface HistoryRecord {
  id: string;
  timestamp: number;
  direction: "send" | "receive";
  peerDeviceId?: string;
  peerName: string;
  itemKind: HistoryItemKind;
  fileName: string;
  fileCount: number;
  fileSize: number;
  status: "done" | "failed" | "canceled";
  avgBytesPerSec: number | null;
  verifiedIntegrity: boolean;
  checksumStatus: HistoryChecksumStatus;
  durationMs?: number | null;
  mode?: "web" | "turbo" | "one-sided-turbo";
  transportLabel?: string | null;
  pathBadge?: string | null;
  rootHashHex?: string | null;
  error?: string | null;
}

const DB_NAME = "se_history_v1";
const DB_VERSION = 1;
const STORE_NAME = "entries";
const MAX_HISTORY_ENTRIES = 500;

let memoryEntries: HistoryRecord[] = [];

function openHistoryDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function loadHistoryFromIdb(): Promise<HistoryRecord[]> {
  // Remove legacy localStorage key if present so history lives strictly in IndexedDB
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem("se_history");
  }
  const db = await openHistoryDb();
  if (!db) {
    return [...memoryEntries].sort((a, b) => b.timestamp - a.timestamp);
  }
  try {
    const records = await new Promise<HistoryRecord[]>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as HistoryRecord[]) ?? []);
      req.onerror = () => resolve([]);
    });
    const sorted = records.sort((a, b) => b.timestamp - a.timestamp).slice(0, MAX_HISTORY_ENTRIES);
    memoryEntries = sorted;
    return sorted;
  } finally {
    db.close();
  }
}

export async function appendHistoryToIdb(entry: HistoryRecord): Promise<HistoryRecord[]> {
  memoryEntries = [entry, ...memoryEntries.filter((e) => e.id !== entry.id)]
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, MAX_HISTORY_ENTRIES);

  const db = await openHistoryDb();
  if (!db) return memoryEntries;

  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("History IDB put failed"));
    });
    return memoryEntries;
  } finally {
    db.close();
  }
}

export async function clearHistoryFromIdb(): Promise<void> {
  memoryEntries = [];
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem("se_history");
  }
  const db = await openHistoryDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("History IDB clear failed"));
    });
  } finally {
    db.close();
  }
}

export type HistoryFilterKind = "all" | "send" | "receive" | "verified" | "text";

export function filterHistoryRecords(
  records: readonly HistoryRecord[],
  query: string,
  filter: HistoryFilterKind = "all",
): HistoryRecord[] {
  const q = query.trim().toLowerCase();
  return records.filter((item) => {
    if (filter === "send" && item.direction !== "send") return false;
    if (filter === "receive" && item.direction !== "receive") return false;
    if (filter === "verified" && item.checksumStatus !== "verified") return false;
    if (filter === "text" && item.itemKind !== "text") return false;
    if (!q) return true;
    return (
      item.fileName.toLowerCase().includes(q) ||
      item.peerName.toLowerCase().includes(q) ||
      item.itemKind.toLowerCase().includes(q)
    );
  });
}

export function resetHistoryMemoryForTests(): void {
  memoryEntries = [];
}

