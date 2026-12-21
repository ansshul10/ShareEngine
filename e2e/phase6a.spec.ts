import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const webDir = path.join(rootDir, "apps/web");

const SIGNAL_PORT = 8803;
const WEB_PORT = 4182;
const TURBO_LOOPBACK_PORT = 47845;
const ORIGIN = `http://127.0.0.1:${WEB_PORT}`;

interface AgentReadyInfo {
  deviceId: string;
  certFp: string;
  loopbackPort: number;
  transportPort: number;
  lanHttps?: { baseUrl: string; tlsTrusted: boolean } | null;
}

let signalProc: ChildProcess | null = null;
let webProc: ChildProcess | null = null;
let turboProc: ChildProcess | null = null;
let turboReady: AgentReadyInfo | null = null;
let tempRoot = "";
let turboDataDir = "";

async function waitForHttp(url: string, timeoutMs = 45_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status === 403 || res.status === 404) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function spawnTurboLanAgent(dataDir: string): Promise<{ proc: ChildProcess; ready: AgentReadyInfo }> {
  const binPath = path.join(
    rootDir,
    "target/release",
    process.platform === "win32" ? "shareengine-turbo.exe" : "shareengine-turbo",
  );
  const args = [
    "--headless",
    "--no-mdns",
    "--data-dir",
    dataDir,
    "--name",
    "DesktopTurboHost",
    "--port",
    "0",
    "--loopback-port",
    String(TURBO_LOOPBACK_PORT),
    "--lan-http",
    "--lan-port",
    "0",
    "--lan-host",
    "127.0.0.1",
    "--allow-origin",
    ORIGIN,
    "--auto-approve-origin",
    ORIGIN,
  ];
  const proc: ChildProcess = fs.existsSync(binPath)
    ? spawn(binPath, args, { cwd: rootDir, stdio: ["ignore", "pipe", "pipe"] })
    : spawn("cargo", ["run", "--release", "-p", "turbo", "--", ...args], {
      cwd: rootDir,
      stdio: ["ignore", "pipe", "pipe"],
    });

  const ready = await new Promise<AgentReadyInfo>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error("Timed out waiting for Turbo LAN agent ready banner"));
      }
    }, 90_000);
    let buf = "";
    proc.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (const line of buf.split(/\r?\n/)) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const parsed = JSON.parse(line.trim()) as { event?: string } & AgentReadyInfo;
          if (parsed.event === "ready" && !settled) {
            settled = true;
            clearTimeout(timer);
            resolve(parsed);
          }
        } catch {
          // ignore partial JSON line
        }
      }
    });
    proc.once("exit", (code: number | null) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Turbo LAN agent exited early with code ${String(code)}`));
      }
    });
  });

  return { proc, ready };
}

function write256MibDeterministicFile(filePath: string, saltByte: number): string {
  const totalBytes = 256 * 1024 * 1024;
  const blockBytes = 4 * 1024 * 1024;
  const blocks = totalBytes / blockBytes;
  const blockBuf = Buffer.allocUnsafe(blockBytes);
  for (let i = 0; i < blockBytes; i += 4) {
    blockBuf.writeUInt32LE((i ^ saltByte) >>> 0, i);
  }
  const hasher = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "w");
  try {
    for (let b = 0; b < blocks; b++) {
      blockBuf.writeUInt32LE((b ^ saltByte) >>> 0, 0);
      fs.writeSync(fd, blockBuf, 0, blockBytes, null);
      hasher.update(blockBuf);
    }
  } finally {
    fs.closeSync(fd);
  }
  return hasher.digest("hex");
}

function writeSmallFile(filePath: string, totalBytes: number): string {
  const buf = crypto.randomBytes(totalBytes);
  fs.writeFileSync(filePath, buf);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256File(filePath: string): string {
  const hasher = crypto.createHash("sha256");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(filePath, "r");
  try {
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hasher.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hasher.digest("hex");
}

async function openContextWithUrl(
  dir: string,
  url: string,
  viewport: { width: number; height: number },
  hideFsaPickers = true,
): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await chromium.launchPersistentContext(dir, {
    channel: "chrome",
    headless: true,
    viewport,
    acceptDownloads: true,
    args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
  });
  if (hideFsaPickers) {
    await ctx.addInitScript(() => {
      Object.defineProperty(window, "showSaveFilePicker", { value: undefined, configurable: true });
      Object.defineProperty(window, "showDirectoryPicker", { value: undefined, configurable: true });
    });
  }
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on("pageerror", (e) => console.error(`[pageerror] ${e.stack || e.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" || msg.type() === "warning") {
      console.error(`[browser:${msg.type()}] ${msg.text()}`);
    }
  });
  await page.goto(url);
  return { ctx, page };
}

