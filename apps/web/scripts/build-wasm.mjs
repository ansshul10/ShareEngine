import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(webDir, "../..");
const outDir = path.join(webDir, "src/lib/wasm");
const outWasm = path.join(outDir, "se_wasm.wasm");
const outWasmSimd = path.join(outDir, "se_wasm_simd.wasm");
const builtPath = path.join(repoRoot, "target/wasm32-unknown-unknown/release/se_wasm.wasm");

fs.mkdirSync(outDir, { recursive: true });

// 1) Scalar fallback WASM build (universal baseline)
const scalarRes = spawnSync(
  "cargo",
  ["build", "-p", "se-wasm", "--target", "wasm32-unknown-unknown", "--release"],
  { cwd: repoRoot, stdio: "inherit" },
);

if (scalarRes.status === 0) {
  fs.copyFileSync(builtPath, outWasm);
  const kb = (fs.statSync(outWasm).size / 1024).toFixed(2);
  console.log(`Built se_wasm.wasm: ${kb} KB -> ${path.relative(repoRoot, outWasm)}`);
} else if (fs.existsSync(outWasm)) {
  console.warn("cargo wasm32 scalar build skipped; reusing checked-in se_wasm.wasm");
} else {
  throw new Error(`Failed to build se-wasm (exit ${scalarRes.status ?? "unknown"})`);
}

// 2) SIMD128 WASM build (Chrome 91+, Firefox 89+, Safari 16.4+)
const simdFlags = [process.env.RUSTFLAGS, "-C target-feature=+simd128"]
  .filter(Boolean)
  .join(" ");
const simdRes = spawnSync(
  "cargo",
  [
    "build",
    "-p",
    "se-wasm",
    "--target",
    "wasm32-unknown-unknown",
    "--release",
    "--features",
    "simd128",
  ],
  {
    cwd: repoRoot,
    env: { ...process.env, RUSTFLAGS: simdFlags },
    stdio: "inherit",
  },
);

if (simdRes.status === 0) {
  fs.copyFileSync(builtPath, outWasmSimd);
  const kbSimd = (fs.statSync(outWasmSimd).size / 1024).toFixed(2);
  console.log(`Built se_wasm_simd.wasm: ${kbSimd} KB -> ${path.relative(repoRoot, outWasmSimd)}`);
} else if (fs.existsSync(outWasmSimd)) {
  console.warn("cargo wasm32 simd128 build skipped; reusing checked-in se_wasm_simd.wasm");
} else {
  throw new Error(`Failed to build se-wasm simd128 (exit ${simdRes.status ?? "unknown"})`);
}

const zstdSrc = path.join(webDir, "node_modules/@bokuweb/zstd-wasm/dist/web/zstd.wasm");
const zstdOut = path.join(outDir, "zstd.wasm");
if (fs.existsSync(zstdSrc)) {
  fs.copyFileSync(zstdSrc, zstdOut);
  const zKb = (fs.statSync(zstdOut).size / 1024).toFixed(2);
  console.log(`Staged zstd.wasm: ${zKb} KB -> ${path.relative(repoRoot, zstdOut)}`);
} else if (fs.existsSync(zstdOut)) {
  console.warn("zstd.wasm source not found in node_modules; reusing checked-in zstd.wasm");
}

