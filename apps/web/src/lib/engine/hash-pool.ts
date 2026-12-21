import { DEFAULT_BLOCK_SIZE } from "./frame.js";

const MAX_WORKERS = 4;

interface PendingJob {
  resolve: (res: { hashHex: string; elapsedMs: number; buffer?: ArrayBuffer }) => void;
  reject: (err: Error) => void;
  slot?: number;
}

export type HashMode = "shared-sab-pool" | "single-worker" | "inline-wasm";

export class LazyBlake3Pool {
  mode: HashMode;
  private workers: Worker[] = [];
  private sharedBuf: SharedArrayBuffer | null = null;
  private sharedView: Uint8Array | null = null;
  private freeSlots: number[] = [];
  private slotWaiters: Array<(slot: number) => void> = [];
  private nextJobId = 1;
  private nextWorkerIdx = 0;
  private pending = new Map<number, PendingJob>();
  private initPromise: Promise<void> | null = null;
  private totalBusyMs = 0;
  private createdAt = performance.now();
  private terminated = false;

  constructor() {
    const canWorker = typeof Worker !== "undefined";
    const canSab =
      typeof SharedArrayBuffer !== "undefined" &&
      Boolean((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated);

    if (canWorker && canSab) {
      this.mode = "shared-sab-pool";
    } else if (canWorker) {
      this.mode = "single-worker";
    } else {
      this.mode = "inline-wasm";
    }
  }

  private async ensureInit(): Promise<void> {
    if (this.terminated) throw new Error("Hash pool terminated");
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      if (this.mode === "inline-wasm") return;

      const count =
        this.mode === "shared-sab-pool"
          ? Math.min(MAX_WORKERS, Math.max(2, (globalThis.navigator?.hardwareConcurrency ?? 4) >>> 0))
          : 1;

      if (this.mode === "shared-sab-pool") {
        this.sharedBuf = new SharedArrayBuffer(count * DEFAULT_BLOCK_SIZE);
        this.sharedView = new Uint8Array(this.sharedBuf);
        for (let i = 0; i < count; i++) this.freeSlots.push(i);
      }

      const readyPromises: Array<Promise<void>> = [];
      try {
        for (let i = 0; i < count; i++) {
          const w = new Worker(new URL("./hash-worker.ts", import.meta.url), { type: "module" });
          w.onmessage = (
            ev: MessageEvent<{
              type: string;
              jobId: number;
              hashHex?: string;
              elapsedMs?: number;
              buffer?: ArrayBuffer;
              message?: string;
            }>,
          ) => {
            const m = ev.data;
            if (m.type === "hash-result" && typeof m.hashHex === "string") {
              const job = this.pending.get(m.jobId);
              if (!job) return;
              this.pending.delete(m.jobId);
              this.totalBusyMs += m.elapsedMs ?? 0;
              if (typeof job.slot === "number") this.releaseSlot(job.slot);
              job.resolve({
                hashHex: m.hashHex,
                elapsedMs: m.elapsedMs ?? 0,
                ...(m.buffer ? { buffer: m.buffer } : {}),
              });
            } else if (m.type === "hash-error") {
              const job = this.pending.get(m.jobId);
              if (!job) return;
              this.pending.delete(m.jobId);
              if (typeof job.slot === "number") this.releaseSlot(job.slot);
              job.reject(new Error(m.message ?? "Hash worker failure"));
            }
          };
          w.onerror = (ev) => {
            for (const [, job] of this.pending) {
              job.reject(new Error(ev.message || "Worker error"));
            }
            this.pending.clear();
          };

          if (this.mode === "shared-sab-pool" && this.sharedBuf) {
            readyPromises.push(
              new Promise((resolve, reject) => {
                const onReady = (ev: MessageEvent<{ type: string }>) => {
                  if (ev.data?.type === "ready") {
                    w.removeEventListener("message", onReady);
                    resolve();
                  }
                };
                w.addEventListener("message", onReady);
                w.addEventListener("error", (err) => reject(new Error(err.message)), { once: true });
                w.postMessage({ type: "init-shared", buffer: this.sharedBuf });
              }),
            );
          }
          this.workers.push(w);
        }

        if (readyPromises.length > 0) {
          await Promise.all(readyPromises);
        }
      } catch {
        for (const w of this.workers) w.terminate();
        this.workers = [];
        this.sharedBuf = null;
        this.sharedView = null;
        this.freeSlots = [];
        this.mode = "inline-wasm";
      }
    })();