async function connectTurboOnPage(page: Page): Promise<void> {
  await page.getByTestId("nav-turbo-btn").click();
  await page.getByTestId("turbo-connect-confirm-btn").click();
  await expect(page.getByTestId("turbo-connected-box")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Done", exact: true }).click();
}

test.beforeAll(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "se-e2e-phase6a-"));
  turboDataDir = path.join(tempRoot, "turbo-host");

  const signalBin = path.join(
    rootDir,
    "target/release",
    process.platform === "win32" ? "signal.exe" : "signal",
  );
  signalProc = fs.existsSync(signalBin)
    ? spawn(signalBin, [], {
      cwd: rootDir,
      env: {
        ...process.env,
        SE_BIND: `127.0.0.1:${SIGNAL_PORT}`,
        SE_ALLOWED_ORIGINS: ORIGIN,
        SE_ROOM_SECRET: "e2e-phase6a-secret",
      },
      stdio: "inherit",
    })
    : spawn("cargo", ["run", "--release", "-p", "signal"], {
      cwd: rootDir,
      env: {
        ...process.env,
        SE_BIND: `127.0.0.1:${SIGNAL_PORT}`,
        SE_ALLOWED_ORIGINS: ORIGIN,
        SE_ROOM_SECRET: "e2e-phase6a-secret",
      },
      stdio: "inherit",
    });

  const viteBin = path.join(webDir, "node_modules/vite/bin/vite.js");
  webProc = spawn(
    process.execPath,
    [viteBin, "preview", "--port", String(WEB_PORT), "--strictPort", "--host", "127.0.0.1"],
    { cwd: webDir, stdio: "inherit" },
  );

  const [turboRes] = await Promise.all([
    spawnTurboLanAgent(turboDataDir),
    waitForHttp(`http://127.0.0.1:${SIGNAL_PORT}/healthz`, 90_000),
    waitForHttp(`${ORIGIN}/`, 30_000),
  ]);
  turboProc = turboRes.proc;
  turboReady = turboRes.ready;
});

test.afterAll(() => {
  turboProc?.kill();
  signalProc?.kill();
  webProc?.kill();
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // ignore transient Windows file locks
  }
});

test("transfers 256 MiB Browser -> Desktop Turbo over LAN HTTP with BLAKE3 & CORP headers", async () => {
  expect(turboReady?.lanHttps?.baseUrl).toBeTruthy();
  const lanBaseUrl = turboReady!.lanHttps!.baseUrl;

  const dirHost = path.join(tempRoot, "ctx-host-1");
  const dirBrowser = path.join(tempRoot, "ctx-browser-1");
  const payloadPath = path.join(tempRoot, "browser-to-turbo-256m.bin");
  const expectedSha = write256MibDeterministicFile(payloadPath, 0x11);

  const { ctx: ctxHost, page: pageHost } = await openContextWithUrl(
    dirHost,
    `${ORIGIN}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws&turboPort=${TURBO_LOOPBACK_PORT}`,
    { width: 1440, height: 900 },
  );
  const { ctx: ctxBrowser, page: pageBrowser } = await openContextWithUrl(
    dirBrowser,
    `${ORIGIN}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws`,
    { width: 1440, height: 900 },
  );

  const lanResponses: Array<{ url: string; status: number; corp: string | undefined; pna: string | undefined }> = [];
  pageBrowser.on("response", (resp) => {
    if (resp.url().startsWith(`${lanBaseUrl}/lan/v1/`)) {
      const h = resp.headers();
      lanResponses.push({
        url: resp.url(),
        status: resp.status(),
        corp: h["cross-origin-resource-policy"],
        pna: h["access-control-allow-private-network"],
      });
    }
  });

  try {
    await connectTurboOnPage(pageHost);
    await expect(pageBrowser.locator('[data-testid^="peer-tile-"]')).toHaveCount(1, { timeout: 20_000 });
    await expect(pageBrowser.locator('[data-testid^="peer-tile-"]').getByText("Turbo LAN")).toBeVisible({
      timeout: 15_000,
    });

    await pageBrowser.locator('[data-testid^="peer-tile-"]').first().click();
    await expect(pageBrowser.getByRole("dialog")).toBeVisible();
    await expect(pageBrowser.getByText(/One-Sided Turbo \(Direct LAN HTTP\/HTTPS\)/)).toBeVisible();
    await pageBrowser.locator('[data-testid="send-file-input"]').setInputFiles(payloadPath);
    await pageBrowser.getByRole("button", { name: "Send", exact: true }).click();

    const recvDialog = pageHost.getByRole("dialog");
    await expect(recvDialog).toBeVisible({ timeout: 20_000 });
    await expect(recvDialog.getByText("Mode: One-Sided Turbo")).toBeVisible();
    await recvDialog.getByRole("button", { name: "Accept", exact: true }).click();

    await expect(pageBrowser.getByText("✓ Sent browser-to-turbo-256m.bin")).toBeVisible({ timeout: 120_000 });
    await expect(pageBrowser.getByText(/Mode: One-Sided Turbo/)).toBeVisible();
    await expect(pageBrowser.getByText("✓ BLAKE3 verified")).toBeVisible();

    await expect(pageHost.getByText("✓ Saved browser-to-turbo-256m.bin")).toBeVisible({ timeout: 120_000 });
    await expect(pageHost.getByText(/Mode: One-Sided Turbo/)).toBeVisible();
    await expect(pageHost.getByText("✓ BLAKE3 verified")).toBeVisible();
    await expect(pageHost.getByRole("button", { name: "Open folder", exact: true })).toBeVisible();

    expect(lanResponses.some((r) => r.url.includes("/lan/v1/upload/") && r.status === 200)).toBe(true);
    for (const r of lanResponses) {
      expect(r.corp).toBe("cross-origin");
      expect(r.pna).toBe("true");
    }

    const savedId = JSON.parse(fs.readFileSync(path.join(turboDataDir, "identity.json"), "utf8")) as {
      downloadDir: string;
    };
    const receivedDiskFile = path.join(savedId.downloadDir, "browser-to-turbo-256m.bin");
    expect(fs.existsSync(receivedDiskFile)).toBe(true);
    expect(sha256File(receivedDiskFile)).toBe(expectedSha);

    const screenshotsDir = path.join(__dirname, "screenshots");
    fs.mkdirSync(screenshotsDir, { recursive: true });
    await pageHost.screenshot({
      path: path.join(screenshotsDir, "desktop-dark-one-sided-1440x900.png"),
      fullPage: true,
    });
  } finally {
    await ctxHost.close();
    await ctxBrowser.close();
  }
});

