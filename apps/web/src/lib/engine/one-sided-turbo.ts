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

const DEFAULT_DESKTOP_STREAMS = 6;
const DEFAULT_MOBILE_STREAMS = 4;
const MAX_INFLIGHT_RAM_BYTES = 32 * 1024 * 1024;
const RETRY_429_DELAY_MS = 15;
const PROBE_TIMEOUT_MS = 1500;

function resolveDefaultStreams(): number {
  if (
    typeof navigator !== "undefined" &&
    /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
  ) {
    return DEFAULT_MOBILE_STREAMS;
  }
  return DEFAULT_DESKTOP_STREAMS;
}

class ByteBudget {
  private used = 0;
  private waiters: Array<(ok: boolean) => void> = [];
  private closed = false;

  constructor(private readonly maxBytes: number) {}

  tryAcquire(bytes: number): boolean {
    if (this.closed) return false;
    const need = Math.min(Math.max(1, bytes), this.maxBytes);
    if (this.used + need <= this.maxBytes || this.used === 0) {
      this.used += need;
      return true;
    }
    return false;
  }

  async acquire(bytes: number, signal: AbortSignal): Promise<boolean> {
    const need = Math.min(Math.max(1, bytes), this.maxBytes);
    while (!this.closed && !signal.aborted) {
      if (this.used + need <= this.maxBytes || this.used === 0) {
        this.used += need;
        return true;
      }
      const ok = await new Promise<boolean>((resolve) => {
        const onAbort = () => resolve(false);
        signal.addEventListener("abort", onAbort, { once: true });
        this.waiters.push((granted) => {
          signal.removeEventListener("abort", onAbort);
          resolve(granted);
        });
      });
      if (!ok) return false;
    }
    return false;
  }

  release(bytes: number): void {
    const amt = Math.min(Math.max(1, bytes), this.maxBytes);
    this.used = Math.max(0, this.used - amt);
    const pending = this.waiters;
    this.waiters = [];
    for (const w of pending) w(true);
  }

  close(): void {
    this.closed = true;
    const pending = this.waiters;
    this.waiters = [];
    for (const w of pending) w(false);
  }
}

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

async function xhrDownloadRange(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<{ status: number; serverHash: string | null; buffer: ArrayBuffer }> {
  if (typeof XMLHttpRequest === "undefined") {
    const res = await fetch(url, { method: "GET", mode: "cors", headers, signal });
    const serverHash = res.headers.get("x-block-blake3")?.toLowerCase() ?? null;
    const buffer = res.ok ? await res.arrayBuffer() : new ArrayBuffer(0);
    return { status: res.status, serverHash, buffer };
  }
  return await new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Canceled", "AbortError"));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url, true);
    xhr.responseType = "arraybuffer";
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    const onAbort = () => xhr.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    xhr.onload = () => {
      signal.removeEventListener("abort", onAbort);
      const serverHash = xhr.getResponseHeader("x-block-blake3")?.toLowerCase() ?? null;
      resolve({
        status: xhr.status,
        serverHash,
        buffer: (xhr.response as ArrayBuffer | null) ?? new ArrayBuffer(0),
      });
    };
    xhr.onerror = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new Error(`Network error fetching ${url}`));
    };
    xhr.onabort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new DOMException("Canceled", "AbortError"));
    };
    xhr.send();
  });
}

async function xhrUploadBlob(
  url: string,
  headers: Record<string, string>,
  blob: Blob,
  signal: AbortSignal,
): Promise<{ status: number; responseText: string }> {
  if (typeof XMLHttpRequest === "undefined") {
    const res = await fetch(url, { method: "PUT", mode: "cors", headers, body: blob, signal });
    const responseText = res.ok ? "" : await res.text().catch(() => "");
    return { status: res.status, responseText };
  }
  return await new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Canceled", "AbortError"));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url, true);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    const onAbort = () => xhr.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    xhr.onload = () => {
      signal.removeEventListener("abort", onAbort);
      resolve({ status: xhr.status, responseText: xhr.status >= 400 ? xhr.responseText : "" });
    };
    xhr.onerror = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new Error(`Network error uploading ${url}`));
    };
    xhr.onabort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new DOMException("Canceled", "AbortError"));
    };
    xhr.send(blob);
  });
}

