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

export async function runFsaWriteBench(
  handle: FileSystemFileHandle,
  bytesMib: number,
  onProgress: (row: DiskLabRow) => void,
): Promise<DiskLabRow[]> {
  const totalBytes = bytesMib * 1024 * 1024;
  const cases: Array<[number, boolean]> = [
    [64 * 1024, false],
    [256 * 1024, false],
    [4 * 1024 * 1024, false],
    [4 * 1024 * 1024, true],
  ];

  const rows: DiskLabRow[] = [];
  for (const [writeSize, outOfOrder] of cases) {
    const writable = await handle.createWritable({ keepExistingData: false });
    const payload = new Uint8Array(writeSize);
    payload.fill(0x5a);
    const offsets = makeOffsets(totalBytes, writeSize, outOfOrder);

    const t0 = performance.now();
    for (const [offset, len] of offsets) {
      const slice = len === payload.byteLength ? payload : payload.subarray(0, len);
      await writable.write({ type: "write", position: offset, data: slice });
    }
    const tIo = performance.now();
    await writable.close();
    const tFlush = performance.now();

    const ioMs = Math.max(tIo - t0, 0.001);
    const flushMs = Math.max(tFlush - tIo, 0);
    const totalMs = Math.max(tFlush - t0, 0.001);

    const row: DiskLabRow = {
      backend: "fsa",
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
    rows.push(row);
    onProgress(row);
  }
  return rows;
}

