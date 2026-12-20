const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32Update(prevCrc: number, data: Uint8Array): number {
  let c = (prevCrc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.byteLength; i++) {
    c = (CRC_TABLE[(c ^ (data[i] ?? 0)) & 0xff]! ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface Zip64Sink {
  writeAt: (offset: number, data: Uint8Array) => void | Promise<void>;
}

interface CompletedZipEntry {
  nameBytes: Uint8Array;
  dosTime: number;
  dosDate: number;
  crc32: number;
  size: number;
  localHeaderOffset: number;
  zip64Sizes: boolean;
}

const textEncoder = new TextEncoder();

function toDosDateTime(mtimeMs: number): { dosTime: number; dosDate: number } {
  const d = new Date(mtimeMs || Date.now());
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);
  return {
    dosTime: (hours << 11) | (minutes << 5) | seconds,
    dosDate: ((year - 1980) << 9) | (month << 5) | day,
  };
}

/**
 * Streaming Store-only (method 0) ZIP64 writer backed by a positional write sink
 * (OPFS SyncAccessHandle or disk stream), keeping memory O(central directory) even
 * for multi-GB archives and >65,535 files.
 */
export class Zip64Writer {
  private readonly sink: Zip64Sink;
  private offset = 0;
  private entries: CompletedZipEntry[] = [];
  private active: {
    nameBytes: Uint8Array;
    dosTime: number;
    dosDate: number;
    localHeaderOffset: number;
    zip64Sizes: boolean;
    crc32: number;
    written: number;
  } | null = null;

  constructor(sink: Zip64Sink) {
    this.sink = sink;
  }

  get bytesWritten(): number {
    return this.offset;
  }

  async startEntry(relativePath: string, mtimeMs: number, expectedSize = 0): Promise<void> {
    if (this.active) {
      throw new Error("Previous ZIP entry not closed before starting next entry");
    }
    const nameBytes = textEncoder.encode(relativePath);
    const { dosTime, dosDate } = toDosDateTime(mtimeMs);
    const localHeaderOffset = this.offset;
    const zip64Sizes = expectedSize >= 0xffffffff;
    const extraLen = zip64Sizes ? 20 : 0;

    const hdr = new Uint8Array(30 + nameBytes.byteLength + extraLen);
    const v = new DataView(hdr.buffer);
    v.setUint32(0, 0x04034b50, true); // Local file header signature
    v.setUint16(4, zip64Sizes ? 45 : 20, true); // version needed to extract
    v.setUint16(6, 0x0808, true); // flags: bit 3 (Data Descriptor) + bit 11 (UTF-8)
    v.setUint16(8, 0, true); // compression method: 0 (STORE)
    v.setUint16(10, dosTime, true);
    v.setUint16(12, dosDate, true);
    v.setUint32(14, 0, true); // CRC-32 written in Data Descriptor
    v.setUint32(18, zip64Sizes ? 0xffffffff : 0, true);
    v.setUint32(22, zip64Sizes ? 0xffffffff : 0, true);
    v.setUint16(26, nameBytes.byteLength, true);
    v.setUint16(28, extraLen, true);
    hdr.set(nameBytes, 30);

    if (zip64Sizes) {
      const exOff = 30 + nameBytes.byteLength;
      v.setUint16(exOff, 0x0001, true);
      v.setUint16(exOff + 2, 16, true);
      v.setBigUint64(exOff + 4, 0n, true);
      v.setBigUint64(exOff + 12, 0n, true);
    }

    await this.sink.writeAt(this.offset, hdr);
    this.offset += hdr.byteLength;
    this.active = {
      nameBytes,
      dosTime,
      dosDate,
      localHeaderOffset,
      zip64Sizes,
      crc32: 0,
      written: 0,
    };
  }

  async writeChunk(chunk: Uint8Array): Promise<void> {
    if (!this.active) throw new Error("No active ZIP entry");
    if (chunk.byteLength === 0) return;
    this.active.crc32 = crc32Update(this.active.crc32, chunk);
    this.active.written += chunk.byteLength;
    await this.sink.writeAt(this.offset, chunk);
    this.offset += chunk.byteLength;
  }

  async endEntry(): Promise<void> {
    if (!this.active) return;
    const cur = this.active;
    this.active = null;
    const useZip64Desc = cur.zip64Sizes || cur.written >= 0xffffffff;

    if (useZip64Desc) {
      const dd = new Uint8Array(24);
      const v = new DataView(dd.buffer);
      v.setUint32(0, 0x08074b50, true);
      v.setUint32(4, cur.crc32 >>> 0, true);
      v.setBigUint64(8, BigInt(cur.written), true);
      v.setBigUint64(16, BigInt(cur.written), true);
      await this.sink.writeAt(this.offset, dd);
      this.offset += dd.byteLength;
    } else {
      const dd = new Uint8Array(16);
      const v = new DataView(dd.buffer);
      v.setUint32(0, 0x08074b50, true);
      v.setUint32(4, cur.crc32 >>> 0, true);
      v.setUint32(8, cur.written >>> 0, true);
      v.setUint32(12, cur.written >>> 0, true);
      await this.sink.writeAt(this.offset, dd);
      this.offset += dd.byteLength;
    }

    this.entries.push({
      nameBytes: cur.nameBytes,
      dosTime: cur.dosTime,
      dosDate: cur.dosDate,
      crc32: cur.crc32 >>> 0,
      size: cur.written,
      localHeaderOffset: cur.localHeaderOffset,
      zip64Sizes: useZip64Desc,
    });
  }

  async finalize(forceZip64 = false): Promise<number> {
    if (this.active) {
      await this.endEntry();
    }

    const cdOffset = this.offset;
    let cdSize = 0;

    for (const e of this.entries) {
      const needZip64Size = e.size >= 0xffffffff || e.zip64Sizes;
      const needZip64Off = e.localHeaderOffset >= 0xffffffff;
      const extraFieldBytes =
        (needZip64Size ? 16 : 0) + (needZip64Off ? 8 : 0);
      const totalExtra = extraFieldBytes > 0 ? 4 + extraFieldBytes : 0;

      const rec = new Uint8Array(46 + e.nameBytes.byteLength + totalExtra);
      const v = new DataView(rec.buffer);
      v.setUint32(0, 0x02014b50, true); // Central Directory File Header
      v.setUint16(4, 45, true); // version made by (ZIP64)
      v.setUint16(6, needZip64Size || needZip64Off ? 45 : 20, true);
      v.setUint16(8, 0x0808, true); // flags
      v.setUint16(10, 0, true); // STORE
      v.setUint16(12, e.dosTime, true);
      v.setUint16(14, e.dosDate, true);
      v.setUint32(16, e.crc32, true);
      v.setUint32(20, needZip64Size ? 0xffffffff : e.size >>> 0, true);
      v.setUint32(24, needZip64Size ? 0xffffffff : e.size >>> 0, true);
      v.setUint16(28, e.nameBytes.byteLength, true);
      v.setUint16(30, totalExtra, true);
      v.setUint16(32, 0, true);
      v.setUint16(34, 0, true);
      v.setUint16(36, 0, true);
      v.setUint32(38, 0, true);
      v.setUint32(42, needZip64Off ? 0xffffffff : e.localHeaderOffset >>> 0, true);
      rec.set(e.nameBytes, 46);

      if (totalExtra > 0) {
        let p = 46 + e.nameBytes.byteLength;
        v.setUint16(p, 0x0001, true);
        v.setUint16(p + 2, extraFieldBytes, true);
        p += 4;
        if (needZip64Size) {
          v.setBigUint64(p, BigInt(e.size), true);
          v.setBigUint64(p + 8, BigInt(e.size), true);
          p += 16;
        }
        if (needZip64Off) {
          v.setBigUint64(p, BigInt(e.localHeaderOffset), true);
        }
      }

      await this.sink.writeAt(this.offset, rec);
      this.offset += rec.byteLength;
      cdSize += rec.byteLength;
    }

    const useZip64Eocd =
      forceZip64 ||
      this.entries.length >= 0xffff ||
      cdOffset >= 0xffffffff ||
      cdSize >= 0xffffffff ||
      this.entries.some((e) => e.size >= 0xffffffff || e.localHeaderOffset >= 0xffffffff);

    if (useZip64Eocd) {
      const z64EocdOffset = this.offset;
      const z64 = new Uint8Array(56);
      const zv = new DataView(z64.buffer);
      zv.setUint32(0, 0x06064b50, true); // ZIP64 EOCD signature
      zv.setBigUint64(4, 44n, true); // size of remaining fields
      zv.setUint16(12, 45, true); // version made by
      zv.setUint16(14, 45, true); // version needed
      zv.setUint32(16, 0, true);
      zv.setUint32(20, 0, true);
      zv.setBigUint64(24, BigInt(this.entries.length), true);
      zv.setBigUint64(32, BigInt(this.entries.length), true);
      zv.setBigUint64(40, BigInt(cdSize), true);
      zv.setBigUint64(48, BigInt(cdOffset), true);
      await this.sink.writeAt(this.offset, z64);
      this.offset += z64.byteLength;

      const loc = new Uint8Array(20);
      const lv = new DataView(loc.buffer);
      lv.setUint32(0, 0x07064b50, true); // ZIP64 EOCD locator
      lv.setUint32(4, 0, true);
      lv.setBigUint64(8, BigInt(z64EocdOffset), true);
      lv.setUint32(16, 1, true);
      await this.sink.writeAt(this.offset, loc);
      this.offset += loc.byteLength;
    }

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, useZip64Eocd ? 0xffff : Math.min(0xffff, this.entries.length), true);
    ev.setUint16(10, useZip64Eocd ? 0xffff : Math.min(0xffff, this.entries.length), true);
    ev.setUint32(12, useZip64Eocd ? 0xffffffff : cdSize >>> 0, true);
    ev.setUint32(16, useZip64Eocd ? 0xffffffff : cdOffset >>> 0, true);
    ev.setUint16(20, 0, true);
    await this.sink.writeAt(this.offset, eocd);
    this.offset += eocd.byteLength;

    return this.offset;
  }
}

