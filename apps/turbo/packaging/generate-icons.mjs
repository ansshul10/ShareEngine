import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const iconsDir = path.resolve(__dirname, "icons");
fs.mkdirSync(iconsDir, { recursive: true });

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

function distToTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  const inside = !(hasNeg && hasPos);
  const edgeDist = Math.min(
    distToSegment(px, py, ax, ay, bx, by),
    distToSegment(px, py, bx, by, cx, cy),
    distToSegment(px, py, cx, cy, ax, ay),
  );
  return inside ? -edgeDist : edgeDist;
}

/**
 * Renders the "06 · Flash" ShareEngine rounded-square icon (#F86939 + Arctic #F5F4EB twin blades)
 * as straight RGBA pixels matching apps/web/public/favicon.svg and apps/turbo/src/tray.rs.
 */
function renderIconRgba(size) {
  const rgba = new Uint8Array(size * size * 4);
  const rx = 18 / 64;
  const half = 0.5 - rx;
  const strokeHalf = 1 / 64;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;

      // Signed distance to rounded square squircle
      const qx = Math.abs(nx - 0.5) - half;
      const qy = Math.abs(ny - 0.5) - half;
      const boxDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rx;
      const alpha = Math.max(0, Math.min(1, 0.5 - boxDist * size));
      if (alpha <= 0) {
        continue;
      }

      const dTop = distToTriangle(nx, ny, 36 / 64, 13 / 64, 18 / 64, 30.5 / 64, 35 / 64, 30.5 / 64);
      const dBot = distToTriangle(nx, ny, 28 / 64, 51 / 64, 46 / 64, 33.5 / 64, 29 / 64, 33.5 / 64);
      const cov = Math.max(0, Math.min(1, 0.5 - (Math.min(dTop, dBot) - strokeHalf) * size));

      const idx = (y * size + x) * 4;
      rgba[idx] = Math.round(0xf8 + (0xf5 - 0xf8) * cov);
      rgba[idx + 1] = Math.round(0x69 + (0xf4 - 0x69) * cov);
      rgba[idx + 2] = Math.round(0x39 + (0xeb - 0x39) * cov);
      rgba[idx + 3] = Math.round(255 * alpha);
    }
  }
  return rgba;
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const rowOff = y * (1 + size * 4);
    raw[rowOff] = 0;
    raw.set(rgba.subarray(y * size * 4, (y + 1) * size * 4), rowOff + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function encodeIcoDibEntry(size, rgba) {
  const headerSize = 40;
  const xorSize = size * size * 4;
  const andStride = Math.ceil(size / 32) * 4;
  const andSize = andStride * size;
  const buf = Buffer.alloc(headerSize + xorSize + andSize);

  buf.writeUInt32LE(headerSize, 0);
  buf.writeInt32LE(size, 4);
  buf.writeInt32LE(size * 2, 8); // biHeight = 2 * height (XOR + AND)
  buf.writeUInt16LE(1, 12); // biPlanes
  buf.writeUInt16LE(32, 14); // biBitCount
  buf.writeUInt32LE(0, 16); // BI_RGB
  buf.writeUInt32LE(xorSize, 20);

  for (let y = 0; y < size; y++) {
    const srcY = size - 1 - y; // Bottom-up row order
    const dstRow = headerSize + y * size * 4;
    const andRow = headerSize + xorSize + y * andStride;

    for (let x = 0; x < size; x++) {
      const s = (srcY * size + x) * 4;
      const d = dstRow + x * 4;
      const r = rgba[s];
      const g = rgba[s + 1];
      const b = rgba[s + 2];
      const a = rgba[s + 3];
      buf[d] = b;
      buf[d + 1] = g;
      buf[d + 2] = r;
      buf[d + 3] = a;

      if (a < 128) {
        buf[andRow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }
  return buf;
}

function buildIco(sizes) {
  const entries = sizes.map((size) => ({ size, data: encodeIcoDibEntry(size, renderIconRgba(size)) }));
  const dirSize = 6 + entries.length * 16;
  const dir = Buffer.alloc(dirSize);
  dir.writeUInt16LE(0, 0); // reserved
  dir.writeUInt16LE(1, 2); // type = ICO
  dir.writeUInt16LE(entries.length, 4);

  let offset = dirSize;
  entries.forEach((entry, i) => {
    const off = 6 + i * 16;
    dir[off] = entry.size === 256 ? 0 : entry.size;
    dir[off + 1] = entry.size === 256 ? 0 : entry.size;
    dir[off + 2] = 0;
    dir[off + 3] = 0;
    dir.writeUInt16LE(1, off + 4);
    dir.writeUInt16LE(32, off + 6);
    dir.writeUInt32LE(entry.data.length, off + 8);
    dir.writeUInt32LE(offset, off + 12);
    offset += entry.data.length;
  });

  return Buffer.concat([dir, ...entries.map((e) => e.data)]);
}

function buildIcns(typesAndSizes) {
  const chunks = typesAndSizes.map(([type, size]) => {
    const png = encodePng(size, renderIconRgba(size));
    const head = Buffer.alloc(8);
    head.write(type, 0, 4, "ascii");
    head.writeUInt32BE(8 + png.length, 4);
    return Buffer.concat([head, png]);
  });
  const totalLen = 8 + chunks.reduce((acc, c) => acc + c.length, 0);
  const icnsHead = Buffer.alloc(8);
  icnsHead.write("icns", 0, 4, "ascii");
  icnsHead.writeUInt32BE(totalLen, 4);
  return Buffer.concat([icnsHead, ...chunks]);
}

const icoPath = path.join(iconsDir, "shareengine-turbo.ico");
fs.writeFileSync(icoPath, buildIco([16, 32, 48, 256]));
console.log(`Generated shareengine-turbo.ico (${fs.statSync(icoPath).size} B)`);

const icnsPath = path.join(iconsDir, "shareengine-turbo.icns");
fs.writeFileSync(
  icnsPath,
  buildIcns([
    ["icp4", 16],
    ["icp5", 32],
    ["ic07", 128],
    ["ic08", 256],
    ["ic09", 512],
  ]),
);
console.log(`Generated shareengine-turbo.icns (${fs.statSync(icnsPath).size} B)`);

for (const sz of [256, 512]) {
  const pngPath = path.join(iconsDir, `shareengine-turbo-${sz}.png`);
  fs.writeFileSync(pngPath, encodePng(sz, renderIconRgba(sz)));
  console.log(`Generated shareengine-turbo-${sz}.png (${fs.statSync(pngPath).size} B)`);
}

