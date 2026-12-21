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

const SIGNAL_PORT = 8801;
const WEB_PORT = 4180;
const AGENT_A_LOOPBACK = 47841;
const AGENT_B_LOOPBACK = 47842;
const ORIGIN = `http://127.0.0.1:${WEB_PORT}`;

let signalProc: ChildProcess | null = null;
let webProc: ChildProcess | null = null;
let agentAProc: ChildProcess | null = null;
let agentBProc: ChildProcess | null = null;
let tempRoot = "";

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

interface AgentReadyInfo {
  deviceId: string;
  certFp: string;
  loopbackPort: number;
  transportPort: number;
}

async function spawnTurboAgent(
  dataDir: string,
  name: string,
  loopbackPort: number,
): Promise<{ proc: ChildProcess; ready: AgentReadyInfo }> {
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
    name,
    "--port",
    "0",
    "--loopback-port",
    String(loopbackPort),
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
        reject(new Error(`Timed out waiting for Turbo agent ${name} ready banner`));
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
        reject(new Error(`Turbo agent ${name} exited early with code ${String(code)}`));
      }
    });
  });

  return { proc, ready };
}

test.beforeAll(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "se-e2e-phase4-"));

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
          SE_ROOM_SECRET: "e2e-phase4-secret",
        },
        stdio: "inherit",
      })
    : spawn("cargo", ["run", "--release", "-p", "signal"], {
        cwd: rootDir,
        env: {
          ...process.env,
          SE_BIND: `127.0.0.1:${SIGNAL_PORT}`,
          SE_ALLOWED_ORIGINS: ORIGIN,
          SE_ROOM_SECRET: "e2e-phase4-secret",
        },
        stdio: "inherit",
      });

  const viteBin = path.join(webDir, "node_modules/vite/bin/vite.js");
  webProc = spawn(
    process.execPath,
    [viteBin, "preview", "--port", String(WEB_PORT), "--strictPort", "--host", "127.0.0.1"],
    { cwd: webDir, stdio: "inherit" },
  );

  const [aRes, bRes] = await Promise.all([
    spawnTurboAgent(path.join(tempRoot, "agent-a"), "TurboSenderA", AGENT_A_LOOPBACK),
    spawnTurboAgent(path.join(tempRoot, "agent-b"), "TurboReceiverB", AGENT_B_LOOPBACK),
    waitForHttp(`http://127.0.0.1:${SIGNAL_PORT}/healthz`, 90_000),
    waitForHttp(`${ORIGIN}/`, 30_000),
  ]);
  agentAProc = aRes.proc;
  agentBProc = bRes.proc;
});

test.afterAll(() => {
  agentAProc?.kill();
  agentBProc?.kill();
  signalProc?.kill();
  webProc?.kill();
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // ignore cleanup lock
  }
});

