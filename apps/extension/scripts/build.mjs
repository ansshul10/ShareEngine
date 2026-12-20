import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { buildExtensionManifest } from "./manifest.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(__dirname, "..");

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
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function distToTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const inside = !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
  const edge = Math.min(
    distToSegment(px, py, ax, ay, bx, by),
    distToSegment(px, py, bx, by, cx, cy),
    distToSegment(px, py, cx, cy, ax, ay),
  );
  return inside ? -edge : edge;
}

function renderFlashPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const rCorner = size * 0.28;
  const halfStroke = 1 / 64;
  for (let y = 0; y < size; y++) {
    const rowOff = y * (1 + size * 4);
    raw[rowOff] = 0;
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;
      // Rounded-square pill mask + "06 · Flash" (#F86939 + #F5F4EB twin lightning blades)
      const qx = Math.abs(x + 0.5 - size / 2) - (size / 2 - rCorner);
      const qy = Math.abs(y + 0.5 - size / 2) - (size / 2 - rCorner);
      const boxDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rCorner;
      const alpha = Math.max(0, Math.min(1, 0.5 - boxDist));

      const dTop = distToTriangle(nx, ny, 36 / 64, 13 / 64, 18 / 64, 30.5 / 64, 35 / 64, 30.5 / 64);
      const dBot = distToTriangle(nx, ny, 28 / 64, 51 / 64, 46 / 64, 33.5 / 64, 29 / 64, 33.5 / 64);
      const cov = Math.max(0, Math.min(1, 0.5 - (Math.min(dTop, dBot) - halfStroke) * size));

      const px = rowOff + 1 + x * 4;
      raw[px] = Math.round(0xf8 + (0xf5 - 0xf8) * cov);
      raw[px + 1] = Math.round(0x69 + (0xf4 - 0x69) * cov);
      raw[px + 2] = Math.round(0x39 + (0xeb - 0x39) * cov);
      raw[px + 3] = Math.round(alpha * 255);
    }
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

function buildTarget(target) {
  const res = spawnSync(
    process.platform === "win32" ? "cmd.exe" : "pnpm",
    process.platform === "win32"
      ? ["/c", "pnpm", "exec", "vite", "build", "--mode", target]
      : ["exec", "vite", "build", "--mode", target],
    { cwd: extDir, stdio: "inherit" },
  );
  if (res.status !== 0) {
    throw new Error(`vite build failed for extension target ${target}`);
  }

  const outDir = path.join(extDir, "dist", target);
  const iconsDir = path.join(outDir, "icons");
  fs.mkdirSync(iconsDir, { recursive: true });
  for (const sz of [16, 32, 48, 128]) {
    fs.writeFileSync(path.join(iconsDir, `icon-${sz}.png`), renderFlashPng(sz));
  }
  fs.writeFileSync(
    path.join(outDir, "manifest.json"),
    `${JSON.stringify(buildExtensionManifest(target), null, 2)}\n`,
    "utf8",
  );
  console.log(`Built MV3 extension (${target}) -> ${outDir}`);
}

const onlyTarget = process.argv[2];
if (onlyTarget === "chrome" || onlyTarget === "firefox") {
  buildTarget(onlyTarget);
} else {
  buildTarget("chrome");
  buildTarget("firefox");
}
