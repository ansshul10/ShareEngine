import { describe, expect, it } from "vitest";
import { Zip64Writer } from "./zip64.js";

describe("Zip64Writer", () => {
  it("writes valid store-only ZIP64 containers extractable cleanly", async () => {
    const chunks = new Map<number, Uint8Array>();
    let maxLen = 0;

    const writer = new Zip64Writer({
      writeAt(offset, data) {
        chunks.set(offset, new Uint8Array(data));
        maxLen = Math.max(maxLen, offset + data.byteLength);
      },
    });

    await writer.startEntry("docs/hello.txt", 1700000000000, 11);
    await writer.writeChunk(new TextEncoder().encode("hello world"));
    await writer.endEntry();

    await writer.startEntry("empty.txt", 1700000000000, 0);
    await writer.endEntry();

    const totalSize = await writer.finalize(true);
    expect(totalSize).toBe(maxLen);

    const out = new Uint8Array(totalSize);
    for (const [off, buf] of chunks) {
      out.set(buf, off);
    }

    const view = new DataView(out.buffer);
    // Local file header magic
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    // EOCD signature at end - 22
    expect(view.getUint32(totalSize - 22, true)).toBe(0x06054b50);
    // ZIP64 EOCD Locator signature at end - 42
    expect(view.getUint32(totalSize - 42, true)).toBe(0x07064b50);
    // ZIP64 EOCD signature at end - 98
    expect(view.getUint32(totalSize - 98, true)).toBe(0x06064b50);
    expect(view.getBigUint64(totalSize - 98 + 24, true)).toBe(2n);
  });
});

