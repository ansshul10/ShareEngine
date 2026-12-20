import { describe, expect, it } from "vitest";
import {
  buildFingerprintKey,
  deleteResumeRecord,
  findResumeRecord,
  listResumableTransfers,
  saveResumeRecord,
  updateResumeBitmap,
} from "./resume-store.js";
import { BlockBitmap } from "./block-bitmap.js";

describe("Resume store", () => {
  it("persists, updates bitmaps, lists, and deletes transfer records cleanly", async () => {
    const fp = {
      name: "dataset.tar",
      totalBytes: 16 * 1024 * 1024,
      mtimeMs: 1712345678000,
      firstBlockHash: "aa".repeat(32),
      lastBlockHash: "bb".repeat(32),
    };
    const key = buildFingerprintKey(fp);
    const bm = new BlockBitmap(4);
    bm.mark(0);

    await saveResumeRecord({
      fingerprintKey: key,
      fingerprint: fp,
      transferId: 42,
      direction: "receive",
      peerDeviceId: "peer-1",
      peerName: "Pixel",
      isFolder: false,
      rootName: "dataset.tar",
      totalBlocks: 4,
      blockSize: 4 * 1024 * 1024,
      bitmapBase64: bm.toBase64(),
      completedBlocks: 1,
      storageMode: "opfs",
      opfsFileName: "se-recv-42.bin",
      updatedAt: 100,
    });

    bm.mark(1);
    bm.mark(2);
    await updateResumeBitmap(key, bm.toBase64(), 3);

    const found = await findResumeRecord(fp);
    expect(found).not.toBeNull();
    expect(found?.completedBlocks).toBe(3);

    const decoded = BlockBitmap.fromBase64(found!.bitmapBase64, 4);
    expect(decoded.missingIndices()).toEqual([3]);

    const list = await listResumableTransfers();
    expect(list.some((r) => r.fingerprintKey === key)).toBe(true);

    await deleteResumeRecord(key);
    expect(await findResumeRecord(fp)).toBeNull();
  });
});

