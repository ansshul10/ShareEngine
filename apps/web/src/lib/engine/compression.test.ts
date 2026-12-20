import { describe, expect, it } from "vitest";
import { evaluateCompressionSample, shouldSkipCompressionByName } from "./compression.js";

describe("Adaptive compression policy", () => {
  it("skips known pre-compressed extensions", () => {
    for (const ext of ["jpg", "png", "webp", "mp4", "mkv", "zip", "7z", "rar", "pdf", "docx", "xlsx", "apk"]) {
      expect(shouldSkipCompressionByName(`sample.${ext.toUpperCase()}`)).toBe(true);
    }
    expect(shouldSkipCompressionByName("logs.txt")).toBe(false);
    expect(shouldSkipCompressionByName("bundle.tar")).toBe(false);
  });

  it("enables zstd only when ratio < 0.8, compress throughput > link speed, and <= 600 MB/s", () => {
    const enabled = evaluateCompressionSample({
      rawLength: 256 * 1024,
      compressedLength: 90 * 1024,
      elapsedMs: 1.5, // ~174 MB/s
      measuredLinkBytesPerSec: 40_000_000,
      mode: "auto",
      fileName: "server.log",
    });
    expect(enabled.enabled).toBe(true);

    const tooSlowCpu = evaluateCompressionSample({
      rawLength: 256 * 1024,
      compressedLength: 90 * 1024,
      elapsedMs: 15, // ~17 MB/s < 40 MB/s link
      measuredLinkBytesPerSec: 40_000_000,
      mode: "auto",
      fileName: "server.log",
    });
    expect(tooSlowCpu.enabled).toBe(false);

    const tooFastLink = evaluateCompressionSample({
      rawLength: 256 * 1024,
      compressedLength: 40 * 1024,
      elapsedMs: 0.2,
      measuredLinkBytesPerSec: 700_000_000,
      mode: "auto",
      fileName: "server.log",
    });
    expect(tooFastLink.enabled).toBe(false);

    const poorRatio = evaluateCompressionSample({
      rawLength: 256 * 1024,
      compressedLength: 220 * 1024,
      elapsedMs: 1,
      measuredLinkBytesPerSec: 20_000_000,
      mode: "auto",
      fileName: "data.bin",
    });
    expect(poorRatio.enabled).toBe(false);
  });
});

