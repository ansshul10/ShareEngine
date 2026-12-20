import type { CollectedFileEntry } from "./file-collector.js";
import type { ManifestEntryWire } from "./control.js";

export const SMALL_FILE_THRESHOLD = 1024 * 1024; // 1 MiB
export const PACK_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB
export const PACK_ENTRY_MAGIC = 0x5345504b; // "SEPK"
export const PACK_ENTRY_HEADER_LEN = 24;

export interface PackPart {
  entryIndex: number;
  headerBytes: Uint8Array;
  file: File;
  offsetInPack: number;
  payloadOffsetInPack: number;
  payloadLength: number;
}

export interface VirtualPack {
  packIndex: number;
  fileIndex: number;
  totalBytes: number;
  parts: PackPart[];
}

export interface SendPlan {
  largeEntries: Array<{ fileIndex: number; entry: CollectedFileEntry; manifestEntry: ManifestEntryWire }>;
  packs: VirtualPack[];
  manifestEntries: ManifestEntryWire[];
  packTotalBytes: number[];
  smallFileCount: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodePackEntryHeader(pathBytes: Uint8Array, mtimeMs: number, payloadSize: number): Uint8Array {
  const header = new Uint8Array(PACK_ENTRY_HEADER_LEN + pathBytes.byteLength);
  const view = new DataView(header.buffer);
  view.setUint32(0, PACK_ENTRY_MAGIC, true);
  view.setUint16(4, pathBytes.byteLength, true);
  view.setUint16(6, 0, true);
  view.setFloat64(8, mtimeMs, true);
  view.setBigUint64(16, BigInt(payloadSize), true);
  header.set(pathBytes, PACK_ENTRY_HEADER_LEN);
  return header;
}

export function buildSendPlan(entries: CollectedFileEntry[]): SendPlan {
  const largeEntries: SendPlan["largeEntries"] = [];
  const smallEntries: Array<{ entryIndex: number; entry: CollectedFileEntry }> = [];
  const manifestEntries: ManifestEntryWire[] = new Array(entries.length);

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.size < SMALL_FILE_THRESHOLD && entries.length > 1) {
      smallEntries.push({ entryIndex: i, entry });
    } else {
      const fileIndex = largeEntries.length;
      const manifestEntry: ManifestEntryWire = {
        index: i,
        relativePath: entry.relativePath,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        mime: entry.mime,
        packed: false,
      };
      manifestEntries[i] = manifestEntry;
      largeEntries.push({ fileIndex, entry, manifestEntry });
    }
  }

  const packs: VirtualPack[] = [];
  let curParts: PackPart[] = [];
  let curPackBytes = 0;
  const packBaseFileIndex = largeEntries.length;

  const flushPack = () => {
    if (curParts.length === 0) return;
    const packIndex = packs.length;
    packs.push({
      packIndex,
      fileIndex: packBaseFileIndex + packIndex,
      totalBytes: curPackBytes,
      parts: curParts,
    });
    curParts = [];
    curPackBytes = 0;
  };

  for (const { entryIndex, entry } of smallEntries) {
    const pathBytes = textEncoder.encode(entry.relativePath);
    const headerBytes = encodePackEntryHeader(pathBytes, entry.mtimeMs, entry.size);
    const recordBytes = headerBytes.byteLength + entry.size;

    if (curParts.length > 0 && curPackBytes + recordBytes > PACK_MAX_BYTES) {
      flushPack();
    }

    const packIndex = packs.length;
    const offsetInPack = curPackBytes;
    const payloadOffsetInPack = offsetInPack + headerBytes.byteLength;
    curParts.push({
      entryIndex,
      headerBytes,
      file: entry.file,
      offsetInPack,
      payloadOffsetInPack,
      payloadLength: entry.size,
    });
    curPackBytes += recordBytes;

    manifestEntries[entryIndex] = {
      index: entryIndex,
      relativePath: entry.relativePath,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      mime: entry.mime,
      packed: true,
      packIndex,
      packOffset: offsetInPack,
    };
  }
  flushPack();

  return {
    largeEntries,
    packs,
    manifestEntries,
    packTotalBytes: packs.map((p) => p.totalBytes),
    smallFileCount: smallEntries.length,
  };
}

/**
 * Materializes a slice `[blockOffset, blockOffset + blockLength)` from a virtual pack
 * into a single block buffer without ever retaining all small files in RAM.
 */
