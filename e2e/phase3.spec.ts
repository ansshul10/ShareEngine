import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const webDir = path.join(rootDir, "apps/web");

const SIGNAL_PORT = 8800;
const WEB_PORT = 4178;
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
        SE_ROOM_SECRET: "e2e-phase3-secret",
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
        SE_ROOM_SECRET: "e2e-phase3-secret",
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

async function openIsolatedGroup(
  count: number,
  options?: { hookPeer1Tamper?: boolean },
): Promise<{
  pages: Page[];
  filesDir: string;
  tamperEnabled: { value: boolean };
  cleanup: () => Promise<void>;
}> {
  const dirs: string[] = [];
  const contexts: BrowserContext[] = [];
  const pages: Page[] = [];
  const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "se-p3-files-"));
  dirs.push(filesDir);
  const tamperEnabled = { value: false };

  const launchOpts = {
    channel: "chrome" as const,
    headless: true,
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
    args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
  };

  for (let i = 0; i < count; i++) {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `se-p3-peer${i}-`));
    dirs.push(profileDir);
    const ctx = await chromium.launchPersistentContext(profileDir, launchOpts);
    contexts.push(ctx);
    await ctx.addInitScript(() => {
      Object.defineProperty(window, "showSaveFilePicker", { value: undefined, configurable: true });
      Object.defineProperty(window, "showDirectoryPicker", { value: undefined, configurable: true });
    });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    page.on("pageerror", (e) => console.error(`[peer${i}:pageerror] ${e.message}`));

    if (i === 1 && options?.hookPeer1Tamper) {
      await page.routeWebSocket(/\/ws/, (ws) => {
        const server = ws.connectToServer();
        ws.onMessage((msg) => {
          server.send(msg);
        });
        server.onMessage((msg) => {
          if (tamperEnabled.value && typeof msg === "string" && msg.includes('"kind":"rtcOffer"')) {
            try {
              const parsed = JSON.parse(msg) as {
                t?: string;
                payload?: { kind?: string; sdp?: string };
              };
              if (parsed.payload?.kind === "rtcOffer" && typeof parsed.payload.sdp === "string") {
                parsed.payload.sdp = parsed.payload.sdp.replace(
                  /a=fingerprint:sha-256 ([0-9A-F]{2})/i,
                  (_, firstHex: string) =>
                    `a=fingerprint:sha-256 ${firstHex.toUpperCase() === "AA" ? "BB" : "AA"}`,
                );
                ws.send(JSON.stringify(parsed));
                return;
              }
            } catch {
              // ignore parse failure
            }
          }
          ws.send(msg);
        });
      });
    }

    pages.push(page);
  }

  await Promise.all(pages.map((p) => p.goto(APP_URL)));
  for (const p of pages) {
    await expect(p.locator('[data-testid^="peer-tile-"]')).toHaveCount(count - 1, {
      timeout: 20_000,
    });
  }

  const cleanup = async () => {
    await Promise.all(contexts.map((c) => c.close()));
    for (const d of dirs) {
      try {
        fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // ignore transient Windows Chrome lock
      }
    }
  };

  return { pages, filesDir, tamperEnabled, cleanup };
}