test("enforces explicit LNA consent (no load probe), CORP headers, and completes Desktop Turbo transfer with BLAKE3 + Open folder", async () => {
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
  });
  const ctxA: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const ctxB: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const pageA: Page = await ctxA.newPage();
  const pageB: Page = await ctxB.newPage();

  const preClickLoopbackReqs: string[] = [];
  const helloHeaders: Array<{ url: string; corp: string | undefined; acao: string | undefined; pna: string | undefined }> = [];
  let connectedClickStarted = false;

  pageA.on("request", (req) => {
    const u = req.url();
    if (!connectedClickStarted && (u.includes(`:${AGENT_A_LOOPBACK}`) || u.includes(`:${AGENT_B_LOOPBACK}`))) {
      preClickLoopbackReqs.push(u);
    }
  });
  pageA.on("response", (resp) => {
    const u = resp.url();
    if (u.includes(`:${AGENT_A_LOOPBACK}/v1/`)) {
      const h = resp.headers();
      helloHeaders.push({
        url: u,
        corp: h["cross-origin-resource-policy"],
        acao: h["access-control-allow-origin"],
        pna: h["access-control-allow-private-network"],
      });
    }
  });

  try {
    await pageA.goto(`${ORIGIN}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws&turboPort=${AGENT_A_LOOPBACK}`);
    await pageB.goto(`${ORIGIN}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws&turboPort=${AGENT_B_LOOPBACK}`);
    await expect(pageA.locator(".dt-device-tile")).toHaveCount(1);
    await expect(pageB.locator(".dt-device-tile")).toHaveCount(1);

    // Wait briefly after initial load to prove zero automatic 127.0.0.1 probing occurred
    await pageA.waitForTimeout(800);
    expect(preClickLoopbackReqs).toEqual([]);

    // Explicit Local Network Access connect flow on Browser A & Browser B
    connectedClickStarted = true;
    await pageA.getByTestId("nav-turbo-btn").click();
    await expect(pageA.getByText(/ShareEngine needs to talk to the native Turbo helper app/)).toBeVisible();
    const screenshotsDir = path.join(__dirname, "screenshots");
    fs.mkdirSync(screenshotsDir, { recursive: true });
    await pageA.screenshot({
      path: path.join(screenshotsDir, "desktop-dark-turbo-modal-1440x900.png"),
      fullPage: false,
    });
    await pageA.getByTestId("turbo-connect-confirm-btn").click();
    await expect(pageA.getByTestId("turbo-connected-box")).toBeVisible();
    await pageA.getByRole("button", { name: "Done", exact: true }).click();

    await pageB.getByTestId("nav-turbo-btn").click();
    await pageB.getByTestId("turbo-connect-confirm-btn").click();
    await expect(pageB.getByTestId("turbo-connected-box")).toBeVisible();
    await pageB.getByRole("button", { name: "Done", exact: true }).click();

    // Assert CORP: cross-origin + exact Origin ACAO + Private Network Access headers
    expect(helloHeaders.length).toBeGreaterThan(0);
    for (const h of helloHeaders) {
      expect(h.corp).toBe("cross-origin");
      expect(h.acao).toBe(ORIGIN);
      expect(h.pna).toBe("true");
    }

    // Receiver device tile displays Turbo badge on Sender page
    await expect(pageA.locator(".dt-device-tile").getByText("Turbo")).toBeVisible({ timeout: 15_000 });

    // Create 16 MiB deterministic payload and send via Turbo ingest path
    const testFilePath = path.join(tempRoot, "turbo-16m.bin");
    const payload = crypto.randomBytes(16 * 1024 * 1024);
    const expectedSha = crypto.createHash("sha256").update(payload).digest("hex");
    fs.writeFileSync(testFilePath, payload);

    await pageA.locator(".dt-device-tile").first().click();
    await expect(pageA.getByRole("dialog")).toBeVisible();
    await expect(pageA.getByRole("button", { name: "Turbo Native" })).toHaveAttribute("aria-pressed", "true");
    await pageA.locator('[data-testid="send-file-input"]').setInputFiles(testFilePath);
    await pageA.getByRole("button", { name: "Send via Turbo", exact: true }).click();

    // Receiver displays interactive Turbo ReceiveModal with Mode: Turbo + Accept
    const recvDialog = pageB.getByRole("dialog");
    await expect(recvDialog).toBeVisible({ timeout: 20_000 });
    await expect(recvDialog.getByText("Mode: Turbo")).toBeVisible();
    await expect(recvDialog.getByText(/First-contact SAS:/)).toBeVisible();

    const openFolderPromise = pageB.waitForResponse(
      (r) => r.url().includes(`:${AGENT_B_LOOPBACK}/v1/open-folder`) && r.status() === 200,
    );

    await recvDialog.getByRole("button", { name: "Accept", exact: true }).click();

    // Both Transfer Panels complete with BLAKE3 integrity verified & Turbo badge
    await expect(pageA.getByText("✓ BLAKE3 verified")).toBeVisible({ timeout: 30_000 });
    await expect(pageA.getByText(/Mode: Turbo · Multi-TCP\+TLS/)).toBeVisible();
    await expect(pageB.getByText("✓ BLAKE3 verified")).toBeVisible({ timeout: 30_000 });
    await expect(pageB.getByText(/Mode: Turbo · Multi-TCP\+TLS/)).toBeVisible();

    // Open folder button works & file saved to Agent B's download directory is bit-exact
    const openBtn = pageB.getByRole("button", { name: "Open folder", exact: true });
    await expect(openBtn).toBeVisible();
    await openBtn.click();
    await openFolderPromise;

    const savedId = JSON.parse(fs.readFileSync(path.join(tempRoot, "agent-b/identity.json"), "utf8")) as {
      downloadDir: string;
    };
    const receivedDiskFile = path.join(savedId.downloadDir, "turbo-16m.bin");
    expect(fs.existsSync(receivedDiskFile)).toBe(true);
    const actualSha = crypto.createHash("sha256").update(fs.readFileSync(receivedDiskFile)).digest("hex");
    expect(actualSha).toBe(expectedSha);

    // Verify Desktop Turbo Settings card and Mobile isolation
    await pageA.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(pageA.getByTestId("settings-turbo-status")).toBeVisible();
    const oneSidedSwitch = pageA.getByRole("switch", { name: "One-Sided LAN Mode" });
    await expect(oneSidedSwitch).toHaveAttribute("aria-checked", "false");
    await oneSidedSwitch.click();
    await expect(oneSidedSwitch).toHaveAttribute("aria-checked", "true");
    await expect(pageA.getByTestId("settings-one-sided-status")).toContainText(/Active \(Local HTTP mode/);
    await oneSidedSwitch.click();
    await expect(oneSidedSwitch).toHaveAttribute("aria-checked", "false");
    await pageA.screenshot({
      path: path.join(screenshotsDir, "desktop-dark-turbo-settings-1440x900.png"),
      fullPage: true,
    });

    // Verify clean end-user Download + Launch Turbo UX when agent port has no listener
    const ctxUnavail = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const unavailPage = await ctxUnavail.newPage();
    await unavailPage.goto(`${ORIGIN}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws&turboPort=47849`);
    await unavailPage.getByTestId("nav-turbo-btn").click();
    await unavailPage.getByTestId("turbo-connect-confirm-btn").click();
    await expect(unavailPage.getByTestId("turbo-error-box")).toBeVisible();
    await expect(unavailPage.getByTestId("turbo-download-link")).toHaveAttribute(
      "href",
      "https://github.com/ansshul10/ShareEngine/releases/latest",
    );
    await expect(unavailPage.getByTestId("turbo-launch-btn")).toBeVisible();
    await expect(unavailPage.getByText(/cargo run/)).toHaveCount(0);
    await ctxUnavail.close();

    const ctxMobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mbPage = await ctxMobile.newPage();
    await mbPage.goto(`${ORIGIN}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws`);
    await expect(mbPage.getByRole("navigation", { name: "Mobile navigation" })).toBeVisible();
    await expect(mbPage.getByTestId("nav-turbo-btn")).toHaveCount(0);
    await ctxMobile.close();
  } finally {
    await ctxA.close();
    await ctxB.close();
    await browser.close();
  }
});