test("transfers 256 MiB Desktop Turbo -> Mobile Browser and enforces 401/403 token/origin guards", async () => {
  expect(turboReady?.lanHttps?.baseUrl).toBeTruthy();
  const lanBaseUrl = turboReady!.lanHttps!.baseUrl;

  const dirHost = path.join(tempRoot, "ctx-host-2");
  const dirMobile = path.join(tempRoot, "ctx-mobile-2");
  const servePath = path.join(tempRoot, "turbo-to-browser-256m.bin");
  const expectedSha = write256MibDeterministicFile(servePath, 0x22);

  const { ctx: ctxHost, page: pageHost } = await openContextWithUrl(
    dirHost,
    `${ORIGIN}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws&turboPort=${TURBO_LOOPBACK_PORT}`,
    { width: 1440, height: 900 },
  );
  const { ctx: ctxMobile, page: pageMobile } = await openContextWithUrl(
    dirMobile,
    `${ORIGIN}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws`,
    { width: 390, height: 844 },
  );

  let liveTransferId = 0;
  await pageHost.route(`http://127.0.0.1:${TURBO_LOOPBACK_PORT}/v1/lan/sessions`, async (route) => {
    const raw = route.request().postData();
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const rewritten = JSON.stringify({
      ...parsed,
      pickMode: "paths",
      paths: [servePath],
    });
    const resp = await route.fetch({ postData: rewritten });
    const bodyBuf = await resp.body();
    try {
      const json = JSON.parse(bodyBuf.toString("utf8")) as { transferId?: number };
      if (typeof json.transferId === "number") liveTransferId = json.transferId;
    } catch {
      // ignore parse
    }
    await route.fulfill({ response: resp, body: bodyBuf });
  });

  try {
    await connectTurboOnPage(pageHost);
    await expect(pageHost.locator('[data-testid^="peer-tile-"]')).toHaveCount(1, { timeout: 20_000 });
    await expect(pageMobile.locator('[data-testid^="peer-tile-"]')).toHaveCount(1, { timeout: 20_000 });
    await expect(pageMobile.locator('[data-testid^="peer-tile-"]').getByText("Turbo LAN")).toBeVisible({
      timeout: 15_000,
    });
    await pageMobile.locator('[data-testid^="peer-tile-"]').first().click();
    await expect(pageMobile.getByText(/One-Sided Turbo \(Direct LAN HTTP\/HTTPS\)/)).toBeVisible();
    await pageMobile.getByRole("button", { name: "Close send sheet" }).click();

    await pageHost.locator('[data-testid^="peer-tile-"]').first().click();
    await expect(pageHost.getByTestId("one-sided-native-files-btn")).toBeVisible();
    await pageHost.getByTestId("one-sided-native-files-btn").click();

    const recvSheet = pageMobile.getByRole("dialog");
    await expect(recvSheet).toBeVisible({ timeout: 20_000 });
    await expect(recvSheet.getByText("Mode: One-Sided Turbo")).toBeVisible();
    expect(liveTransferId).toBeGreaterThan(0);

    // Verify 401/403 enforcement directly against the active session
    const noAuthRes = await fetch(`${lanBaseUrl}/lan/v1/status/${liveTransferId}`, {
      headers: { Origin: ORIGIN },
    });
    expect(noAuthRes.status).toBe(401);

    const badTokenRes = await fetch(`${lanBaseUrl}/lan/v1/status/${liveTransferId}`, {
      headers: { Origin: ORIGIN, Authorization: "Bearer 0000000000000000" },
    });
    expect(badTokenRes.status).toBe(403);

    const badOriginRes = await fetch(`${lanBaseUrl}/lan/v1/status/${liveTransferId}`, {
      headers: { Origin: "https://evil.example", Authorization: "Bearer 0000000000000000" },
    });
    expect(badOriginRes.status).toBe(403);

    const downloadPromise = pageMobile.waitForEvent("download", { timeout: 120_000 });
    await recvSheet.getByRole("button", { name: "Accept", exact: true }).click();

    await expect(pageHost.getByText("✓ Sent turbo-to-browser-256m.bin")).toBeVisible({ timeout: 120_000 });
    await expect(pageMobile.getByText("✓ Saved turbo-to-browser-256m.bin")).toBeVisible({ timeout: 120_000 });
    await expect(pageMobile.getByText("One-Sided Turbo", { exact: true })).toBeVisible();
    await expect(pageMobile.getByText("✓ BLAKE3")).toBeVisible();

    const dl = await downloadPromise;
    expect(dl.suggestedFilename()).toBe("turbo-to-browser-256m.bin");
    const dlPath = await dl.path();
    expect(dlPath).toBeTruthy();
    expect(sha256File(dlPath!)).toBe(expectedSha);

    const screenshotsDir = path.join(__dirname, "screenshots");
    fs.mkdirSync(screenshotsDir, { recursive: true });
    await pageMobile.screenshot({
      path: path.join(screenshotsDir, "mobile-dark-one-sided-390x844.png"),
      fullPage: true,
    });
  } finally {
    await ctxHost.close();
    await ctxMobile.close();
  }
});

