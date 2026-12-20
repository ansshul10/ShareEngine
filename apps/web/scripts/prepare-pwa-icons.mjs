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

function renderIconPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  // #F86939 orange background, #111111 opposing chevrons inside safe maskable area
  const strokeHalf = size * 0.045;
  for (let y = 0; y < size; y++) {
    const rowOff = y * (1 + size * 4);
    raw[rowOff] = 0; // filter 0
    for (let x = 0; x < size; x++) {
      const nx = x / size;
      const ny = y / size;
      // Left chevron: (0.41,0.31) -> (0.26,0.50) -> (0.41,0.69)
      // Right chevron: (0.59,0.31) -> (0.74,0.50) -> (0.59,0.69)
      const d1 = distToSegment(nx, ny, 0.41, 0.31, 0.26, 0.5);
      const d2 = distToSegment(nx, ny, 0.26, 0.5, 0.41, 0.69);
      const d3 = distToSegment(nx, ny, 0.59, 0.31, 0.74, 0.5);
      const d4 = distToSegment(nx, ny, 0.74, 0.5, 0.59, 0.69);
      const minDistPx = Math.min(d1, d2, d3, d4) * size;
      const isInk = minDistPx <= strokeHalf;
      const px = rowOff + 1 + x * 4;
      raw[px] = isInk ? 0x11 : 0xf8;
      raw[px + 1] = isInk ? 0x11 : 0x69;
      raw[px + 2] = isInk ? 0x11 : 0x39;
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