    return this.initPromise;
  }

  private async acquireSlot(): Promise<number> {
    const free = this.freeSlots.pop();
    if (typeof free === "number") return free;
    return await new Promise<number>((resolve) => {
      this.slotWaiters.push(resolve);
    });
  }

  private releaseSlot(slot: number): void {
    const waiter = this.slotWaiters.shift();
    if (waiter) {
      waiter(slot);
    } else {
      this.freeSlots.push(slot);
    }
  }

  async hashBlock(data: Uint8Array): Promise<string> {
    await this.ensureInit();
    if (this.terminated) throw new Error("Hash pool terminated");

    if (this.mode === "inline-wasm") {
      const { bytesToHex, getBlake3Wasm } = await import("./blake3.js");
      const t0 = performance.now();
      const wasm = await getBlake3Wasm();
      const hex = bytesToHex(wasm.hashBytes(data));
      this.totalBusyMs += performance.now() - t0;
      return hex;
    }

    const jobId = this.nextJobId++;
    if (this.mode === "shared-sab-pool" && this.sharedView) {
      const slot = await this.acquireSlot();
      const offset = slot * DEFAULT_BLOCK_SIZE;
      this.sharedView.set(data, offset);
      const worker = this.workers[slot % this.workers.length]!;
      const res = await new Promise<{ hashHex: string; elapsedMs: number }>((resolve, reject) => {
        this.pending.set(jobId, { resolve, reject, slot });
        worker.postMessage({ type: "hash-shared", jobId, offset, length: data.byteLength });
      });
      return res.hashHex;
    }

    const worker = this.workers[this.nextWorkerIdx++ % this.workers.length]!;
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const res = await new Promise<{ hashHex: string; elapsedMs: number }>((resolve, reject) => {
      this.pending.set(jobId, { resolve, reject });
      worker.postMessage({ type: "hash-buf", jobId, buffer: copy.buffer }, [copy.buffer]);
    });
    return res.hashHex;
  }

  /**
   * Single-copy worker hashing via zero-copy `ArrayBuffer` transfer round-trip.
   * Eliminates SharedArrayBuffer double-copying when the caller owns a whole `ArrayBuffer`.
   */
  async hashOwnedBuffer(buffer: ArrayBuffer): Promise<{ hashHex: string; buffer: ArrayBuffer }> {
    await this.ensureInit();
    if (this.terminated) throw new Error("Hash pool terminated");

    if (this.mode === "inline-wasm" || this.workers.length === 0) {
      const { bytesToHex, getBlake3Wasm } = await import("./blake3.js");
      const t0 = performance.now();
      const wasm = await getBlake3Wasm();
      const hashHex = bytesToHex(wasm.hashBytes(new Uint8Array(buffer)));
      this.totalBusyMs += performance.now() - t0;
      return { hashHex, buffer };
    }

    const jobId = this.nextJobId++;
    const worker = this.workers[this.nextWorkerIdx++ % this.workers.length]!;
    const res = await new Promise<{ hashHex: string; elapsedMs: number; buffer?: ArrayBuffer }>(
      (resolve, reject) => {
        this.pending.set(jobId, { resolve, reject });
        worker.postMessage({ type: "hash-buf", jobId, buffer, returnBuffer: true }, [buffer]);
      },
    );
    if (!res.buffer) {
      throw new Error("Hash worker failed to return transferred buffer");
    }
    return { hashHex: res.hashHex, buffer: res.buffer };
  }

  async hashRoot(blockHashesHex: string[]): Promise<string> {
    const { getBlake3Wasm } = await import("./blake3.js");
    const wasm = await getBlake3Wasm();
    return wasm.hashRootHex(blockHashesHex);
  }

  getCpuBusyRatio(): number {
    const elapsed = Math.max(100, performance.now() - this.createdAt);
    const workers = Math.max(1, this.workers.length);
    return Math.min(1, this.totalBusyMs / (elapsed * workers));
  }

  terminate(): void {
    this.terminated = true;
    for (const w of this.workers) w.terminate();
    this.workers = [];
    for (const [, job] of this.pending) {
      job.reject(new Error("Hash pool terminated"));
    }
    this.pending.clear();
  }
}