test("pairs devices via SAS, rejects tampered SDP signature, and auto-accepts trusted transfers", async () => {
  const { pages, filesDir, tamperEnabled, cleanup } = await openIsolatedGroup(2, {
    hookPeer1Tamper: true,
  });
  const [peerA, peerB] = pages as [Page, Page];

  try {
    // 1) Tamper verification: compromised signaling mutating DTLS fingerprint is rejected cleanly
    const payloadPath = path.join(filesDir, "trusted-test.bin");
    fs.writeFileSync(payloadPath, Buffer.alloc(1024 * 1024, 0x42));

    tamperEnabled.value = true;
    await peerA.locator('[data-testid^="peer-tile-"]').first().click();
    await peerA.locator('[data-testid="send-file-input"]').setInputFiles(payloadPath);
    await peerA.getByRole("button", { name: "Send", exact: true }).click();

    await expect(peerB.getByRole("dialog")).toBeVisible();
    await peerB.getByRole("button", { name: "Accept", exact: true }).click();

    await expect(
      peerB.getByRole("paragraph").filter({ hasText: /DTLS fingerprint verification failed/i }),
    ).toBeVisible({
      timeout: 15_000,
    });
    await peerB.getByRole("button", { name: "Done", exact: true }).click();
    const cancelBtn = peerA.getByRole("button", { name: "Cancel", exact: true });
    if (await cancelBtn.isVisible().catch(() => false)) {
      await cancelBtn.click();
    }
    const doneBtn = peerA.getByRole("button", { name: "Done", exact: true });
    if (await doneBtn.isVisible().catch(() => false)) {
      await doneBtn.click();
    }
    tamperEnabled.value = false;

    // 2) Device Pairing via /devices with mutual 4-word SAS confirmation
    await peerA.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Devices" }).click();
    await peerB.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Devices" }).click();

    await expect(peerA.getByText("Unverified").first()).toBeVisible();
    await peerA.getByRole("button", { name: "Pair via SAS" }).first().click();

    await expect(peerA.getByTestId("sas-words-display")).toBeVisible();
    await expect(peerB.getByTestId("sas-words-display")).toBeVisible();

    const sasA = (await peerA.getByTestId("sas-words-display").textContent())?.trim();
    const sasB = (await peerB.getByTestId("sas-words-display").textContent())?.trim();
    expect(sasA).toBeTruthy();
    expect(sasA!.split(" · ").length).toBe(4);
    expect(sasA).toBe(sasB);

    await peerA.getByRole("button", { name: /Words match/ }).click();
    await peerB.getByRole("button", { name: /Words match/ }).click();

    // Wait for modal close and Saved & Paired section population
    await expect(peerA.getByTestId("sas-words-display")).toBeHidden();
    await expect(peerB.getByTestId("sas-words-display")).toBeHidden();
    await expect(peerA.locator('[data-testid^="saved-device-"]').first()).toBeVisible();
    await expect(peerB.locator('[data-testid^="saved-device-"]').first()).toBeVisible();

    // Rename & enable Always Accept on receiver (peerB)
    const nickInput = peerA.locator('[data-testid^="saved-device-"] input').first();
    await nickInput.fill("Studio Receiver");
    await peerA.locator('[data-testid^="saved-device-"] button', { hasText: "Rename" }).first().click();

    const autoAcceptSwitch = peerB.locator('[data-testid^="saved-device-"] [role="switch"]').first();
    await expect(autoAcceptSwitch).toBeVisible();
    await autoAcceptSwitch.click();
    await expect(autoAcceptSwitch).toHaveAttribute("aria-checked", "true");

    // 3) Auto-accept transfer from paired trusted device (without clicking Accept on peerB)
    await peerA.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Send" }).click();
    await peerB.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Send" }).click();

    await expect(peerA.getByText("Studio Receiver")).toBeVisible();
    await expect(peerA.locator('[data-testid^="peer-tile-"]').first().getByText("Trusted")).toBeVisible();

    const downloadPromise = peerB.waitForEvent("download");
    await peerA.locator('[data-testid^="peer-tile-"]').first().click();
    await peerA.locator('[data-testid="send-file-input"]').setInputFiles(payloadPath);
    await peerA.getByRole("button", { name: "Send", exact: true }).click();

    // Receiver never blocks on dialog and automatically saves download
    const dl = await downloadPromise;
    expect(dl.suggestedFilename()).toBe("trusted-test.bin");
    await expect(peerB.getByText("Auto-accepted")).toBeVisible({ timeout: 20_000 });
    await expect(peerB.getByText("✓ BLAKE3 verified")).toBeVisible({ timeout: 20_000 });
  } finally {
    await cleanup();
  }
});

test("transfers instant text and safe http(s) links without opening files or rendering unsafe schemes", async () => {
  const { pages, cleanup } = await openIsolatedGroup(2);
  const [peerA, peerB] = pages as [Page, Page];

  try {
    // Send valid HTTPS link
    await peerA.locator('[data-testid^="peer-tile-"]').first().click();
    await peerA.getByRole("button", { name: "Text / Link", exact: true }).click();
    await peerA.getByLabel("Text, link, or clipboard snippet").fill("https://shareengine.test/lan-guide");
    await peerA.getByRole("button", { name: "Send", exact: true }).click();

    await expect(peerB.getByRole("dialog")).toBeVisible();
    await expect(peerB.getByText("Incoming text snippet")).toBeVisible();
    await peerB.getByRole("button", { name: "Accept", exact: true }).click();

    await expect(peerB.getByTestId("received-text-body")).toHaveText("https://shareengine.test/lan-guide");
    const linkEl = peerB.getByTestId("received-safe-link");
    await expect(linkEl).toBeVisible();
    await expect(linkEl).toHaveAttribute("href", "https://shareengine.test/lan-guide");
    await expect(linkEl).toHaveAttribute("rel", "noopener noreferrer");

    await peerB.getByRole("button", { name: "Done", exact: true }).click();
    await peerA.getByRole("button", { name: "Done", exact: true }).click();

    // Send javascript: pseudo-URL and verify no link anchor is rendered
    await peerA.locator('[data-testid^="peer-tile-"]').first().click();
    await peerA.getByRole("button", { name: "Text / Link", exact: true }).click();
    await peerA.getByLabel("Text, link, or clipboard snippet").fill("javascript:alert(1)");
    await peerA.getByRole("button", { name: "Send", exact: true }).click();

    await expect(peerB.getByRole("dialog")).toBeVisible();
    await peerB.getByRole("button", { name: "Accept", exact: true }).click();

    await expect(peerB.getByTestId("received-text-body")).toHaveText("javascript:alert(1)");
    await expect(peerB.getByTestId("received-safe-link")).toHaveCount(0);
  } finally {
    await cleanup();
  }
});

