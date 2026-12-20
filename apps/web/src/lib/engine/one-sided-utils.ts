import type { LanSessionFileEntry, OneSidedCapabilityWire } from "$lib/proto/index.js";
import { DEFAULT_BLOCK_SIZE } from "./frame.js";
import { sanitizeRelativePath } from "./sanitize.js";

export interface FlatUploadBlock {
  blockIndex: number;
  entryIndex: number;
  relativePath: string;
  offsetInFile: number;
  byteLen: number;
}

export interface FlatDownloadRangeTask {
  globalBlockIndex: number;
  fileIndex: number;
  fileSlot: number;
  relativePath: string;
  offsetInFile: number;
  start: number;
  end: number;
  byteLen: number;
  isFinalChunkOfFile: boolean;
}

/**
 * Checks whether a peer's advertised LAN baseUrl can be reached cleanly from the current web origin
 * without violating browser Mixed Content policies.
 */
export function isLanEndpointCompatible(
  baseUrl: string,
  pageProtocol = typeof window !== "undefined" ? window.location.protocol : "https:",
): boolean {
  try {
    const parsed = new URL(baseUrl);
    if (pageProtocol === "https:") {
      if (parsed.protocol === "https:") return true;
      return (
        parsed.protocol === "http:" &&
        (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
      );
    }
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Canonical string signed by the Desktop peer's identity keypair so signaling tampering
 * cannot redirect uploads/downloads to an attacker host or hijack tokens.
 */
export function buildOneSidedCapSignMessage(
  cap: Pick<OneSidedCapabilityWire, "transferId" | "baseUrl" | "token" | "expiresAt">,
): string {
  return `se-one-sided-v1|${cap.transferId}|${cap.baseUrl}|${cap.token}|${cap.expiresAt}`;
}

/**
 * Builds deterministic upload file list from browser `CollectedBundle` entries (matching server block indexing).
 */
export function buildUploadLanFiles(
  entries: Array<{ relativePath: string; size: number }>,
): LanSessionFileEntry[] {
  return entries.map((e, idx) => ({
    fileIndex: idx,
    relativePath: sanitizeRelativePath(e.relativePath, `file-${idx}.bin`),
    size: e.size,
  }));
}

/**
 * Flattens file entries into deterministic 4 MiB aligned block indices matching `apps/turbo/src/lan_server.rs`.
 */
export function buildFlatUploadBlocks(
  entries: Array<{ relativePath: string; size: number }>,
  blockSize = DEFAULT_BLOCK_SIZE,
): FlatUploadBlock[] {
  const blocks: FlatUploadBlock[] = [];
  let blockIdx = 0;
  for (let ei = 0; ei < entries.length; ei++) {
    const entry = entries[ei]!;
    if (entry.size === 0) continue;
    const count = Math.ceil(entry.size / blockSize);
    for (let b = 0; b < count; b++) {
      const off = b * blockSize;
      const len = Math.min(blockSize, entry.size - off);
      blocks.push({
        blockIndex: blockIdx++,
        entryIndex: ei,
        relativePath: entry.relativePath,
        offsetInFile: off,
        byteLen: len,
      });
    }
  }
  return blocks;
}

/**
 * Flattens remote `LanSessionFileEntry[]` into 4 MiB aligned HTTP `Range` block tasks.
 */
export function buildFlatDownloadTasks(
  files: LanSessionFileEntry[],
  blockSize = DEFAULT_BLOCK_SIZE,
): FlatDownloadRangeTask[] {
  const tasks: FlatDownloadRangeTask[] = [];
  let globalIdx = 0;
  for (let slot = 0; slot < files.length; slot++) {
    const f = files[slot]!;
    if (f.size === 0) continue;
    const count = Math.ceil(f.size / blockSize);
    for (let b = 0; b < count; b++) {
      const start = b * blockSize;
      const byteLen = Math.min(blockSize, f.size - start);
      const end = start + byteLen - 1;
      tasks.push({
        globalBlockIndex: globalIdx++,
        fileIndex: f.fileIndex,
        fileSlot: slot,
        relativePath: sanitizeRelativePath(f.relativePath, `file-${f.fileIndex}.bin`),
        offsetInFile: start,
        start,
        end,
        byteLen,
        isFinalChunkOfFile: b + 1 === count,
      });
    }
  }
  return tasks;
}

