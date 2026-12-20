import { createBLAKE3 } from "hash-wasm";
import type { DiskLabRow } from "./types.js";

function makeOffsets(
  totalBytes: number,
  chunkSize: number,
  outOfOrder: boolean,
): Array<[number, number]> {
  const offsets: Array<[number, number]> = [];
  let pos = 0;
  while (pos < totalBytes) {
    const len = Math.min(chunkSize, totalBytes - pos);
    offsets.push([pos, len]);
    pos += len;
  }
  if (outOfOrder && offsets.length > 4) {
    const reordered: Array<[number, number]> = [];
    const visited = new Uint8Array(offsets.length);
    const stride = Math.min(7, offsets.length - 1);
    let idx = 0;
    for (let i = 0; i < offsets.length; i++) {
      while (visited[idx] === 1) {
        idx = (idx + 1) % offsets.length;
      }
      visited[idx] = 1;
      const item = offsets[idx];
      if (item !== undefined) {
        reordered.push(item);
      }
      idx = (idx + stride) % offsets.length;
    }
    return reordered;
  }
  return offsets;
}

async function runOpfsWrite(
  root: FileSystemDirectoryHandle,
  totalBytes: number,
  writeSize: number,
  outOfOrder: boolean,
): Promise<DiskLabRow> {
  const fileName = `se-opfs-bench-${writeSize}-${outOfOrder ? "ooo" : "seq"}.bin`;
  const handle = await root.getFileHandle(fileName, {
    create: true,
  });

  const access = await handle.createSyncAccessHandle();
  const payload = new Uint8Array(writeSize);
  payload.fill(0x5a);
  const offsets = makeOffsets(totalBytes, writeSize, outOfOrder);

  try {
    access.truncate(totalBytes);
    const t0 = performance.now();
    for (const [offset, len] of offsets) {
      const slice = len === payload.byteLength ? payload : payload.subarray(0, len);
      access.write(slice, { at: offset });
    }
    const tIo = performance.now();
    access.flush();
    const tFlush = performance.now();

    const ioMs = Math.max(tIo - t0, 0.001);
    const flushMs = Math.max(tFlush - tIo, 0);
    const totalMs = Math.max(tFlush - t0, 0.001);

    return {
      backend: "opfs",
      operation: "write",
      pattern: outOfOrder ? "out_of_order" : "sequential",
      writeSizeBytes: writeSize,
      totalBytes,
      ioElapsedMs: ioMs,
      flushElapsedMs: flushMs,
      totalElapsedMs: totalMs,
      preFlushMbPerS: totalBytes / 1_000_000 / (ioMs / 1000),
      effectiveMbPerS: totalBytes / 1_000_000 / (totalMs / 1000),
      userAgent: navigator.userAgent,
    };
  } finally {
    access.close();
    await root.removeEntry(fileName).catch(() => {});
  }
}

async function runOpfsReadAndHash(
  root: FileSystemDirectoryHandle,
  totalBytes: number,
  blockSize: number,
): Promise<DiskLabRow[]> {
  const fileName = "se-opfs-read-source.bin";
  const handle = await root.getFileHandle(fileName, {
    create: true,
  });
  const access = await handle.createSyncAccessHandle();
  const writeBuf = new Uint8Array(4 * 1024 * 1024);
  writeBuf.fill(0x3c);

  try {
    let pos = 0;
    while (pos < totalBytes) {
      const len = Math.min(writeBuf.byteLength, totalBytes - pos);
      access.write(writeBuf.subarray(0, len), { at: pos });
      pos += len;
    }
    access.flush();
  } finally {
    access.close();
  }

  try {
    const file = await handle.getFile();
    const rows: DiskLabRow[] = [];

    for (const withHash of [false, true]) {
      const hasher = withHash ? await createBLAKE3() : null;
      const blockHashes: Uint8Array[] = [];
      const t0 = performance.now();
      for (let offset = 0; offset < file.size; offset += blockSize) {
        const end = Math.min(file.size, offset + blockSize);
        const ab = await file.slice(offset, end).arrayBuffer();
        if (hasher !== null) {
          hasher.init();
          hasher.update(new Uint8Array(ab));
          blockHashes.push(hasher.digest("binary"));
        }
      }
      if (hasher !== null) {
        hasher.init();
        for (const h of blockHashes) {
          hasher.update(h);
        }
        hasher.digest("hex");
      }
      const elapsedMs = Math.max(performance.now() - t0, 0.001);
      const mbS = totalBytes / 1_000_000 / (elapsedMs / 1000);
      rows.push({
        backend: "file_slice",
        operation: withHash ? "read_blake3" : "read_only",
        pattern: "sequential",
        writeSizeBytes: blockSize,
        totalBytes,
        ioElapsedMs: elapsedMs,
        flushElapsedMs: 0,
        totalElapsedMs: elapsedMs,
        preFlushMbPerS: mbS,
        effectiveMbPerS: mbS,
        userAgent: navigator.userAgent,
      });
    }

    return rows;
  } finally {
    await root.removeEntry(fileName).catch(() => {});
  }
}

self.onmessage = async (ev: MessageEvent<{ bytesMib: number }>) => {
  try {
    const totalBytes = ev.data.bytesMib * 1024 * 1024;
    const root = await navigator.storage.getDirectory();
    const results: DiskLabRow[] = [];

    const cases: Array<[number, boolean]> = [
      [64 * 1024, false],
      [64 * 1024, true],
      [256 * 1024, false],
      [1024 * 1024, false],
      [4 * 1024 * 1024, false],
      [4 * 1024 * 1024, true],
    ];

    for (const [writeSize, outOfOrder] of cases) {
      const row = await runOpfsWrite(root, totalBytes, writeSize, outOfOrder);
      results.push(row);
      self.postMessage({ type: "progress", row });
    }

    const readRows = await runOpfsReadAndHash(root, totalBytes, 4 * 1024 * 1024);
    for (const row of readRows) {
      results.push(row);
      self.postMessage({ type: "progress", row });
    }

    self.postMessage({ type: "done", results });
  } catch (err) {
    self.postMessage({ type: "error", error: err instanceof Error ? err.message : String(err) });
  }
};
