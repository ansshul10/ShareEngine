import { chromium, expect, test, webkit } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const webDir = path.join(rootDir, "apps/web");
const screenshotsDir = path.join(__dirname, "screenshots");

const WEB_PORT = 4183;
const APP_URL = `http://127.0.0.1:${WEB_PORT}/`;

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
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

test.beforeAll(async () => {
  fs.mkdirSync(screenshotsDir, { recursive: true });
  const viteBin = path.join(webDir, "node_modules/vite/bin/vite.js");
  webProc = spawn(
    process.execPath,
    [viteBin, "preview", "--port", String(WEB_PORT), "--strictPort", "--host", "127.0.0.1"],
    { cwd: webDir, stdio: "inherit" },
  );
  await waitForHttp(APP_URL, 30_000);
});

test.afterAll(() => {
  webProc?.kill();
});

test("renders Telegram iOS Liquid Glass dock with inflation, scrub refraction, rubber-banding, CSP safety, and screenshots", async () => {
  const headersText = fs.readFileSync(path.join(rootDir, "infra/cloudflare/_headers"), "utf8");
  const cspMatch = headersText.match(/Content-Security-Policy:\s*(.+)/);
  if (!cspMatch?.[1]) {
    throw new Error("Could not read Content-Security-Policy from infra/cloudflare/_headers");
  }
  const strictCsp = cspMatch[1]
    .trim()
    .replaceAll("wss://signal.{{DOMAIN}}", "ws://127.0.0.1:8787")
    .replaceAll("https://*.lan.{{DOMAIN}}:* ", "");

  const browser = await chromium.launch({ headless: true, channel: "chrome" });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });

  await ctx.addInitScript(() => {
    const list: Array<{ directive: string; sample: string }> = [];
    (window as unknown as { __seDockCspViolations?: typeof list }).__seDockCspViolations = list;
    document.addEventListener("securitypolicyviolation", (ev) => {
      list.push({ directive: ev.violatedDirective, sample: ev.sample || "" });
    });
  });

  await ctx.route(`${APP_URL}**`, async (route) => {
    const res = await route.fetch();
    await route.fulfill({
      response: res,
      headers: {
        ...res.headers(),
        "content-security-policy": strictCsp,
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
      },
    });
  });

  const page = await ctx.newPage();
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => consoleErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      if (!text.includes("ws://127.0.0.1:8787/ws")) {
        consoleErrors.push(text);
      }
    }
  });

  try {
    await page.goto(APP_URL);
    await expect(page.getByText("SEND AT THE SPEED OF YOUR WI-FI.")).toBeVisible();

    const dock = page.getByRole("navigation", { name: "Mobile navigation" });
    await expect(dock).toBeVisible();
    await page.waitForTimeout(250);

    // 1) Rest screenshot (Obsidian Dark) & geometry + zero-overflow check
    const dockOverflow = await dock.evaluate((el) => getComputedStyle(el).overflow);
    expect(dockOverflow).toBe("visible");

    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(hasOverflow).toBe(false);

    const dockBox = await dock.boundingBox();
    expect(dockBox).not.toBeNull();
    if (!dockBox) throw new Error("Missing dock bounding box");
    expect(dockBox.height).toBeCloseTo(62, 1);

    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-dark-390x844.png"),
      fullPage: false,
    });

    const track = dock.locator(".mb-lg-track");
    const trackBox = await track.boundingBox();
    if (!trackBox) throw new Error("Missing track bounding box");
    const slotW = trackBox.width / 4;
    const midY = trackBox.y + trackBox.height / 2;

    const lens = dock.locator(".mb-lg-lens");
    const layerB = dock.locator(".mb-lg-layer-b");
    const displaceEl = dock.locator("feDisplacementMap");

    const restLensBox = await lens.boundingBox();
    if (!restLensBox) throw new Error("Missing resting lens box");
    expect(Math.abs(restLensBox.height - 54)).toBeLessThan(0.5);
    expect(await layerB.evaluate((el) => getComputedStyle(el).filter)).toBe("none");

    // 2) Press & hold: lens inflates outside the dock borders + activates optical refraction
    await page.mouse.move(trackBox.x + slotW * 0.5, midY);
    await page.mouse.down();
    await page.waitForTimeout(240);

    await expect(dock).toHaveAttribute("data-inflated", "true");
    const inflatedBox = await lens.boundingBox();
    if (!inflatedBox) throw new Error("Missing inflated lens box");
    expect(inflatedBox.height).toBeGreaterThan(dockBox.height);

    const heldScale = Number((await displaceEl.getAttribute("scale")) ?? "0");
    expect(heldScale).toBeGreaterThan(2);

    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-dark-held-390x844.png"),
      fullPage: false,
    });

    // 3) Scrub from Send halfway right -> ALL 4 tabs (including Send) stay visible!
    await page.mouse.move(trackBox.x + slotW * 1.15, midY, { steps: 10 });
    await page.waitForTimeout(45);
    await expect(dock).toHaveAttribute("data-dragging", "true");

    for (const label of ["Send", "Devices", "History", "Settings"]) {
      const btn = dock.getByRole("button", { name: label });
      await expect(btn).toBeVisible();
      const st = await btn.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { opacity: cs.opacity, visibility: cs.visibility };
      });
      expect(st.opacity).toBe("1");
      expect(st.visibility).toBe("visible");
    }

    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-dark-drag-from-send-390x844.png"),
      fullPage: false,
    });

    // Continue scrub across Devices toward History: Layer B clip-path + SVG filter warp + velocity stretch
    await page.mouse.move(trackBox.x + slotW * 2.15, midY, { steps: 10 });
    await page.waitForTimeout(45);
    await expect(dock).toHaveAttribute("data-dragging", "true");

    const activeClip = await layerB.evaluate((el) => getComputedStyle(el).clipPath);
    expect(activeClip).not.toBe("none");
    expect(activeClip).not.toContain("100%");
    const activeFilter = await layerB.evaluate((el) => getComputedStyle(el).filter);
    expect(activeFilter).toContain("se-liquid-refract");

    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-dark-drag-390x844.png"),
      fullPage: false,
    });

    // Release -> snaps cleanly into History and contracts inside dock with 0 idle filter
    await page.mouse.up();
    await expect(page.getByRole("heading", { name: /History/ })).toBeVisible();
    await expect(dock).toHaveAttribute("data-inflated", "false");
    await page.waitForTimeout(480);

    // 3b) Start on History and drag left toward Devices -> ALL 4 tabs (including History) stay visible!
    await page.mouse.move(trackBox.x + slotW * 2.5, midY);
    await page.mouse.down();
    await page.waitForTimeout(140);
    await page.mouse.move(trackBox.x + slotW * 1.65, midY, { steps: 10 });
    await page.waitForTimeout(45);
    for (const label of ["Send", "Devices", "History", "Settings"]) {
      await expect(dock.getByRole("button", { name: label })).toBeVisible();
    }
    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-dark-drag-from-history-390x844.png"),
      fullPage: false,
    });
    await page.mouse.move(trackBox.x + slotW * 2.5, midY, { steps: 8 });
    await page.mouse.up();
    await expect(layerB).toHaveCSS("filter", "none", { timeout: 1500 });
    await page.waitForTimeout(350);

    const settledBox = await lens.boundingBox();
    if (!settledBox) throw new Error("Missing settled lens box");
    expect(Math.abs(settledBox.height - 54)).toBeLessThan(0.5);

    // 4) Rubber-band overscroll past right edge of Settings
    await dock.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByRole("heading", { name: /Settings/ })).toBeVisible();
    await page.waitForTimeout(260);

    await page.mouse.move(trackBox.x + slotW * 3.5, midY);
    await page.mouse.down();
    await page.waitForTimeout(120);
    await page.mouse.move(trackBox.x + trackBox.width + 95, midY, { steps: 10 });
    await page.waitForTimeout(90);

    const overBox = await lens.boundingBox();
    if (!overBox) throw new Error("Missing overscrolled lens box");
    expect(overBox.x + overBox.width).toBeGreaterThan(trackBox.x + trackBox.width + 4);

    await page.mouse.up();
    await page.waitForTimeout(480);
    const snappedBackBox = await lens.boundingBox();
    if (!snappedBackBox) throw new Error("Missing snapped back lens box");
    expect(snappedBackBox.x + snappedBackBox.width).toBeLessThanOrEqual(
      trackBox.x + trackBox.width + 3,
    );

    // 5) Keyboard accessibility (ArrowLeft -> History, ArrowRight -> Settings)
    const settingsBtn = dock.getByRole("button", { name: "Settings" });
    await settingsBtn.focus();
    await page.keyboard.press("ArrowLeft");
    await expect(page.getByRole("heading", { name: /History/ })).toBeVisible();
    await expect(dock.getByRole("button", { name: "History" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // 6) Arctic White theme rest + held + active drag screenshots
    await page.getByRole("button", { name: "Light theme" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await dock.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText("SEND AT THE SPEED OF YOUR WI-FI.")).toBeVisible();
    await page.waitForTimeout(300);

    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-light-390x844.png"),
      fullPage: false,
    });

    await page.mouse.move(trackBox.x + slotW * 0.5, midY);
    await page.mouse.down();
    await page.waitForTimeout(240);
    await expect(dock).toHaveAttribute("data-inflated", "true");

    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-light-held-390x844.png"),
      fullPage: false,
    });

    await page.mouse.move(trackBox.x + slotW * 1.48, midY, { steps: 12 });
    await page.waitForTimeout(45);

    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-light-drag-390x844.png"),
      fullPage: false,
    });
    await page.mouse.up();
    await page.waitForTimeout(260);

    const violations = await page.evaluate(
      () =>
        (
          window as unknown as {
            __seDockCspViolations?: Array<{ directive: string; sample: string }>;
          }
        ).__seDockCspViolations ?? [],
    );
    expect(violations).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test("respects prefers-reduced-motion on mobile Liquid Glass dock", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chrome" });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    reducedMotion: "reduce",
  });
  const page = await ctx.newPage();

  try {
    await page.goto(APP_URL);
    const dock = page.getByRole("navigation", { name: "Mobile navigation" });
    await expect(dock).toBeVisible();
    const track = dock.locator(".mb-lg-track");
    const lens = dock.locator(".mb-lg-lens");
    const box = await track.boundingBox();
    if (!box) throw new Error("Missing track box");

    await page.mouse.move(box.x + box.width * 0.125, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(160);
    const lensBox = await lens.boundingBox();
    if (!lensBox) throw new Error("Missing lens box");
    expect(lensBox.height).toBeLessThanOrEqual(56);
    await page.mouse.up();
  } finally {
    await ctx.close();
    await browser.close();
  }
});

