import { describe, expect, it } from "vitest";
import { BlockBitmap } from "./block-bitmap.js";

describe("BlockBitmap", () => {
  it("tracks completed blocks and base64 roundtrips cleanly", () => {
    const bm = new BlockBitmap(19);
    expect(bm.completedCount()).toBe(0);
    expect(bm.isComplete()).toBe(false);
    expect(bm.missingIndices()).toHaveLength(19);

    expect(bm.mark(0)).toBe(true);
    expect(bm.mark(0)).toBe(false);
    bm.mark(7);
    bm.mark(8);
    bm.mark(18);

    expect(bm.has(0)).toBe(true);
    expect(bm.has(7)).toBe(true);
    expect(bm.has(8)).toBe(true);
    expect(bm.has(18)).toBe(true);
    expect(bm.has(1)).toBe(false);
    expect(bm.completedCount()).toBe(4);

    const encoded = bm.toBase64();
    const decoded = BlockBitmap.fromBase64(encoded, 19);
    expect(decoded.completedCount()).toBe(4);
    expect(decoded.missingIndices()).toEqual([
      1, 2, 3, 4, 5, 6, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
  });
});

