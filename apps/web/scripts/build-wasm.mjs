import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(webDir, "../..");
const outDir = path.join(webDir, "src/lib/wasm");
const outWasm = path.join(outDir, "se_wasm.wasm");

fs.mkdirSync(outDir, { recursive: true });

const res = spawnSync(
  "cargo",
  ["build", "-p", "se-wasm", "--target", "wasm32-unknown-unknown", "--release"],
  { cwd: repoRoot, stdio: "inherit" },
);

if (res.status === 0) {
  const builtPath = path.join(repoRoot, "target/wasm32-unknown-unknown/release/se_wasm.wasm");
  fs.copyFileSync(builtPath, outWasm);
  const kb = (fs.statSync(outWasm).size / 1024).toFixed(2);
  console.log(`Built se_wasm.wasm: ${kb} KB -> ${path.relative(repoRoot, outWasm)}`);
} else if (fs.existsSync(outWasm)) {
  console.warn("cargo wasm32 build skipped; reusing checked-in se_wasm.wasm");
} else {
  throw new Error(`Failed to build se-wasm (exit ${res.status ?? "unknown"})`);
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

