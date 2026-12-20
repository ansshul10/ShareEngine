import { describe, expect, it } from "vitest";
import { DEFAULT_BLOCK_SIZE } from "./frame.js";
import {
  buildFlatDownloadTasks,
  buildFlatUploadBlocks,
  buildOneSidedCapSignMessage,
  isLanEndpointCompatible,
} from "./one-sided-utils.js";

describe("One-Sided Turbo helpers", () => {
  it("enforces Mixed Content compatibility rules against https and http page origins", () => {
    expect(isLanEndpointCompatible("https://192-168-1-42.lan.shareengine.test:47901", "https:")).toBe(true);
    expect(isLanEndpointCompatible("http://127.0.0.1:47901", "https:")).toBe(true);
    expect(isLanEndpointCompatible("http://192.168.1.42:47901", "https:")).toBe(false);
    expect(isLanEndpointCompatible("http://192.168.1.42:47901", "http:")).toBe(true);
    expect(isLanEndpointCompatible("not-a-url", "https:")).toBe(false);
  });

  it("builds deterministic aligned 4 MiB upload blocks and download ranges across files", () => {
    const entries = [
      { relativePath: "a.bin", size: DEFAULT_BLOCK_SIZE + 1024 },
      { relativePath: "empty.txt", size: 0 },
      { relativePath: "sub/b.bin", size: 512 },
    ];
    const up = buildFlatUploadBlocks(entries);
    expect(up.map((b) => [b.blockIndex, b.entryIndex, b.offsetInFile, b.byteLen])).toEqual([
      [0, 0, 0, DEFAULT_BLOCK_SIZE],
      [1, 0, DEFAULT_BLOCK_SIZE, 1024],
      [2, 2, 0, 512],
    ]);

    const dl = buildFlatDownloadTasks(
      entries.map((e, i) => ({ fileIndex: i, relativePath: e.relativePath, size: e.size })),
    );
    expect(dl.map((d) => [d.globalBlockIndex, d.fileIndex, d.start, d.end, d.isFinalChunkOfFile])).toEqual([
      [0, 0, 0, DEFAULT_BLOCK_SIZE - 1, false],
      [1, 0, DEFAULT_BLOCK_SIZE, DEFAULT_BLOCK_SIZE + 1023, true],
      [2, 2, 0, 511, true],
    ]);
  });

  it("formats canonical capability signing strings deterministically", () => {
    const msg = buildOneSidedCapSignMessage({
      transferId: 77,
      baseUrl: "https://192-168-1-5.lan.test:47901",
      token: "deadbeef",
      expiresAt: 1760000000000,
    });
    expect(msg).toBe("se-one-sided-v1|77|https://192-168-1-5.lan.test:47901|deadbeef|1760000000000");
  });
});

