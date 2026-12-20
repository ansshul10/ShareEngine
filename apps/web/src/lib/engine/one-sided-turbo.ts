import type { LanSessionFileEntry, OneSidedCapabilityWire } from "$lib/proto/index.js";
import { DirectoryTreeWriter } from "./disk-writer.js";
import type { CollectedBundle } from "./file-collector.js";
import { DEFAULT_BLOCK_SIZE } from "./frame.js";
import { LazyBlake3Pool } from "./hash-pool.js";
import {
  buildFlatDownloadTasks,
  buildFlatUploadBlocks,
} from "./one-sided-utils.js";
import { sanitizeFileName, sanitizeRelativePath } from "./sanitize.js";
import { Zip64Writer } from "./zip64.js";

const DEFAULT_PARALLEL_STREAMS = 4;
const PROBE_TIMEOUT_MS = 1500;

export interface OneSidedProgressUpdate {
  bytesTransferred: number;
  totalBytes: number;
  speedBytesPerSec: number;
  verifiedBlocks: number;
  totalBlocks: number;
  etaSeconds: number | null;
}

export type OneSidedRunResult =
  | { status: "unreachable"; reason: string }
  | { status: "canceled" }
  | {
      status: "completed";
      rootHashHex: string;
      totalBytes: number;
      elapsedMs: number;
      avgBytesPerSec: number;
      downloadUrl: string | null;
      downloadName: string | null;
      savedViaFsa: boolean;
      savedViaDirectory: boolean;
    };

interface LanStatusReply {
  transferId: number;
  direction: "send" | "receive";
  rootName: string;
  totalBytes: number;
  blockSize: number;
  totalBlocks: number;
  haveBlocks: number[];
  availableCredits: number;
}

class OpfsSyncClient {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();

  constructor() {
    this.worker = new Worker(new URL("./opfs-sync-worker.ts", import.meta.url), { type: "module" });
    this.worker.onmessage = (ev: MessageEvent<{ type: string; id?: number; message?: string }>) => {
      const id = ev.data?.id;
      if (typeof id !== "number") return;
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (ev.data.type === "error") {
        p.reject(new Error(ev.data.message || "OPFS write failure"));
      } else {
        p.resolve();
      }
    };
    this.worker.onerror = (ev) => {
      const err = new Error(ev.message || "OPFS worker crashed");
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
    };
  }

  private call(msg: Record<string, unknown>, transfers: Transferable[] = []): Promise<void> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...msg, id }, transfers);
    });
  }

  async open(fileName: string): Promise<void> {
    await this.call({ type: "open", fileName });
  }

  async writeAt(position: number, data: ArrayBuffer): Promise<void> {
    await this.call({ type: "write", position, data }, [data]);
  }

  async close(): Promise<void> {
    await this.call({ type: "close" });
    this.worker.terminate();
  }

  async abort(): Promise<void> {
    try {
      await this.call({ type: "abort" });
    } catch {
      // ignore
    }
    this.worker.terminate();
  }
}

async function probeLanStatus(
  cap: OneSidedCapabilityWire,
  outerSignal: AbortSignal,
): Promise<{ ok: true; status: LanStatusReply } | { ok: false; unreachable: boolean; message: string }> {
  const probeCtrl = new AbortController();
  const timer = window.setTimeout(() => probeCtrl.abort(), PROBE_TIMEOUT_MS);
  const onOuterAbort = () => probeCtrl.abort();
  outerSignal.addEventListener("abort", onOuterAbort, { once: true });

  try {
    const res = await fetch(`${cap.baseUrl}/lan/v1/status/${cap.transferId}`, {
      method: "GET",
      mode: "cors",
      headers: { Authorization: `Bearer ${cap.token}` },
      signal: probeCtrl.signal,
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, unreachable: false, message: `Unauthorized capability token (${res.status})` };
    }
    if (!res.ok) {
      return { ok: false, unreachable: true, message: `LAN status probe HTTP ${res.status}` };
    }
    const status = (await res.json()) as LanStatusReply;
    return { ok: true, status };
  } catch (err) {
    return {
      ok: false,
      unreachable: true,
      message: err instanceof Error ? err.message : "LAN HTTPS endpoint unreachable",
    };
  } finally {
    clearTimeout(timer);
    outerSignal.removeEventListener("abort", onOuterAbort);
  }
}

