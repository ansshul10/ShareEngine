import { chromium, expect, test } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MEASURED_BENCHMARKS } from "../apps/web/src/lib/data/measured-benchmarks.js";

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
    await expect(dtPage.getByText(`${MEASURED_BENCHMARKS.webrtcLoopbackPeakMbPerS.toFixed(1)} MB/s`).first()).toBeVisible();
    await expect(dtPage.getByText(`${MEASURED_BENCHMARKS.opfs4MibOooMbPerS.toFixed(1)} MB/s`).first()).toBeVisible();
    await expect(dtPage.getByText(`${MEASURED_BENCHMARKS.turboAgentRawMbPerS.toFixed(1)} MB/s`).first()).toBeVisible();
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

test("enforces strict Cloudflare style-src 'self' CSP with zero violations across Desktop & Mobile views", async () => {
  const headersText = fs.readFileSync(path.join(rootDir, "infra/cloudflare/_headers"), "utf8");
  const cspMatch = headersText.match(/Content-Security-Policy:\s*(.+)/);
  if (!cspMatch?.[1]) {
    throw new Error("Could not read Content-Security-Policy from infra/cloudflare/_headers");
  }
  const strictCsp = cspMatch[1]
    .trim()
    .replaceAll("wss://signal.{{DOMAIN}}", `ws://127.0.0.1:${SIGNAL_PORT}`)
    .replaceAll("https://*.lan.{{DOMAIN}}:* ", "");
  expect(strictCsp).toContain("style-src 'self'");
  expect(strictCsp).not.toContain("'unsafe-inline'");

  const browser = await chromium.launch({ headless: true, channel: "chrome" });
  const dtCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const mbCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });

  const cspViolations: Array<{ view: string; directive: string; sample: string }> = [];
  const cspConsoleErrors: string[] = [];

  async function wireStrictCsp(ctx: Awaited<ReturnType<typeof browser.newContext>>, viewLabel: string) {
    await ctx.addInitScript(() => {
      const list: Array<{ directive: string; sample: string }> = [];
      (window as unknown as { __seCspViolations?: typeof list }).__seCspViolations = list;
      document.addEventListener("securitypolicyviolation", (ev) => {
        list.push({ directive: ev.violatedDirective, sample: ev.sample || "" });
      });
    });

    await ctx.route(`${ORIGIN}/**`, async (route) => {
      const res = await route.fetch();
      const headers = {
        ...res.headers(),
        "content-security-policy": strictCsp,
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
      };
      await route.fulfill({ response: res, headers });
    });

    const page = await ctx.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error" && /Content Security Policy|violates the following Content Security Policy/i.test(msg.text())) {
        cspConsoleErrors.push(`[${viewLabel}] ${msg.text()}`);
      }
    });
    return { page, collectViolations: async () => {
      const items = await page.evaluate(
        () => (window as unknown as { __seCspViolations?: Array<{ directive: string; sample: string }> }).__seCspViolations ?? [],
      );
      for (const item of items) {
        cspViolations.push({ view: viewLabel, directive: item.directive, sample: item.sample });
      }
    } };
  }

  try {
    const dt = await wireStrictCsp(dtCtx, "desktop");
    for (const p of ["/", "/devices", "/history", "/lab", "/apps", "/how-it-works", "/help", "/privacy", "/terms", "/settings"]) {
      await dt.page.goto(`${ORIGIN}${p}?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws`);
      await dt.page.waitForLoadState("networkidle");
      if (p === "/") {
        await dt.page.getByRole("button", { name: "Connect Turbo" }).click();
        await expect(dt.page.getByRole("dialog")).toBeVisible();
        await dt.page.getByRole("button", { name: "Cancel", exact: true }).click();
      } else if (p === "/apps") {
        await expect(dt.page.getByRole("heading", { name: "Get Apps & Extension" })).toBeVisible();
      } else if (p === "/settings") {
        await expect(dt.page.getByRole("switch", { name: "Allow STUN" })).toHaveAttribute("aria-checked", "true");
      }
      await dt.collectViolations();
    }

    const mb = await wireStrictCsp(mbCtx, "mobile");
    for (const p of ["/", "/devices", "/history", "/lab", "/apps", "/how-it-works", "/help", "/privacy", "/terms", "/settings"]) {
      await mb.page.goto(`${ORIGIN}${p}?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws`);
      await mb.page.waitForLoadState("networkidle");
      if (p === "/apps") {
        await expect(mb.page.getByRole("heading", { name: "Get Apps & Extension" })).toBeVisible();
      } else if (p === "/settings") {
        await expect(mb.page.getByRole("switch", { name: "Allow STUN" })).toHaveAttribute("aria-checked", "true");
      }
      await mb.collectViolations();
    }

    expect(cspViolations, `CSP violations: ${JSON.stringify(cspViolations)}`).toEqual([]);
    expect(cspConsoleErrors, `CSP console errors: ${cspConsoleErrors.join("\n")}`).toEqual([]);
  } finally {
    await dtCtx.close();
    await mbCtx.close();
    await browser.close();
  }
});

test("defaults Allow STUN ON and recovers zero-friction when receiver toggled STUN OFF", async () => {
  const browser = await chromium.launch({
    headless: true,
    channel: "chrome",
    args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
  });
  const senderCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const recvCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });

  try {
    const senderPage = await senderCtx.newPage();
    const recvPage = await recvCtx.newPage();
    const appUrl = `${ORIGIN}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws`;

    await senderPage.goto(appUrl);
    await recvPage.goto(appUrl);

    await expect(senderPage.locator('[data-testid^="peer-tile-"]').first()).toBeVisible();
    await expect(recvPage.locator('[data-testid^="peer-tile-"]').first()).toBeVisible();

    // Receiver opens Settings, confirms Allow STUN defaults to ON, toggles it OFF
    await recvPage.getByRole("button", { name: "Settings" }).click();
    const stunSwitch = recvPage.getByRole("switch", { name: "Allow STUN" });
    await expect(stunSwitch).toHaveAttribute("aria-checked", "true");
    await stunSwitch.click();
    await expect(stunSwitch).toHaveAttribute("aria-checked", "false");
    await recvPage.getByRole("link", { name: "Send" }).first().click();

    // Sender (Allow STUN = true) sends a text snippet
    await senderPage.locator('[data-testid^="peer-tile-"]').first().click();
    await senderPage.getByRole("button", { name: "Text / Link" }).click();
    await senderPage.locator("#dt-text-snippet").fill("Hello via Accept-with-STUN");
    await senderPage.getByRole("button", { name: "Send", exact: true }).click();

    // Receiver sees STUN mismatch prompt + Accept with STUN button
    await expect(recvPage.getByTestId("stun-mismatch-notice")).toBeVisible();
    await recvPage.getByTestId("accept-with-stun-btn").click();

    await expect(recvPage.getByTestId("received-text-body")).toHaveText("Hello via Accept-with-STUN", {
      timeout: 15_000,
    });

    // Clicking Accept with STUN persisted Allow STUN back to ON
    await recvPage.getByRole("button", { name: "Done", exact: true }).click();
    await recvPage.getByRole("button", { name: "Settings" }).click();
    await expect(recvPage.getByRole("switch", { name: "Allow STUN" })).toHaveAttribute("aria-checked", "true");
  } finally {
    await senderCtx.close();
    await recvCtx.close();
    await browser.close();
  }
});

