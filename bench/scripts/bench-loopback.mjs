import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");

function runStep(label, cmd, args) {
  console.log(`\n=== ${label} ===`);
  const actualCmd = process.platform === "win32" && cmd === "pnpm" ? "cmd.exe" : cmd;
  const actualArgs = process.platform === "win32" && cmd === "pnpm" ? ["/c", "pnpm", ...args] : args;
  const res = spawnSync(actualCmd, actualArgs, {
    cwd: rootDir,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${String(res.status)}`);
  }
}

runStep("1/5 Rust quic-lab loopback", "cargo", [
  "run",
  "--release",
  "-p",
  "quic-lab",
  "--",
  "loopback",
  "--bytes-mib",
  process.env.SE_QUIC_MIB ?? "512",
]);

runStep("2/5 Rust native disk-lab", "cargo", [
  "run",
  "--release",
  "-p",
  "disk-lab",
  "--",
  "--bytes-mib",
  process.env.SE_DISK_NATIVE_MIB ?? "512",
]);

runStep("3/5 Browser disk-lab loopback (OPFS + WASM BLAKE3)", "pnpm", [
  "--filter",
  "@shareengine/disk-lab-web",
  "bench:loopback",
]);

runStep("4/6 Browser webrtc-lab two-tab loopback matrix", "pnpm", [
  "--filter",
  "@shareengine/webrtc-lab",
  "bench:loopback",
]);

runStep("5/6 Browser webrtc-lab ceiling diagnostics", "node", [
  "bench/webrtc-lab/scripts/run-diagnostics.mjs",
]);

runStep("6/6 Generate SVG charts & REPORT.md", "node", [
  "bench/scripts/generate-report.mjs",
]);