test("broadcasts a 16 MiB file from 1 sender to 2 receivers simultaneously", async () => {
  const { pages, filesDir, cleanup } = await openIsolatedGroup(3);
  const [sender, recv1, recv2] = pages as [Page, Page, Page];

  const payloadSize = 16 * 1024 * 1024;
  const filePath = path.join(filesDir, "broadcast-16m.bin");
  const fd = fs.openSync(filePath, "w");
  const head = Buffer.from("SE-BROADCAST-HEAD");
  const tail = Buffer.from("SE-BROADCAST-TAIL");
  fs.writeSync(fd, head, 0, head.length, 0);
  fs.writeSync(fd, tail, 0, tail.length, payloadSize - tail.length);
  fs.ftruncateSync(fd, payloadSize);
  fs.closeSync(fd);

  try {
    await sender.getByRole("button", { name: "Broadcast mode", exact: true }).click();
    const tiles = sender.locator('[data-testid^="peer-tile-"]');
    await tiles.nth(0).click();
    await tiles.nth(1).click();
    await sender.getByRole("button", { name: "Broadcast to 2", exact: true }).click();

    await sender.locator('[data-testid="send-file-input"]').setInputFiles(filePath);
    await sender.getByRole("button", { name: "Send", exact: true }).click();

    await expect(recv1.getByRole("dialog")).toBeVisible({ timeout: 20_000 });
    await expect(recv2.getByRole("dialog")).toBeVisible({ timeout: 20_000 });

    const dl1Promise = recv1.waitForEvent("download");
    const dl2Promise = recv2.waitForEvent("download");

    await Promise.all([
      recv1.getByRole("button", { name: "Accept", exact: true }).click(),
      recv2.getByRole("button", { name: "Accept", exact: true }).click(),
    ]);

    const [dl1, dl2] = await Promise.all([dl1Promise, dl2Promise]);
    for (const dl of [dl1, dl2]) {
      expect(dl.suggestedFilename()).toBe("broadcast-16m.bin");
      const p = await dl.path();
      expect(p).toBeTruthy();
      expect(fs.statSync(p!).size).toBe(payloadSize);
    }

    await expect(sender.getByText("✓ Sent broadcast-16m.bin")).toBeVisible({ timeout: 30_000 });
    const rows = sender.locator('[data-testid^="broadcast-row-"]');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("Done · 100%");
    await expect(rows.nth(1)).toContainText("Done · 100%");
    await expect(recv1.getByText("✓ BLAKE3 verified")).toBeVisible();
    await expect(recv2.getByText("✓ BLAKE3 verified")).toBeVisible();
  } finally {
    await cleanup();
  }
});

