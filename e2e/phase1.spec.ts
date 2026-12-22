import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const webDir = path.join(rootDir, "apps/web");
const screenshotsDir = path.join(__dirname, "screenshots");

const SIGNAL_PORT = 8797;
const WEB_PORT = 4175;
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
  fs.mkdirSync(screenshotsDir, { recursive: true });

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
        SE_ROOM_SECRET: "e2e-test-secret",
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
        SE_ROOM_SECRET: "e2e-test-secret",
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

async function openIsolatedPair(): Promise<{
  senderPage: Page;
  receiverPage: Page;
  filesDir: string;
  cleanup: () => Promise<void>;
}> {
  // Use disk-backed persistent Chrome temp profiles instead of incognito contexts so
  // OPFS storage quota reflects real browser storage rather than incognito's <1 GiB RAM limit.
  const senderDir = fs.mkdtempSync(path.join(os.tmpdir(), "se-e2e-sender-"));
  const receiverDir = fs.mkdtempSync(path.join(os.tmpdir(), "se-e2e-recv-"));
  const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "se-e2e-files-"));

  const launchOpts = {
    channel: "chrome" as const,
    headless: true,
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
    args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
  };

  const senderCtx: BrowserContext = await chromium.launchPersistentContext(senderDir, launchOpts);
  const receiverCtx: BrowserContext = await chromium.launchPersistentContext(receiverDir, launchOpts);

  // Force OPFS 4 MiB aligned disk write fallback in headless Chrome so no OS picker dialog blocks automation
  await receiverCtx.addInitScript(() => {
    Object.defineProperty(window, "showSaveFilePicker", {
      value: undefined,
      configurable: true,
    });
  });

  const senderPage = senderCtx.pages()[0] ?? (await senderCtx.newPage());
  const receiverPage = receiverCtx.pages()[0] ?? (await receiverCtx.newPage());
  senderPage.on("pageerror", (e) => console.error(`[sender:pageerror] ${e.message}`));
  receiverPage.on("pageerror", (e) => console.error(`[recv:pageerror] ${e.message}`));

  await senderPage.goto(APP_URL);
  await receiverPage.goto(APP_URL);

  // Wait until both peers discover each other
  await expect(senderPage.locator('[data-testid^="peer-tile-"]').first()).toBeVisible();
  await expect(receiverPage.locator('[data-testid^="peer-tile-"]').first()).toBeVisible();

  const cleanup = async () => {
    await senderCtx.close();
    await receiverCtx.close();
    for (const dir of [senderDir, receiverDir, filesDir]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // ignore transient Windows file lock on Chromium crashpad temp files
      }
    }
  };

  return { senderPage, receiverPage, filesDir, cleanup };
}

async function attachTempFile(
  page: Page,
  filesDir: string,
  name: string,
  totalBytes: number,
): Promise<void> {
  const filePath = path.join(filesDir, name);
  const fd = fs.openSync(filePath, "w");
  if (totalBytes > 0) {
    // Write recognizable header & tail bytes and extend sparsely to exact target length
    const markerHead = Buffer.from("SHAREENGINE-E2E-HEAD");
    fs.writeSync(fd, markerHead, 0, Math.min(markerHead.length, totalBytes), 0);
    fs.ftruncateSync(fd, totalBytes);
  }
  fs.closeSync(fd);

  await page.locator('[data-testid="send-file-input"]').setInputFiles(filePath);
}

test("transfers a 1 GB file end-to-end with Verified on your network badge", async () => {
  const { senderPage, receiverPage, filesDir, cleanup } = await openIsolatedPair();
  try {
    const oneGiB = 1024 * 1024 * 1024;

    await senderPage.locator('[data-testid^="peer-tile-"]').first().click();
    await attachTempFile(senderPage, filesDir, "payload-1gb.bin", oneGiB);
    await senderPage.getByRole("button", { name: "Send", exact: true }).click();

    await expect(receiverPage.getByRole("dialog")).toBeVisible();
    await expect(receiverPage.getByText("payload-1gb.bin")).toBeVisible();

    const downloadPromise = receiverPage.waitForEvent("download");
    await receiverPage.getByRole("button", { name: "Accept", exact: true }).click();

    await expect(senderPage.getByText("✓ Verified on your network")).toBeVisible({ timeout: 20_000 });
    await expect(receiverPage.getByText("✓ Verified on your network")).toBeVisible({ timeout: 20_000 });

    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe("payload-1gb.bin");
    const savedPath = await download.path();
    if (savedPath) {
      expect(fs.statSync(savedPath).size).toBe(oneGiB);
    }

    await expect(senderPage.getByText("✓ Sent payload-1gb.bin")).toBeVisible({ timeout: 120_000 });
    await expect(receiverPage.getByText("✓ Saved payload-1gb.bin")).toBeVisible({ timeout: 120_000 });
    await expect(senderPage.getByText(/Time:\s*\d/)).toBeVisible();
    await expect(receiverPage.getByText(/Time:\s*\d/)).toBeVisible();

    await receiverPage.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "History" }).click();
    await receiverPage.getByRole("button", { name: /payload-1gb\.bin/ }).click();
    const recvDetail = receiverPage.getByRole("dialog", { name: /payload-1gb\.bin/ });
    await expect(recvDetail).toBeVisible();
    await expect(recvDetail.locator(".dt-detail-cell", { hasText: "Total Time" }).locator(".dt-detail-val")).toHaveText(/\d/);
    await recvDetail.getByRole("button", { name: "Close", exact: true }).click();
  } finally {
    await cleanup();
  }
});