test("falls back transparently to WebRTC when One-Sided LAN endpoint is unreachable", async () => {
  const dirHost = path.join(tempRoot, "ctx-host-3");
  const dirFallback = path.join(tempRoot, "ctx-browser-3");
  const fallbackFile = path.join(tempRoot, "fallback-webrtc-2m.bin");
  const expectedSha = writeSmallFile(fallbackFile, 2 * 1024 * 1024);

  const { ctx: ctxHost, page: pageHost } = await openContextWithUrl(
    dirHost,
    `${ORIGIN}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws&turboPort=${TURBO_LOOPBACK_PORT}`,
    { width: 1440, height: 900 },
  );
  const { ctx: ctxFallback, page: pageFallback } = await openContextWithUrl(
    dirFallback,
    `${ORIGIN}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws`,
    { width: 1440, height: 900 },
  );

  // Block only browser -> Turbo LAN endpoint to simulate firewall/HTTPS unavailability
  await pageFallback.route("http://127.0.0.1:*/lan/v1/**", (route) => route.abort("connectionrefused"));

  try {
    await connectTurboOnPage(pageHost);
    await expect(pageFallback.locator('[data-testid^="peer-tile-"]')).toHaveCount(1, { timeout: 20_000 });

    await pageFallback.locator('[data-testid^="peer-tile-"]').first().click();
    await pageFallback.locator('[data-testid="send-file-input"]').setInputFiles(fallbackFile);
    await pageFallback.getByRole("button", { name: "Send", exact: true }).click();

    const recvDialog = pageHost.getByRole("dialog");
    await expect(recvDialog).toBeVisible({ timeout: 20_000 });
    await expect(recvDialog.getByText("Mode: One-Sided Turbo")).toBeVisible();

    const dlPromise = pageHost.waitForEvent("download", { timeout: 60_000 });
    await recvDialog.getByRole("button", { name: "Accept", exact: true }).click();

    await expect(pageFallback.getByText("✓ Sent fallback-webrtc-2m.bin")).toBeVisible({ timeout: 60_000 });
    await expect(pageFallback.getByText("✓ Verified on your network")).toBeVisible();
    await expect(pageHost.getByText("✓ Saved fallback-webrtc-2m.bin")).toBeVisible({ timeout: 60_000 });
    await expect(pageHost.getByText("✓ Verified on your network")).toBeVisible();
    await expect(pageHost.getByText("✓ BLAKE3 verified")).toBeVisible();

    const dl = await dlPromise;
    const dlPath = await dl.path();
    expect(dlPath).toBeTruthy();
    expect(sha256File(dlPath!)).toBe(expectedSha);
  } finally {
    await ctxHost.close();
    await ctxFallback.close();
  }
});