test("renders raised Liquid Glass lens on iOS / WebKit in Dark and Light modes", async () => {
  const browser = await webkit.launch({ headless: true, channel: "" });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await ctx.newPage();

  try {
    await page.goto(APP_URL);
    await expect(page.getByText("SEND AT THE SPEED OF YOUR WI-FI.")).toBeVisible();

    const dock = page.getByRole("navigation", { name: "Mobile navigation" });
    await expect(dock).toBeVisible();
    await page.waitForTimeout(250);

    const dockBox = await dock.boundingBox();
    if (!dockBox) throw new Error("Missing WebKit dock box");
    expect(dockBox.height).toBeCloseTo(62, 1);

    const track = dock.locator(".mb-lg-track");
    const trackBox = await track.boundingBox();
    if (!trackBox) throw new Error("Missing WebKit track box");
    const slotW = trackBox.width / 4;
    const midY = trackBox.y + trackBox.height / 2;

    const lens = dock.locator(".mb-lg-lens");
    const layerB = dock.locator(".mb-lg-layer-b");

    // Dark Idle
    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-webkit-dark-390x844.png"),
      fullPage: false,
    });

    // Dark Held -> lens must lift physically outside dock borders on WebKit
    await page.mouse.move(trackBox.x + slotW * 0.5, midY);
    await page.mouse.down();
    await page.waitForTimeout(260);
    await expect(dock).toHaveAttribute("data-inflated", "true");
    const heldBox = await lens.boundingBox();
    if (!heldBox) throw new Error("Missing WebKit held lens box");
    expect(heldBox.height).toBeGreaterThan(dockBox.height);
    // WebKit safely skips SVG displacement filter while keeping lifted glass + clip-path split
    expect(await layerB.evaluate((el) => getComputedStyle(el).filter)).toBe("none");

    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-webkit-dark-held-390x844.png"),
      fullPage: false,
    });

    // Dark Mid-Drag
    await page.mouse.move(trackBox.x + slotW * 2.15, midY, { steps: 14 });
    await page.waitForTimeout(50);
    await expect(dock).toHaveAttribute("data-dragging", "true");
    const wkClip = await layerB.evaluate((el) => getComputedStyle(el).clipPath);
    expect(wkClip).not.toBe("none");
    expect(wkClip).not.toContain("100%");

    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-webkit-dark-drag-390x844.png"),
      fullPage: false,
    });
    await page.mouse.up();
    await expect(page.getByRole("heading", { name: /History/ })).toBeVisible();
    await page.waitForTimeout(350);

    // Light Mode Idle, Held, Mid-Drag on WebKit
    await page.getByRole("button", { name: "Light theme" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await dock.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText("SEND AT THE SPEED OF YOUR WI-FI.")).toBeVisible();
    await page.waitForTimeout(300);

    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-webkit-light-390x844.png"),
      fullPage: false,
    });

    await page.mouse.move(trackBox.x + slotW * 0.5, midY);
    await page.mouse.down();
    await page.waitForTimeout(260);
    await expect(dock).toHaveAttribute("data-inflated", "true");
    const lightHeldBox = await lens.boundingBox();
    if (!lightHeldBox) throw new Error("Missing WebKit light held lens box");
    expect(lightHeldBox.height).toBeGreaterThan(dockBox.height);

    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-webkit-light-held-390x844.png"),
      fullPage: false,
    });

    await page.mouse.move(trackBox.x + slotW * 1.48, midY, { steps: 12 });
    await page.waitForTimeout(50);

    await page.screenshot({
      path: path.join(screenshotsDir, "mobile-liquid-webkit-light-drag-390x844.png"),
      fullPage: false,
    });
    await page.mouse.up();
  } finally {
    await ctx.close();
    await browser.close();
  }
});
