import zstdWasmUrl from "../wasm/zstd.wasm?url";

export type CompressionSetting = "auto" | "off" | "on";

export const COMPRESSION_SAMPLE_BYTES = 256 * 1024;
export const COMPRESSION_RATIO_THRESHOLD = 0.8;
export const COMPRESSION_MAX_LINK_BYTES_PER_SEC = 600_000_000;

const SKIP_EXTENSIONS = new Set([
  "jpg",
  "jpeg",
  "png",
  "webp",
  "avif",
  "gif",
  "mp4",
  "mkv",
  "mov",
  "webm",
  "zip",
  "7z",
  "rar",
  "gz",
  "bz2",
  "xz",
  "zst",
  "pdf",
  "docx",
  "xlsx",
  "pptx",
  "apk",
  "woff2",
]);

export function shouldSkipCompressionByName(fileName: string): boolean {
  const clean = fileName.trim().toLowerCase();
  const dot = clean.lastIndexOf(".");
  if (dot <= 0 || dot === clean.length - 1) return false;
  const ext = clean.slice(dot + 1);
  return SKIP_EXTENSIONS.has(ext);
}

export interface CompressionSampleDecision {
  enabled: boolean;
  ratio: number;
  compressBytesPerSec: number;
  reason: string;
}

export function evaluateCompressionSample(params: {
  rawLength: number;
  compressedLength: number;
  elapsedMs: number;
  measuredLinkBytesPerSec: number;
  mode: CompressionSetting;
  fileName: string;
}): CompressionSampleDecision {
  const { rawLength, compressedLength, elapsedMs, measuredLinkBytesPerSec, mode, fileName } = params;

  if (mode === "off") {
    return { enabled: false, ratio: 1, compressBytesPerSec: 0, reason: "Compression set to Off" };
  }
  if (measuredLinkBytesPerSec > COMPRESSION_MAX_LINK_BYTES_PER_SEC) {
    return {
      enabled: false,
      ratio: 1,
      compressBytesPerSec: 0,
      reason: "Disabled automatically above 600 MB/s link rate",
    };
  }
  if (mode === "auto" && shouldSkipCompressionByName(fileName)) {
    return {
      enabled: false,
      ratio: 1,
      compressBytesPerSec: 0,
      reason: "Skipped pre-compressed file extension",
    };
  }
  if (rawLength <= 0) {
    return { enabled: false, ratio: 1, compressBytesPerSec: 0, reason: "Empty input" };
  }

  const ratio = compressedLength / rawLength;
  const secs = Math.max(elapsedMs / 1000, 0.0001);
  const compressBytesPerSec = rawLength / secs;

  if (mode === "on") {
    const helps = ratio < 0.96;
    return {
      enabled: helps,
      ratio,
      compressBytesPerSec,
      reason: helps ? "Compression forced On" : "Incompressible payload even with On",
    };
  }

  if (ratio >= COMPRESSION_RATIO_THRESHOLD) {
    return {
      enabled: false,
      ratio,
      compressBytesPerSec,
      reason: `Sample ratio ${ratio.toFixed(2)} >= 0.80`,
    };
  }

  if (measuredLinkBytesPerSec > 0 && compressBytesPerSec <= measuredLinkBytesPerSec) {
    return {
      enabled: false,
      ratio,
      compressBytesPerSec,
      reason: "Compression throughput below link rate",
    };
  }

  return {
    enabled: true,
    ratio,
    compressBytesPerSec,
    reason: `Enabled zstd level 1 (ratio ${ratio.toFixed(2)})`,
  };
}

export interface ZstdCodec {
  compress: (data: Uint8Array, level?: number) => Uint8Array;
  decompress: (data: Uint8Array) => Uint8Array;
}

let codecPromise: Promise<ZstdCodec> | null = null;

export function getZstdCodec(): Promise<ZstdCodec> {
  if (!codecPromise) {
    codecPromise = (async () => {
      const mod = await import("@bokuweb/zstd-wasm");
      await (mod.init as (wasmPath?: string) => Promise<void>)(zstdWasmUrl);
      return {
        compress: (data: Uint8Array, level = 1) => mod.compress(data, level),
        decompress: (data: Uint8Array) => mod.decompress(data),
      };
    })();
  }
  return codecPromise;
}