function sendCancelBestEffort(cap: OneSidedCapabilityWire): void {
  void fetch(`${cap.baseUrl}/lan/v1/cancel/${cap.transferId}`, {
    method: "POST",
    mode: "cors",
    keepalive: true,
    headers: { Authorization: `Bearer ${cap.token}` },
  }).catch(() => {});
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((r) => window.setTimeout(r, ms));
}

export async function uploadViaOneSidedTurbo(opts: {
  bundle: CollectedBundle;
  capability: OneSidedCapabilityWire;
  signal: AbortSignal;
  streams?: number;
  onProgress: (p: OneSidedProgressUpdate) => void;
}): Promise<OneSidedRunResult> {
  const { bundle, capability: cap, signal, onProgress } = opts;
  const probe = await probeLanStatus(cap, signal);
  if (signal.aborted) return { status: "canceled" };
  if (!probe.ok) {
    if (probe.unreachable) {
      return { status: "unreachable", reason: probe.message };
    }
    throw new Error(probe.message);
  }

  const blockSize = probe.status.blockSize || DEFAULT_BLOCK_SIZE;
  const allBlocks = buildFlatUploadBlocks(bundle.entries, blockSize);
  const haveSet = new Set<number>(probe.status.haveBlocks ?? []);
  const pendingBlocks = allBlocks.filter((b) => !haveSet.has(b.blockIndex));
  const blockHashesHex = new Array<string>(allBlocks.length).fill("");
  const hashPool = new LazyBlake3Pool();
  const startedAt = performance.now();
  let lastEmitAt = 0;

  let bytesDone = 0;
  let blocksDone = 0;
  for (const b of allBlocks) {
    if (haveSet.has(b.blockIndex)) {
      bytesDone += b.byteLen;
      blocksDone += 1;
    }
  }

  const emitProgress = (force = false) => {
    const now = performance.now();
    if (!force && now - lastEmitAt < 220) return;
    lastEmitAt = now;
    const elapsedSec = Math.max(0.01, (now - startedAt) / 1000);
    const speed = bytesDone / elapsedSec;
    const eta = speed > 0 ? Math.max(0, (bundle.totalBytes - bytesDone) / speed) : null;
    onProgress({
      bytesTransferred: bytesDone,
      totalBytes: bundle.totalBytes,
      speedBytesPerSec: speed,
      verifiedBlocks: blocksDone,
      totalBlocks: allBlocks.length,
      etaSeconds: eta,
    });
  };

  let cursor = 0;
  const workerCount = Math.min(opts.streams ?? DEFAULT_PARALLEL_STREAMS, Math.max(1, pendingBlocks.length));

  const runWorker = async () => {
    while (true) {
      if (signal.aborted) throw new DOMException("Canceled", "AbortError");
      const idx = cursor++;
      if (idx >= pendingBlocks.length) return;
      const task = pendingBlocks[idx]!;
      const fileEntry = bundle.entries[task.entryIndex]!;
      const sliceBuf = await fileEntry.file
        .slice(task.offsetInFile, task.offsetInFile + task.byteLen)
        .arrayBuffer();
      const hashHex = await hashPool.hashBlock(new Uint8Array(sliceBuf));
      blockHashesHex[task.blockIndex] = hashHex;

      let uploaded = false;
      for (let attempt = 0; attempt < 16 && !uploaded; attempt++) {
        if (signal.aborted) throw new DOMException("Canceled", "AbortError");
        const resp = await fetch(`${cap.baseUrl}/lan/v1/upload/${cap.transferId}/${task.blockIndex}`, {
          method: "PUT",
          mode: "cors",
          headers: {
            Authorization: `Bearer ${cap.token}`,
            "X-Block-Blake3": hashHex,
          },
          body: sliceBuf,
          signal,
        });
        if (resp.status === 429) {
          await sleepMs(120);
          continue;
        }
        if (!resp.ok) {
          const msg = await resp.text().catch(() => "");
          throw new Error(msg || `Upload failed at block ${task.blockIndex} (${resp.status})`);
        }
        uploaded = true;
      }
      if (!uploaded) {
        throw new Error(`Server write credit window timed out at block ${task.blockIndex}`);
      }

      bytesDone += task.byteLen;
      blocksDone += 1;
      emitProgress();
    }
  };

  try {
    if (pendingBlocks.length > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    }
    if (signal.aborted) {
      sendCancelBestEffort(cap);
      return { status: "canceled" };
    }

    // Only include expectedRootHashHex when every block digest is held in this browser session (fresh upload)
    const allHashedLocally = blockHashesHex.length === allBlocks.length && blockHashesHex.every((h) => h.length === 64);
    const expectedRootHashHex = allHashedLocally ? await hashPool.hashRoot(blockHashesHex) : undefined;

    const finRes = await fetch(`${cap.baseUrl}/lan/v1/finalize/${cap.transferId}`, {
      method: "POST",
      mode: "cors",
      headers: {
        Authorization: `Bearer ${cap.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(expectedRootHashHex ? { expectedRootHashHex } : {}),
      signal,
    });
    if (!finRes.ok) {
      const msg = await finRes.text().catch(() => "");
      throw new Error(msg || `Finalize failed (${finRes.status})`);
    }
    const finJson = (await finRes.json()) as {
      ok: boolean;
      rootHashHex: string;
      totalBytes: number;
      elapsedMs: number;
    };

    emitProgress(true);
    const elapsedMs = Math.max(1, performance.now() - startedAt);
    return {
      status: "completed",
      rootHashHex: finJson.rootHashHex,
      totalBytes: bundle.totalBytes,
      elapsedMs,
      avgBytesPerSec: bundle.totalBytes / (elapsedMs / 1000),
      downloadUrl: null,
      downloadName: null,
      savedViaFsa: false,
      savedViaDirectory: false,
    };
  } catch (err) {
    if (signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
      sendCancelBestEffort(cap);
      return { status: "canceled" };
    }
    sendCancelBestEffort(cap);
    throw err;
  } finally {
    hashPool.terminate();
  }
}

export async function downloadViaOneSidedTurbo(opts: {
  capability: OneSidedCapabilityWire;
  rootName: string;
  isFolder: boolean;
  totalBytes: number;
  pickedHandle: FileSystemFileHandle | FileSystemDirectoryHandle | null;
  signal: AbortSignal;
  streams?: number;
  onReachable?: () => void;
  onProgress: (p: OneSidedProgressUpdate) => void;
}): Promise<OneSidedRunResult> {
  const { capability: cap, signal, onProgress } = opts;
  const probe = await probeLanStatus(cap, signal);
  if (signal.aborted) return { status: "canceled" };
  if (!probe.ok) {
    if (probe.unreachable) {
      return { status: "unreachable", reason: probe.message };
    }
    throw new Error(probe.message);
  }

  opts.onReachable?.();

  const files: LanSessionFileEntry[] =
    cap.files && cap.files.length > 0
      ? cap.files
      : [{ fileIndex: 0, relativePath: opts.rootName, size: opts.totalBytes }];
  const blockSize = probe.status.blockSize || DEFAULT_BLOCK_SIZE;
  const tasks = buildFlatDownloadTasks(files, blockSize);
  const blockHashesHex = new Array<string>(tasks.length).fill("");
  const hashPool = new LazyBlake3Pool();
  const startedAt = performance.now();
  let lastEmitAt = 0;
  let bytesDone = 0;
  let blocksDone = 0;

  const isMultiFile = opts.isFolder || files.length > 1;
  let fsaWritable: FileSystemWritableFileStream | null = null;
  let dirWriter: DirectoryTreeWriter | null = null;
  let opfsWorker: OpfsSyncClient | null = null;
  let opfsFileName: string | null = null;
  let zip64: Zip64Writer | null = null;

  let savedViaFsa = false;
  let savedViaDirectory = false;

  const emitProgress = (force = false) => {
    const now = performance.now();
    if (!force && now - lastEmitAt < 220) return;
    lastEmitAt = now;
    const elapsedSec = Math.max(0.01, (now - startedAt) / 1000);
    const speed = bytesDone / elapsedSec;
    const eta = speed > 0 ? Math.max(0, (opts.totalBytes - bytesDone) / speed) : null;
    onProgress({
      bytesTransferred: bytesDone,
      totalBytes: opts.totalBytes,
      speedBytesPerSec: speed,
      verifiedBlocks: blocksDone,
      totalBlocks: tasks.length,
      etaSeconds: eta,
    });
  };

  try {
    if (!isMultiFile && opts.pickedHandle && "createWritable" in opts.pickedHandle) {
      fsaWritable = await opts.pickedHandle.createWritable({ keepExistingData: false });
      savedViaFsa = true;
    } else if (isMultiFile && opts.pickedHandle && "getDirectoryHandle" in opts.pickedHandle) {
      const entriesWire = files.map((f, idx) => ({
        index: idx,
        relativePath: sanitizeRelativePath(f.relativePath, `file-${f.fileIndex}.bin`),
        size: f.size,
        mtimeMs: Date.now(),
        mime: "application/octet-stream",
        packed: false,
        packIndex: -1,
        packOffset: 0,
      }));
      dirWriter = new DirectoryTreeWriter(opts.pickedHandle, entriesWire, (err) => {
        throw err;
      });
      savedViaDirectory = true;
    } else if (isMultiFile) {
      opfsWorker = new OpfsSyncClient();
      opfsFileName = `se-lan-zip-${cap.transferId}.zip`;
      await opfsWorker.open(opfsFileName);
      zip64 = new Zip64Writer({
        writeAt: async (offset, data) => {
          const copy = new Uint8Array(data.byteLength);
          copy.set(data);
          await opfsWorker!.writeAt(offset, copy.buffer);
        },
      });
    } else {
      opfsWorker = new OpfsSyncClient();
      opfsFileName = `se-lan-file-${cap.transferId}.bin`;
      await opfsWorker.open(opfsFileName);
    }

    // Create empty files up front when writing to a real directory
    if (dirWriter) {
      for (let i = 0; i < files.length; i++) {
        if (files[i]!.size === 0) {
          dirWriter.enqueueChunk(i, 0, new ArrayBuffer(0), true);
        }
      }
    }

    let writeQueue: Promise<void> = Promise.resolve();
    const enqueueWrite = (fn: () => Promise<void>): Promise<void> => {
      writeQueue = writeQueue.then(fn);
      return writeQueue;
    };

    if (zip64) {
      // Download files sequentially into Zip64 (keeps store-only ZIP order crisp while fetching blocks 4-wide per file)
      for (const f of files) {
        if (signal.aborted) throw new DOMException("Canceled", "AbortError");
        const safeRel = sanitizeRelativePath(f.relativePath, `file-${f.fileIndex}.bin`);
        await zip64.startEntry(safeRel, Date.now(), f.size);
        const fileTasks = tasks.filter((t) => t.fileIndex === f.fileIndex);
        const readyBufs = new Map<number, ArrayBuffer>();
        let fileCursor = 0;
        let nextFlushOrder = 0;

        const runRangeWorker = async () => {
          while (true) {
            if (signal.aborted) throw new DOMException("Canceled", "AbortError");
            const idx = fileCursor++;
            if (idx >= fileTasks.length) return;
            const task = fileTasks[idx]!;
            const res = await fetch(`${cap.baseUrl}/lan/v1/download/${cap.transferId}/${task.fileIndex}`, {
              method: "GET",
              mode: "cors",
              headers: {
                Authorization: `Bearer ${cap.token}`,
                Range: `bytes=${task.start}-${task.end}`,
              },
              signal,
            });
            if (!res.ok) {
              throw new Error(`Download failed at block ${task.globalBlockIndex} (${res.status})`);
            }
            const serverHash = res.headers.get("x-block-blake3")?.toLowerCase() ?? null;
            const buf = await res.arrayBuffer();
            const localHash = await hashPool.hashBlock(new Uint8Array(buf));
            if (serverHash && serverHash !== localHash) {
              throw new Error(`BLAKE3 verification failed on downloaded block ${task.globalBlockIndex}`);
            }
            blockHashesHex[task.globalBlockIndex] = localHash;
            readyBufs.set(idx, buf);
            await enqueueWrite(async () => {
              while (readyBufs.has(nextFlushOrder)) {
                const orderedBuf = readyBufs.get(nextFlushOrder)!;
                readyBufs.delete(nextFlushOrder);
                await zip64!.writeChunk(new Uint8Array(orderedBuf));
                bytesDone += orderedBuf.byteLength;
                blocksDone += 1;
                nextFlushOrder += 1;
                emitProgress();
              }
            });
          }
        };

        if (fileTasks.length > 0) {
          const workers = Math.min(opts.streams ?? DEFAULT_PARALLEL_STREAMS, fileTasks.length);
          await Promise.all(Array.from({ length: workers }, () => runRangeWorker()));
        }
        await writeQueue;
        await zip64.endEntry();
      }
    } else {
      let cursor = 0;
      const workerCount = Math.min(opts.streams ?? DEFAULT_PARALLEL_STREAMS, Math.max(1, tasks.length));

      const runRangeWorker = async () => {
        while (true) {
          if (signal.aborted) throw new DOMException("Canceled", "AbortError");
          const idx = cursor++;
          if (idx >= tasks.length) return;
          const task = tasks[idx]!;
          const res = await fetch(`${cap.baseUrl}/lan/v1/download/${cap.transferId}/${task.fileIndex}`, {
            method: "GET",
            mode: "cors",
            headers: {
              Authorization: `Bearer ${cap.token}`,
              Range: `bytes=${task.start}-${task.end}`,
            },
            signal,
          });
          if (!res.ok) {
            throw new Error(`Download failed at block ${task.globalBlockIndex} (${res.status})`);
          }
          const serverHash = res.headers.get("x-block-blake3")?.toLowerCase() ?? null;
          const buf = await res.arrayBuffer();
          const localHash = await hashPool.hashBlock(new Uint8Array(buf));
          if (serverHash && serverHash !== localHash) {
            throw new Error(`BLAKE3 verification failed on downloaded block ${task.globalBlockIndex}`);
          }
          blockHashesHex[task.globalBlockIndex] = localHash;

          await enqueueWrite(async () => {
            if (fsaWritable) {
              await fsaWritable.write({
                type: "write",
                position: task.offsetInFile,
                data: new Uint8Array(buf),
              });
            } else if (dirWriter) {
              dirWriter.enqueueChunk(task.fileSlot, task.offsetInFile, buf, task.isFinalChunkOfFile);
            } else if (opfsWorker) {
              await opfsWorker.writeAt(task.offsetInFile, buf);
            }
          });

          bytesDone += task.byteLen;
          blocksDone += 1;
          emitProgress();
        }
      };

      if (tasks.length > 0) {
        await Promise.all(Array.from({ length: workerCount }, () => runRangeWorker()));
      }
      await writeQueue;
    }

    if (fsaWritable) {
      await fsaWritable.close();
      fsaWritable = null;
    }
    if (dirWriter) {
      await dirWriter.flushAndCloseAll();
      dirWriter = null;
    }
    if (zip64) {
      await zip64.finalize();
    }

    let downloadUrl: string | null = null;
    let downloadName: string | null = null;
    if (opfsWorker && opfsFileName) {
      await opfsWorker.close();
      opfsWorker = null;
      const root = await navigator.storage.getDirectory();
      const fh = await root.getFileHandle(opfsFileName);
      const blobFile = await fh.getFile();
      downloadUrl = URL.createObjectURL(blobFile);
      const cleanRoot = sanitizeFileName(opts.rootName || "shareengine");
      downloadName = zip64 ? `${cleanRoot}.zip` : cleanRoot;
    }

    const expectedRootHashHex = await hashPool.hashRoot(blockHashesHex);
    const finRes = await fetch(`${cap.baseUrl}/lan/v1/finalize/${cap.transferId}`, {
      method: "POST",
      mode: "cors",
      headers: {
        Authorization: `Bearer ${cap.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ expectedRootHashHex }),
      signal,
    });
    if (!finRes.ok) {
      const msg = await finRes.text().catch(() => "");
      throw new Error(msg || `Download finalize failed (${finRes.status})`);
    }

    emitProgress(true);
    const elapsedMs = Math.max(1, performance.now() - startedAt);
    return {
      status: "completed",
      rootHashHex: expectedRootHashHex,
      totalBytes: opts.totalBytes,
      elapsedMs,
      avgBytesPerSec: opts.totalBytes / (elapsedMs / 1000),
      downloadUrl,
      downloadName,
      savedViaFsa,
      savedViaDirectory,
    };
  } catch (err) {
    if (fsaWritable) await fsaWritable.abort().catch(() => {});
    if (dirWriter) await dirWriter.abortAll().catch(() => {});
    if (opfsWorker) await opfsWorker.abort();
    if (signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
      sendCancelBestEffort(cap);
      return { status: "canceled" };
    }
    sendCancelBestEffort(cap);
    throw err;
  } finally {
    hashPool.terminate();
  }
}