async function fetchAndVerifyRangeBlock(
  cap: OneSidedCapabilityWire,
  task: { fileIndex: number; start: number; end: number; globalBlockIndex: number },
  hashPool: LazyBlake3Pool,
  signal: AbortSignal,
): Promise<{ buf: ArrayBuffer; hashHex: string }> {
  const { status, serverHash, buffer: rawBuf } = await xhrDownloadRange(
    `${cap.baseUrl}/lan/v1/download/${cap.transferId}/${task.fileIndex}`,
    {
      Authorization: `Bearer ${cap.token}`,
      Range: `bytes=${task.start}-${task.end}`,
    },
    signal,
  );
  if (status < 200 || status >= 300) {
    throw new Error(`Download failed at block ${task.globalBlockIndex} (${status})`);
  }
  const { hashHex: localHash, buffer: buf } = await hashPool.hashOwnedBuffer(rawBuf);
  if (serverHash && serverHash !== localHash) {
    throw new Error(`BLAKE3 verification failed on downloaded block ${task.globalBlockIndex}`);
  }
  return { buf, hashHex: localHash };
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
  let useHeaderUploadRoute = true;
  const workerCount = Math.min(
    opts.streams ?? resolveDefaultStreams(),
    Math.max(1, pendingBlocks.length),
  );
  const budget = new ByteBudget(MAX_INFLIGHT_RAM_BYTES);

  type PreparedUploadBlock = {
    task: (typeof pendingBlocks)[number];
    sliceBuf: ArrayBuffer;
    hashHex: string;
  };

  const prepareTaskWithHeldBudget = async (
    task: (typeof pendingBlocks)[number],
  ): Promise<PreparedUploadBlock> => {
    try {
      const fileEntry = bundle.entries[task.entryIndex]!;
      const rawBuf = await fileEntry.file
        .slice(task.offsetInFile, task.offsetInFile + task.byteLen)
        .arrayBuffer();
      const { hashHex, buffer: sliceBuf } = await hashPool.hashOwnedBuffer(rawBuf);
      blockHashesHex[task.blockIndex] = hashHex;
      return { task, sliceBuf, hashHex };
    } catch (err) {
      budget.release(task.byteLen);
      throw err;
    }
  };

  const claimAndPrepare = async (): Promise<PreparedUploadBlock | null> => {
    const idx = cursor++;
    if (idx >= pendingBlocks.length) return null;
    const task = pendingBlocks[idx]!;
    if (!(await budget.acquire(task.byteLen, signal))) {
      return null;
    }
    return prepareTaskWithHeldBudget(task);
  };

  const runWorker = async () => {
    let prefetched: Promise<PreparedUploadBlock> | null = null;
    while (true) {
      if (signal.aborted) throw new DOMException("Canceled", "AbortError");
      const prepared = prefetched ? await prefetched : await claimAndPrepare();
      prefetched = null;
      if (!prepared) return;

      const { task, sliceBuf, hashHex } = prepared;
      const uploadBlob = new Blob([sliceBuf]);
      if (cursor < pendingBlocks.length) {
        const nextTask = pendingBlocks[cursor]!;
        if (budget.tryAcquire(nextTask.byteLen)) {
          cursor += 1;
          prefetched = prepareTaskWithHeldBudget(nextTask);
        }
      }

      try {
        let uploaded = false;
        for (let attempt = 0; attempt < 24 && !uploaded; attempt++) {
          if (signal.aborted) throw new DOMException("Canceled", "AbortError");
          const useHdr = useHeaderUploadRoute;
          const url = useHdr
            ? `${cap.baseUrl}/lan/v1/upload/${cap.transferId}`
            : `${cap.baseUrl}/lan/v1/upload/${cap.transferId}/${task.blockIndex}`;
          const headers: Record<string, string> = useHdr
            ? {
                Authorization: `Bearer ${cap.token}`,
                "X-Block-Blake3": hashHex,
                "X-Block-Index": String(task.blockIndex),
              }
            : {
                Authorization: `Bearer ${cap.token}`,
                "X-Block-Blake3": hashHex,
              };
          const resp = await xhrUploadBlob(url, headers, uploadBlob, signal);
          if (useHdr && (resp.status === 404 || resp.status === 405)) {
            useHeaderUploadRoute = false;
            continue;
          }
          if (resp.status === 429) {
            await sleepMs(RETRY_429_DELAY_MS);
            continue;
          }
          if (resp.status < 200 || resp.status >= 300) {
            throw new Error(
              resp.responseText || `Upload failed at block ${task.blockIndex} (${resp.status})`,
            );
          }
          uploaded = true;
        }
        if (!uploaded) {
          throw new Error(`Server write credit window timed out at block ${task.blockIndex}`);
        }
      } finally {
        budget.release(task.byteLen);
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
    budget.close();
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
  const budget = new ByteBudget(MAX_INFLIGHT_RAM_BYTES);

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

    // Track buffered fetched blocks awaiting ordered/queued disk write against the 32 MiB ceiling.
    let writeQueue: Promise<void> = Promise.resolve();
    let firstWriteError: Error | null = null;
    const enqueueWrite = (fn: () => Promise<void>): Promise<void> => {
      writeQueue = writeQueue.then(fn).catch((err) => {
        if (!firstWriteError) {
          firstWriteError = err instanceof Error ? err : new Error(String(err));
        }
      });
      return writeQueue;
    };

    if (zip64) {
      // Download files sequentially into Zip64 (overlapped fetches up to 32 MiB budget, ordered ZIP flush)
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
            if (firstWriteError) throw firstWriteError;
            if (signal.aborted) throw new DOMException("Canceled", "AbortError");
            const idx = fileCursor++;
            if (idx >= fileTasks.length) return;
            const task = fileTasks[idx]!;
            if (!(await budget.acquire(task.byteLen, signal))) {
              throw new DOMException("Canceled", "AbortError");
            }
            let buf: ArrayBuffer;
            try {
              const verified = await fetchAndVerifyRangeBlock(cap, task, hashPool, signal);
              buf = verified.buf;
              blockHashesHex[task.globalBlockIndex] = verified.hashHex;
            } catch (err) {
              budget.release(task.byteLen);
              throw err;
            }
            readyBufs.set(idx, buf);
            void enqueueWrite(async () => {
              while (readyBufs.has(nextFlushOrder)) {
                const orderedBuf = readyBufs.get(nextFlushOrder)!;
                readyBufs.delete(nextFlushOrder);
                const len = orderedBuf.byteLength;
                try {
                  await zip64!.writeChunk(new Uint8Array(orderedBuf));
                } finally {
                  budget.release(len);
                }
                bytesDone += len;
                blocksDone += 1;
                nextFlushOrder += 1;
                emitProgress();
              }
            });
          }
        };

        if (fileTasks.length > 0) {
          const workers = Math.min(opts.streams ?? resolveDefaultStreams(), fileTasks.length);
          await Promise.all(Array.from({ length: workers }, () => runRangeWorker()));
        }
        await writeQueue;
        if (firstWriteError) throw firstWriteError;
        await zip64.endEntry();
      }
    } else {
      let cursor = 0;
      const workerCount = Math.min(
        opts.streams ?? resolveDefaultStreams(),
        Math.max(1, tasks.length),
      );

      const runRangeWorker = async () => {
        while (true) {
          if (firstWriteError) throw firstWriteError;
          if (signal.aborted) throw new DOMException("Canceled", "AbortError");
          const idx = cursor++;
          if (idx >= tasks.length) return;
          const task = tasks[idx]!;
          if (!(await budget.acquire(task.byteLen, signal))) {
            throw new DOMException("Canceled", "AbortError");
          }
          let buf: ArrayBuffer;
          try {
            const verified = await fetchAndVerifyRangeBlock(cap, task, hashPool, signal);
            buf = verified.buf;
            blockHashesHex[task.globalBlockIndex] = verified.hashHex;
          } catch (err) {
            budget.release(task.byteLen);
            throw err;
          }

          void enqueueWrite(async () => {
            try {
              if (fsaWritable) {
                await fsaWritable.write({
                  type: "write",
                  position: task.offsetInFile,
                  data: new Uint8Array(buf),
                });
              } else if (dirWriter) {
                dirWriter.enqueueChunk(
                  task.fileSlot,
                  task.offsetInFile,
                  buf,
                  task.isFinalChunkOfFile,
                );
              } else if (opfsWorker) {
                await opfsWorker.writeAt(task.offsetInFile, buf);
              }
            } finally {
              budget.release(task.byteLen);
            }
            bytesDone += task.byteLen;
            blocksDone += 1;
            emitProgress();
          });
        }
      };

      if (tasks.length > 0) {
        await Promise.all(Array.from({ length: workerCount }, () => runRangeWorker()));
      }
      await writeQueue;
      if (firstWriteError) throw firstWriteError;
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
    budget.close();
    hashPool.terminate();
  }
}
