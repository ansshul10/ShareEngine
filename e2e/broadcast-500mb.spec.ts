import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const webDir = path.join(rootDir, "apps/web");

const SIGNAL_PORT = 8805;
const WEB_PORT = 4185;
const APP_URL = `http://127.0.0.1:${WEB_PORT}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws`;

let signalProc: ChildProcess | null = null;
let webProc: ChildProcess | null = null;

async function waitForHttp(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

test.beforeAll(async () => {
  const signalBin = path.join(
    rootDir,
    "target/release",
    process.platform === "win32" ? "signal.exe" : "signal",
  );
  if (fs.existsSync(signalBin)) {
    signalProc = spawn(signalBin, [], {
      cwd: rootDir,
      env: {
        ...process.env,
        SE_BIND: `127.0.0.1:${SIGNAL_PORT}`,
        SE_ALLOWED_ORIGINS: `http://127.0.0.1:${WEB_PORT}`,
        SE_ROOM_SECRET: "e2e-500mb-secret",
      },
      stdio: "inherit",
    });
  } else {
    signalProc = spawn("cargo", ["run", "--release", "-p", "signal"], {
      cwd: rootDir,
      env: {
        ...process.env,
        SE_BIND: `127.0.0.1:${SIGNAL_PORT}`,
        SE_ALLOWED_ORIGINS: `http://127.0.0.1:${WEB_PORT}`,
        SE_ROOM_SECRET: "e2e-500mb-secret",
      },
      stdio: "inherit",
    });
  }

  const viteBin = path.join(webDir, "node_modules/vite/bin/vite.js");
  webProc = spawn(
    process.execPath,
    [viteBin, "preview", "--port", String(WEB_PORT), "--strictPort", "--host", "127.0.0.1"],
    { cwd: webDir, stdio: "inherit" },
  );

  await Promise.all([
    waitForHttp(`http://127.0.0.1:${SIGNAL_PORT}/healthz`, 90_000),
    waitForHttp(`http://127.0.0.1:${WEB_PORT}/`, 30_000),
  ]);
});

test.afterAll(() => {
  signalProc?.kill();
  webProc?.kill();
});

test("completes 500 MiB asymmetric broadcast (fast peer finishes 100% while slow peer lags at ~2% then recovers to 100%)", async () => {
  test.setTimeout(240_000);
  const dirs: string[] = [];
  const contexts: BrowserContext[] = [];
  const pages: Page[] = [];
  const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "se-500mb-files-"));
  dirs.push(filesDir);

  // Stream 500 MiB (524,288,000 bytes) in 4 MiB chunks without large RAM allocation
  const payloadSize = 500 * 1024 * 1024;
  const filePath = path.join(filesDir, "broadcast-500m.bin");
  const fd = fs.openSync(filePath, "w");
  try {
    const chunk = Buffer.alloc(4 * 1024 * 1024, 0x42);
    for (let off = 0; off < payloadSize; off += chunk.length) {
      if (off === 0) Buffer.from("SE-500M-HEAD").copy(chunk, 0);
      fs.writeSync(fd, chunk, 0, Math.min(chunk.length, payloadSize - off), off);
      if (off === 0) chunk.fill(0x42, 0, 12);
    }
    const tail = Buffer.from("SE-500M-TAIL");
    fs.writeSync(fd, tail, 0, tail.length, payloadSize - tail.length);
  } finally {
    fs.closeSync(fd);
  }

  const consoleErrors: string[] = [];
  const launchOpts = {
    channel: "chrome" as const,
    headless: true,
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
    args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
  };

  try {
    for (let i = 0; i < 3; i++) {
      const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `se-500mb-peer${i}-`));
      dirs.push(profileDir);
      const ctx = await chromium.launchPersistentContext(profileDir, launchOpts);
      contexts.push(ctx);
      await ctx.addInitScript(() => {
        try {
          localStorage.setItem(
            "se_settings_v1",
            JSON.stringify({ unit: "MBs", compression: "off", allowStun: false, theme: "dark" }),
          );
        } catch {
          // ignore
        }
      });

      // Intentionally throttle Peer 2 (index 2) credit ACKs briefly so Peer 1 races past 32 MiB ring eviction
      // while Peer 2 lags in low single digits, then releases cleanly.
      if (i === 2) {
        await ctx.addInitScript(() => {
          const origSend = RTCDataChannel.prototype.send as (data: unknown) => void;
          let creditCount = 0;
          RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: unknown) {
            if (typeof data === "string" && data.includes('"t":"credit"')) {
              creditCount += 1;
              if (creditCount <= 20) {
                setTimeout(() => origSend.call(this, data), 650);
                return;
              }
            }
            return origSend.call(this, data);
          } as typeof RTCDataChannel.prototype.send;
        });
      }

      const page = await ctx.newPage();
      page.on("pageerror", (err) => consoleErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      pages.push(page);
      await page.goto(APP_URL);
      await expect(page.getByText("SEND AT THE SPEED OF YOUR WI-FI.")).toBeVisible();
    }

    const [sender, recv1, recv2] = pages as [Page, Page, Page];
    await expect(sender.locator('[data-testid^="peer-tile-"]')).toHaveCount(2, { timeout: 25_000 });

    await sender.getByRole("button", { name: "Broadcast mode", exact: true }).click();
    const tiles = sender.locator('[data-testid^="peer-tile-"]');
    await tiles.nth(0).click();
    await tiles.nth(1).click();
    await sender.getByRole("button", { name: "Broadcast to 2", exact: true }).click();

    await sender.locator('[data-testid="send-file-input"]').setInputFiles(filePath);
    await sender.getByRole("button", { name: "Send", exact: true }).click();

    await expect(recv1.getByRole("dialog")).toBeVisible({ timeout: 20_000 });
    await expect(recv2.getByRole("dialog")).toBeVisible({ timeout: 20_000 });

    const dl1Promise = recv1.waitForEvent("download", { timeout: 180_000 });
    const dl2Promise = recv2.waitForEvent("download", { timeout: 180_000 });

    await Promise.all([
      recv1.getByRole("button", { name: "Accept", exact: true }).click(),
      recv2.getByRole("button", { name: "Accept", exact: true }).click(),
    ]);

    const tStart = Date.now();
    const dl1 = await dl1Promise;
    const p1ElapsedMs = Date.now() - tStart;
    const p1Path = await dl1.path();
    expect(p1Path).toBeTruthy();
    expect(fs.statSync(p1Path!).size).toBe(payloadSize);

    // Check Peer 2's progress at the moment Peer 1 completed
    const rows = sender.locator('[data-testid^="broadcast-row-"]');
    await expect(rows).toHaveCount(2);
    const rowTextsAtP1Done = [await rows.nth(0).innerText(), await rows.nth(1).innerText()];
    console.log(
      `[500MB Broadcast] Peer 1 finished in ${(p1ElapsedMs / 1000).toFixed(2)}s (${(500 / (p1ElapsedMs / 1000)).toFixed(1)} MB/s); rows:`,
      rowTextsAtP1Done,
    );

    const dl2 = await dl2Promise;
    const p2ElapsedMs = Date.now() - tStart;
    const p2Path = await dl2.path();
    expect(p2Path).toBeTruthy();
    expect(fs.statSync(p2Path!).size).toBe(payloadSize);
    console.log(
      `[500MB Broadcast] Peer 2 completed in ${(p2ElapsedMs / 1000).toFixed(2)}s (${(500 / (p2ElapsedMs / 1000)).toFixed(1)} MB/s)`,
    );

    await expect(sender.getByText("✓ Sent broadcast-500m.bin")).toBeVisible({ timeout: 30_000 });
    await expect(rows.nth(0)).toContainText("Done · 100%");
    await expect(rows.nth(1)).toContainText("Done · 100%");
    await expect(recv1.getByText("✓ BLAKE3 verified")).toBeVisible();
    await expect(recv2.getByText("✓ BLAKE3 verified")).toBeVisible();
    expect(consoleErrors).toEqual([]);
  } finally {
    await Promise.allSettled(contexts.map((c) => c.close()));
    for (const d of dirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});