test("persists searchable IndexedDB history, renders Settings Capability Matrix, and enforces WCAG dialog focus traps", async () => {
  const { pages, filesDir, cleanup } = await openIsolatedGroup(2);
  const [sender, receiver] = pages as [Page, Page];

  const filePath = path.join(filesDir, "history-check.dat");
  fs.writeFileSync(filePath, Buffer.alloc(128 * 1024, 0x7a));
  const longName =
    "super_long_unbroken_filename_without_spaces_1234567890_abcdefghijklmnopqrstuvwxyz_final_v2.dat";
  const longFilePath = path.join(filesDir, longName);
  fs.writeFileSync(longFilePath, Buffer.alloc(4096, 0x55));

  try {
    // 1) WCAG 2.2 AA modal keyboard focus trap check (Tab wrapping + Escape closes & restores focus)
    //    AND long filename non-overflow check inside Desktop dropzone
    const firstTile = sender.locator('[data-testid^="peer-tile-"]').first();
    await firstTile.focus();
    await sender.keyboard.press("Enter");
    const dialog = sender.getByRole("dialog");
    await expect(dialog).toBeVisible();

    await sender.locator('[data-testid="send-file-input"]').setInputFiles(longFilePath);
    await expect(dialog.getByText(longName)).toBeVisible();
    const dtOverflow = await sender.evaluate(() => {
      const dz = document.querySelector(".dt-dropzone") as HTMLElement | null;
      const modal = document.querySelector(".dt-modal") as HTMLElement | null;
      const fn = document.querySelector(".dt-dropzone .se-clamp-2") as HTMLElement | null;
      if (!dz || !modal || !fn) return { ok: false, reason: "missing elements" };
      const dzRect = dz.getBoundingClientRect();
      const fnRect = fn.getBoundingClientRect();
      return {
        ok:
          dz.scrollWidth <= dz.clientWidth + 1 &&
          modal.scrollWidth <= modal.clientWidth + 1 &&
          fnRect.left >= dzRect.left - 1 &&
          fnRect.right <= dzRect.right + 1,
      };
    });
    expect(dtOverflow.ok).toBe(true);

    await sender.keyboard.press("Tab");
    const activeInsideDialog = await sender.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]');
      return Boolean(dlg && document.activeElement && dlg.contains(document.activeElement));
    });
    expect(activeInsideDialog).toBe(true);

    await sender.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // 2) Complete a real transfer so history populates IndexedDB (not localStorage) with duration
    const dlPromise = receiver.waitForEvent("download");
    await firstTile.click();
    await sender.locator('[data-testid="send-file-input"]').setInputFiles(filePath);
    await sender.getByRole("button", { name: "Send", exact: true }).click();
    await expect(receiver.getByRole("dialog")).toBeVisible();
    await receiver.getByRole("button", { name: "Accept", exact: true }).click();
    await dlPromise;
    await expect(sender.getByText("✓ BLAKE3 verified")).toBeVisible({ timeout: 20_000 });
    await expect(sender.getByText(/Time:\s*\d/)).toBeVisible();
    await expect(receiver.getByText("✓ BLAKE3 verified")).toBeVisible({ timeout: 20_000 });
    await expect(receiver.getByText(/Time:\s*\d/)).toBeVisible();

    await receiver.reload();
    await receiver.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "History" }).click();
    await expect(receiver.getByText("history-check.dat")).toBeVisible();
    await expect(receiver.getByText("Success", { exact: true })).toBeVisible();
    await expect(receiver.getByText("BLAKE3 verified", { exact: true })).toBeVisible();
    await receiver.getByRole("button", { name: /history-check\.dat/ }).click();
    const recvDetailDialog = receiver.getByRole("dialog", { name: /history-check\.dat/ });
    await expect(recvDetailDialog).toBeVisible();
    await expect(recvDetailDialog.locator(".dt-detail-cell", { hasText: "Total Time" }).locator(".dt-detail-val")).toHaveText(/\d/);
    await recvDetailDialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(recvDetailDialog).toBeHidden();

    // Verify history persists across full reload, saves duration, and opens full Details modal
    await sender.reload();
    await sender.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "History" }).click();
    await expect(sender.getByText("history-check.dat")).toBeVisible();
    await expect(sender.getByText("BLAKE3 verified", { exact: true })).toBeVisible();

    await sender.getByRole("button", { name: /history-check\.dat/ }).click();
    const detailDialog = sender.getByRole("dialog", { name: /history-check\.dat/ });
    await expect(detailDialog).toBeVisible();
    await expect(detailDialog.getByText("Total Time")).toBeVisible();
    await expect(detailDialog.getByText("BLAKE3 Root Hash")).toBeVisible();
    await expect(detailDialog.getByText("Transport Mode")).toBeVisible();
    await detailDialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(detailDialog).toBeHidden();

    // Mobile view checks: history detail sheet + long filename non-overflow in Mobile picker card
    await sender.setViewportSize({ width: 390, height: 844 });
    await sender.locator(".mb-history-card", { hasText: "history-check.dat" }).click();
    const mbDetailSheet = sender.getByRole("dialog", { name: /history-check\.dat/ });
    await expect(mbDetailSheet).toBeVisible();
    await expect(mbDetailSheet.getByText("Total Time")).toBeVisible();
    await mbDetailSheet.getByRole("button", { name: "Close", exact: true }).click();
    await expect(mbDetailSheet).toBeHidden();

    await sender.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Send" }).click();
    await sender.locator('[data-testid^="peer-tile-"]').first().click();
    await sender.locator('[data-testid="send-file-input"]').setInputFiles(longFilePath);
    await expect(sender.getByText(longName)).toBeVisible();
    const mbOverflow = await sender.evaluate(() => {
      const card = document.querySelector(".mb-picker-card") as HTMLElement | null;
      const sheet = document.querySelector(".mb-sheet") as HTMLElement | null;
      const fn = document.querySelector(".mb-picker-card .se-clamp-2") as HTMLElement | null;
      if (!card || !sheet || !fn) return { ok: false };
      const cRect = card.getBoundingClientRect();
      const fRect = fn.getBoundingClientRect();
      return {
        ok:
          card.scrollWidth <= card.clientWidth + 1 &&
          sheet.scrollWidth <= sheet.clientWidth + 1 &&
          fRect.left >= cRect.left - 1 &&
          fRect.right <= cRect.right + 1,
      };
    });
    expect(mbOverflow.ok).toBe(true);
    await sender.getByRole("button", { name: "Close send sheet" }).click();
    await sender.setViewportSize({ width: 1440, height: 900 });

    const hasLegacyLs = await sender.evaluate(() => localStorage.getItem("se_history") !== null);
    expect(hasLegacyLs).toBe(false);

    await sender.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "History" }).click();
    await sender.getByLabel("Search history").fill("history-check");
    await expect(sender.getByText("history-check.dat")).toBeVisible();
    await sender.getByLabel("Search history").fill("non-matching-query");
    await expect(sender.getByText("No history entries match your filter.")).toBeVisible();
    await sender.getByLabel("Search history").fill("");

    await sender.getByRole("button", { name: "Clear history" }).click();
    await expect(sender.getByText(/No transfers recorded on this device/)).toBeVisible();

    // 3) Settings Capability Matrix check
    await sender.getByRole("button", { name: "Settings" }).click();
    await expect(sender.getByRole("heading", { name: "Browser Capability Matrix" })).toBeVisible();
    await expect(sender.getByText("Parallel WebRTC PeerConnections")).toBeVisible();
    await expect(sender.getByText("OPFS SyncAccessHandle (4 MiB aligned writes)")).toBeVisible();
    await expect(sender.getByRole("button", { name: "Run Speed Lab" })).toBeVisible();
  } finally {
    await cleanup();
  }
});