test("supports declining an incoming offer", async () => {
  const { senderPage, receiverPage, filesDir, cleanup } = await openIsolatedPair();
  try {
    await senderPage.locator('[data-testid^="peer-tile-"]').first().click();
    await attachTempFile(senderPage, filesDir, "decline-me.bin", 1024 * 1024);
    await senderPage.getByRole("button", { name: "Send", exact: true }).click();

    await expect(receiverPage.getByRole("dialog")).toBeVisible();
    await receiverPage.getByRole("button", { name: "Decline", exact: true }).click();

    await expect(receiverPage.getByRole("dialog")).toBeHidden();
    await expect(
      senderPage.getByRole("paragraph").filter({ hasText: "Recipient declined the transfer." }),
    ).toBeVisible();
  } finally {
    await cleanup();
  }
});

test("supports canceling an active transfer mid-flight", async () => {
  const { senderPage, receiverPage, filesDir, cleanup } = await openIsolatedPair();
  try {
    const size256M = 256 * 1024 * 1024;
    await senderPage.locator('[data-testid^="peer-tile-"]').first().click();
    await attachTempFile(senderPage, filesDir, "cancel-midflight.bin", size256M);
    await senderPage.getByRole("button", { name: "Send", exact: true }).click();

    await expect(receiverPage.getByRole("dialog")).toBeVisible();
    await receiverPage.getByRole("button", { name: "Accept", exact: true }).click();

    await expect(senderPage.getByText("✓ Verified on your network")).toBeVisible({ timeout: 20_000 });
    await expect(senderPage.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    await senderPage.getByRole("button", { name: "Cancel", exact: true }).click();

    await expect(senderPage.getByRole("heading", { name: "Transfer canceled" })).toBeVisible();
    await expect(receiverPage.getByRole("heading", { name: "Transfer canceled" })).toBeVisible();
  } finally {
    await cleanup();
  }
});

test("captures Desktop (1440x900) and Mobile (390x844) screenshots in dark and light themes", async ({ browser }) => {
  // Desktop dark & light
  const dtCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const dtPage = await dtCtx.newPage();
  await dtPage.goto(APP_URL);
  await expect(dtPage.getByText("SEND AT THE SPEED OF YOUR WI-FI.")).toBeVisible();
  await dtPage.waitForTimeout(400);
  await dtPage.screenshot({ path: path.join(screenshotsDir, "desktop-dark-1440x900.png"), fullPage: true });

  await dtPage.getByRole("button", { name: "Light theme" }).click();
  await expect(dtPage.locator("html")).toHaveAttribute("data-theme", "light");
  await dtPage.waitForTimeout(250);
  await dtPage.screenshot({ path: path.join(screenshotsDir, "desktop-light-1440x900.png"), fullPage: true });
  await dtCtx.close();

  // Mobile dark & light
  const mbCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mbPage = await mbCtx.newPage();
  await mbPage.goto(APP_URL);
  await expect(mbPage.getByText("SEND AT THE SPEED OF YOUR WI-FI.")).toBeVisible();
  await expect(mbPage.getByRole("navigation", { name: "Mobile navigation" })).toBeVisible();
  await mbPage.waitForTimeout(400);
  await mbPage.screenshot({ path: path.join(screenshotsDir, "mobile-dark-390x844.png"), fullPage: true });

  await mbPage.getByRole("button", { name: "Light theme" }).click();
  await expect(mbPage.locator("html")).toHaveAttribute("data-theme", "light");
  await mbPage.waitForTimeout(250);
  await mbPage.screenshot({ path: path.join(screenshotsDir, "mobile-light-390x844.png"), fullPage: true });
  await mbCtx.close();
});
