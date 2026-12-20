import { chromium, expect, test } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const webDir = path.join(rootDir, "apps/web");
const extDir = path.join(rootDir, "apps/extension");

const SIGNAL_PORT = 8804;
const WEB_PORT = 4183;
const ORIGIN = `http://127.0.0.1:${WEB_PORT}`;

let signalProc: ChildProcess | null = null;
let webProc: ChildProcess | null = null;

async function waitForHttp(url: string, timeoutMs = 45_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status === 404) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

test.beforeAll(async () => {
  const signalBin = path.join(
    rootDir,
    "target/release",
    process.platform === "win32" ? "signal.exe" : "signal",
  );
  signalProc = fs.existsSync(signalBin)
    ? spawn(signalBin, [], {
        cwd: rootDir,
        env: { ...process.env, SE_BIND: `127.0.0.1:${SIGNAL_PORT}`, SE_ALLOWED_ORIGINS: ORIGIN },
        stdio: "inherit",
      })
    : spawn("cargo", ["run", "--release", "-p", "signal"], {
        cwd: rootDir,
        env: { ...process.env, SE_BIND: `127.0.0.1:${SIGNAL_PORT}`, SE_ALLOWED_ORIGINS: ORIGIN },
        stdio: "inherit",
      });

  const viteBin = path.join(webDir, "node_modules/vite/bin/vite.js");
  webProc = spawn(
    process.execPath,
    [viteBin, "preview", "--port", String(WEB_PORT), "--strictPort", "--host", "127.0.0.1"],
    { cwd: webDir, stdio: "inherit" },
  );

  await Promise.all([
    waitForHttp(`http://127.0.0.1:${SIGNAL_PORT}/healthz`),
    waitForHttp(ORIGIN),
  ]);
});

test.afterAll(() => {
  signalProc?.kill();
  webProc?.kill();
});

test("builds Chrome & Firefox MV3 extension outputs and ingests #se-ext payload cleanly", async () => {
  for (const browserTarget of ["chrome", "firefox"] as const) {
    const targetDir = path.join(extDir, "dist", browserTarget);
    const manifestPath = path.join(targetDir, "manifest.json");
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      manifest_version: number;
      permissions: string[];
      icons: Record<string, string>;
    };
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual(["activeTab", "contextMenus", "storage"]);
    expect(fs.existsSync(path.join(targetDir, "popup.html"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "background.js"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, manifest.icons["128"]!))).toBe(true);
  }

  const fragmentJson = JSON.stringify({
    url: "https://example.com/benchmark-report",
    text: "ShareEngine LAN note",
  });
  const b64url = Buffer.from(fragmentJson, "utf8")
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

  const browser = await chromium.launch({ headless: true, channel: "chrome" });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  try {
    await page.goto(`${ORIGIN}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws#se-ext=${b64url}`);
    await expect(page.getByText("Shared snippet ready to send")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => new URL(page.url()).hash).toBe("");
  } finally {
    await ctx.close();
    await browser.close();
  }
});

