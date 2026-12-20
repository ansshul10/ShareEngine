import { chromium, expect, test } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const webDir = path.join(rootDir, "apps/web");

const SIGNAL_PORT = 8802;
const WEB_PORT = 4181;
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
    [viteBin, "preview", "--host", "127.0.0.1", "--port", String(WEB_PORT), "--strictPort"],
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

test("renders How We Get the Speed explainer and polished Speed Lab across Desktop & Mobile themes", async () => {
  const screenshotsDir = path.join(__dirname, "screenshots");
  fs.mkdirSync(screenshotsDir, { recursive: true });

  const browser = await chromium.launch({ headless: true, channel: "chrome" });
  const dtCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const mbCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });

  try {
    // 1) Desktop (1440x900) Dark + Light
    const dtPage = await dtCtx.newPage();
    await dtPage.goto(`${ORIGIN}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws`);
    await dtPage.getByRole("button", { name: "How it works" }).click();
    await expect(dtPage.getByRole("heading", { name: "How We Get the Speed" })).toBeVisible();
    await expect(dtPage.getByText("32.0 MB/s").first()).toBeVisible();
    await expect(dtPage.getByText("673.9 MB/s").first()).toBeVisible();
    await expect(dtPage.getByText("3575.9 MB/s").first()).toBeVisible();
    await expect(dtPage.getByText(/5,000/).first()).toBeVisible();

    await dtPage.screenshot({
      path: path.join(screenshotsDir, "desktop-dark-speed-1440x900.png"),
      fullPage: true,
    });

    // Navigate cleanly to Speed Lab in Dark theme first
    await dtPage.getByRole("button", { name: "Open Speed Lab", exact: true }).click();
    await expect(dtPage.getByRole("heading", { name: "Speed Lab" })).toBeVisible();
    await expect(dtPage.getByText("Interpreting Link Efficiency %")).toBeVisible();
    await expect(dtPage.locator(".dt-root")).toBeVisible();
    await dtPage.screenshot({
      path: path.join(screenshotsDir, "desktop-dark-lab-1440x900.png"),
      fullPage: true,
    });

    // Return to explainer and capture Light theme
    await dtPage.getByRole("button", { name: "How we get the speed", exact: true }).click();
    await expect(dtPage.getByRole("heading", { name: "How We Get the Speed" })).toBeVisible();
    await dtPage.getByRole("button", { name: "Light theme" }).click();
    await expect(dtPage.locator("html")).toHaveAttribute("data-theme", "light");
    await dtPage.screenshot({
      path: path.join(screenshotsDir, "desktop-light-speed-1440x900.png"),
      fullPage: true,
    });

    // 2) Mobile (390x844) Dark + Light
    const mbPage = await mbCtx.newPage();
    await mbPage.goto(`${ORIGIN}/how-it-works?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws`);
    await expect(mbPage.getByRole("heading", { name: "How We Get the Speed" })).toBeVisible();
    await expect(mbPage.getByText("32.0 MB/s").first()).toBeVisible();
    await mbPage.screenshot({
      path: path.join(screenshotsDir, "mobile-dark-speed-390x844.png"),
      fullPage: true,
    });

    await mbPage.getByRole("button", { name: "Light theme" }).click();
    await expect(mbPage.locator("html")).toHaveAttribute("data-theme", "light");
    await mbPage.screenshot({
      path: path.join(screenshotsDir, "mobile-light-speed-390x844.png"),
      fullPage: true,
    });

    await mbPage.getByRole("button", { name: "Open Speed Lab", exact: true }).click();
    await expect(mbPage.getByRole("heading", { name: "Speed Lab" })).toBeVisible();
    await expect(mbPage.locator(".mb-root")).toBeVisible();
    await mbPage.screenshot({
      path: path.join(screenshotsDir, "mobile-light-lab-390x844.png"),
      fullPage: true,
    });
  } finally {
    await dtCtx.close();
    await mbCtx.close();
    await browser.close();
  }
});

