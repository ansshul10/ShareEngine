import { bytesToHex, getBlake3Wasm } from "./blake3.js";

type HashWorkerMsg =
  | { type: "init-shared"; buffer: SharedArrayBuffer }
  | { type: "hash-shared"; jobId: number; offset: number; length: number }
  | { type: "hash-buf"; jobId: number; buffer: ArrayBuffer; returnBuffer?: boolean };

let sharedView: Uint8Array | null = null;

self.onmessage = async (ev: MessageEvent<HashWorkerMsg>) => {
  const msg = ev.data;
  if (msg.type === "init-shared") {
    sharedView = new Uint8Array(msg.buffer);
    await getBlake3Wasm();
    self.postMessage({ type: "ready" });
    return;
  }

  try {
    const wasm = await getBlake3Wasm();
    const t0 = performance.now();
    let digest: Uint8Array;
    if (msg.type === "hash-shared") {
      if (!sharedView) throw new Error("SharedArrayBuffer not initialized");
      digest = wasm.hashBytes(sharedView.subarray(msg.offset, msg.offset + msg.length));
      const elapsedMs = performance.now() - t0;
      self.postMessage({
        type: "hash-result",
        jobId: msg.jobId,
        hashHex: bytesToHex(digest),
        elapsedMs,
      });
      return;
    }

    digest = wasm.hashBytes(new Uint8Array(msg.buffer));
    const elapsedMs = performance.now() - t0;
    if (msg.returnBuffer) {
      self.postMessage(
        {
          type: "hash-result",
          jobId: msg.jobId,
          hashHex: bytesToHex(digest),
          elapsedMs,
          buffer: msg.buffer,
        },
        [msg.buffer] as unknown as Transferable[],
      );
    } else {
      self.postMessage({
        type: "hash-result",
        jobId: msg.jobId,
        hashHex: bytesToHex(digest),
        elapsedMs,
      });
    }
  } catch (err) {
    if (msg.type === "hash-buf" && msg.returnBuffer) {
      self.postMessage(
        {
          type: "hash-error",
          jobId: msg.jobId,
          message: err instanceof Error ? err.message : String(err),
          buffer: msg.buffer,
        },
        [msg.buffer] as unknown as Transferable[],
      );
    } else {
      self.postMessage({
        type: "hash-error",
        jobId: msg.jobId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
};

