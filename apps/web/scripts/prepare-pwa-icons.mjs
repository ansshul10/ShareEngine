import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const iconsDir = path.resolve(__dirname, "../public/icons");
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

function chunk(type, data) {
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

function renderIconPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  // #F86939 orange background with Arctic #F5F4EB two-piece lightning blade mark ("06 · Flash")
  const strokeHalf = 1 / 64;
  for (let y = 0; y < size; y++) {
    const rowOff = y * (1 + size * 4);
    raw[rowOff] = 0; // filter 0
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;
      // Top blade: M36 13 L18 30.5 H35 Z  Bottom blade: M28 51 L46 33.5 H29 Z (on 64x64 grid)
      const dTop = distToTriangle(nx, ny, 36 / 64, 13 / 64, 18 / 64, 30.5 / 64, 35 / 64, 30.5 / 64);
      const dBot = distToTriangle(nx, ny, 28 / 64, 51 / 64, 46 / 64, 33.5 / 64, 29 / 64, 33.5 / 64);
      const signedPx = (Math.min(dTop, dBot) - strokeHalf) * size;
      const cov = Math.max(0, Math.min(1, 0.5 - signedPx));
      const px = rowOff + 1 + x * 4;
      raw[px] = Math.round(0xf8 + (0xf5 - 0xf8) * cov);
      raw[px + 1] = Math.round(0x69 + (0xf4 - 0x69) * cov);
      raw[px + 2] = Math.round(0x39 + (0xeb - 0x39) * cov);
      raw[px + 3] = 0xff;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", compressed),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const sz of [192, 512]) {
  const outPath = path.join(iconsDir, `icon-${sz}.png`);
  fs.writeFileSync(outPath, renderIconPng(sz));
  console.log(`Generated ${path.relative(iconsDir, outPath)} (${fs.statSync(outPath).size} B)`);
}