export async function readPackSlice(
  pack: VirtualPack,
  blockOffset: number,
  blockLength: number,
): Promise<Uint8Array> {
  const end = Math.min(pack.totalBytes, blockOffset + blockLength);
  const outLen = Math.max(0, end - blockOffset);
  const out = new Uint8Array(outLen);
  if (outLen === 0) return out;

  // Binary search first part whose end > blockOffset
  let lo = 0;
  let hi = pack.parts.length - 1;
  let startPartIdx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const part = pack.parts[mid]!;
    const partEnd = part.payloadOffsetInPack + part.payloadLength;
    if (partEnd <= blockOffset) {
      lo = mid + 1;
      startPartIdx = lo;
    } else {
      startPartIdx = mid;
      hi = mid - 1;
    }
  }

  for (let i = startPartIdx; i < pack.parts.length; i++) {
    const part = pack.parts[i]!;
    const partEnd = part.payloadOffsetInPack + part.payloadLength;
    if (part.offsetInPack >= end) break;

    // Copy header portion overlapping [blockOffset, end)
    const hdrStart = part.offsetInPack;
    const hdrEnd = part.payloadOffsetInPack;
    const hLo = Math.max(blockOffset, hdrStart);
    const hHi = Math.min(end, hdrEnd);
    if (hHi > hLo) {
      out.set(
        part.headerBytes.subarray(hLo - hdrStart, hHi - hdrStart),
        hLo - blockOffset,
      );
    }

    // Copy payload portion overlapping [blockOffset, end)
    const pLo = Math.max(blockOffset, part.payloadOffsetInPack);
    const pHi = Math.min(end, partEnd);
    if (pHi > pLo) {
      const sliceBuf = await part.file
        .slice(pLo - part.payloadOffsetInPack, pHi - part.payloadOffsetInPack)
        .arrayBuffer();
      out.set(new Uint8Array(sliceBuf), pLo - blockOffset);
    }
  }

  return out;
}

export interface UnpackCallbacks {
  onEntryStart: (relativePath: string, mtimeMs: number, totalSize: number) => void | Promise<void>;
  onEntryData: (chunk: Uint8Array) => void | Promise<void>;
  onEntryEnd: () => void | Promise<void>;
}

/**
 * Stateful streaming parser decoding contiguous bytes from an 8 MiB pack.
 */
export class PackUnpackStream {
  private mode: "header" | "path" | "payload" = "header";
  private tmp = new Uint8Array(PACK_ENTRY_HEADER_LEN);
  private tmpPos = 0;
  private pathLen = 0;
  private pathBuf = new Uint8Array(0);
  private mtimeMs = 0;
  private remainingPayload = 0;
  private currentSize = 0;
  private readonly cb: UnpackCallbacks;

  constructor(cb: UnpackCallbacks) {
    this.cb = cb;
  }

  async push(chunk: Uint8Array): Promise<void> {
    let pos = 0;
    while (pos < chunk.byteLength) {
      if (this.mode === "header") {
        const take = Math.min(PACK_ENTRY_HEADER_LEN - this.tmpPos, chunk.byteLength - pos);
        this.tmp.set(chunk.subarray(pos, pos + take), this.tmpPos);
        this.tmpPos += take;
        pos += take;

        if (this.tmpPos === PACK_ENTRY_HEADER_LEN) {
          const view = new DataView(this.tmp.buffer);
          const magic = view.getUint32(0, true);
          if (magic !== PACK_ENTRY_MAGIC) {
            throw new Error(`Corrupt pack entry magic: 0x${magic.toString(16)}`);
          }
          this.pathLen = view.getUint16(4, true);
          this.mtimeMs = view.getFloat64(8, true);
          const bigSize = view.getBigUint64(16, true);
          this.currentSize = Number(bigSize);
          this.remainingPayload = this.currentSize;
          this.tmpPos = 0;
          this.pathBuf = new Uint8Array(this.pathLen);
          this.mode = "path";
          if (this.pathLen === 0) {
            throw new Error("Pack entry has empty path");
          }
        }
      } else if (this.mode === "path") {
        const take = Math.min(this.pathLen - this.tmpPos, chunk.byteLength - pos);
        this.pathBuf.set(chunk.subarray(pos, pos + take), this.tmpPos);
        this.tmpPos += take;
        pos += take;

        if (this.tmpPos === this.pathLen) {
          const relPath = textDecoder.decode(this.pathBuf);
          this.tmpPos = 0;
          await this.cb.onEntryStart(relPath, this.mtimeMs, this.currentSize);
          if (this.remainingPayload === 0) {
            await this.cb.onEntryEnd();
            this.mode = "header";
          } else {
            this.mode = "payload";
          }
        }
      } else {
        const take = Math.min(this.remainingPayload, chunk.byteLength - pos);
        if (take > 0) {
          await this.cb.onEntryData(chunk.subarray(pos, pos + take));
          this.remainingPayload -= take;
          pos += take;
        }
        if (this.remainingPayload === 0) {
          await this.cb.onEntryEnd();
          this.mode = "header";
        }
      }
    }
  }
}