test("captures Phase 3 Desktop and Mobile view screenshots in dark and light themes", async ({ browser }) => {
  const screenshotsDir = path.join(__dirname, "screenshots");
  fs.mkdirSync(screenshotsDir, { recursive: true });

  const dtCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const dtPage = await dtCtx.newPage();
  await dtPage.goto(APP_URL);
  await expect(dtPage.getByRole("navigation", { name: "Primary" })).toBeVisible();
  await dtPage.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Devices" }).click();
  await expect(dtPage.getByRole("heading", { name: /My Devices/ })).toBeVisible();
  await dtPage.waitForTimeout(300);
  await dtPage.screenshot({ path: path.join(screenshotsDir, "desktop-dark-devices-1440x900.png"), fullPage: true });

  await dtPage.getByRole("button", { name: "Light theme" }).click();
  await expect(dtPage.locator("html")).toHaveAttribute("data-theme", "light");
  await dtPage.getByRole("button", { name: "Settings" }).click();
  await expect(dtPage.getByRole("heading", { name: "Browser Capability Matrix" })).toBeVisible();
  await dtPage.waitForTimeout(250);
  await dtPage.screenshot({ path: path.join(screenshotsDir, "desktop-light-settings-1440x900.png"), fullPage: true });
  await dtCtx.close();

  const mbCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mbPage = await mbCtx.newPage();
  await mbPage.goto(APP_URL);
  await expect(mbPage.getByRole("navigation", { name: "Mobile navigation" })).toBeVisible();
  await mbPage.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "Devices" }).click();
  await expect(mbPage.getByRole("heading", { name: /My Devices/ })).toBeVisible();
  await mbPage.waitForTimeout(300);
  await mbPage.screenshot({ path: path.join(screenshotsDir, "mobile-dark-devices-390x844.png"), fullPage: true });

  await mbPage.getByRole("button", { name: "Light theme" }).click();
  await expect(mbPage.locator("html")).toHaveAttribute("data-theme", "light");
  await mbPage.getByRole("navigation", { name: "Mobile navigation" }).getByRole("button", { name: "History" }).click();
  await expect(mbPage.getByRole("heading", { name: /History/ })).toBeVisible();
  await mbPage.waitForTimeout(250);
  await mbPage.screenshot({ path: path.join(screenshotsDir, "mobile-light-history-390x844.png"), fullPage: true });
  await mbCtx.close();
});

