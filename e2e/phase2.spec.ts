import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const webDir = path.join(rootDir, "apps/web");

const SIGNAL_PORT = 8798;
const WEB_PORT = 4176;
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

interface ParsedZipEntry {
  name: string;
  size: number;
  data: Buffer;
}

function parseStoreZipEntries(zipPath: string): Map<string, ParsedZipEntry> {
  const buf = fs.readFileSync(zipPath);
  let eocdOff = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66_000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) throw new Error("ZIP End of Central Directory not found");

  let entryCount = buf.readUInt16LE(eocdOff + 10);
  let cdOffset = buf.readUInt32LE(eocdOff + 16);

  if (eocdOff >= 20 && buf.readUInt32LE(eocdOff - 20) === 0x07064b50) {
    const zip64Off = Number(buf.readBigUInt64LE(eocdOff - 12));
    if (buf.readUInt32LE(zip64Off) !== 0x06064b50) {
      throw new Error("Invalid ZIP64 EOCD signature");
    }
    entryCount = Number(buf.readBigUInt64LE(zip64Off + 32));
    cdOffset = Number(buf.readBigUInt64LE(zip64Off + 48));
  }

  const out = new Map<string, ParsedZipEntry>();
  let pos = cdOffset;
  for (let idx = 0; idx < entryCount; idx++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Invalid Central Directory header at offset ${pos}`);
    }
    const method = buf.readUInt16LE(pos + 10);
    if (method !== 0) {
      throw new Error(`Expected STORE method (0), got ${method}`);
    }
    let size = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    let localOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");

    if (extraLen >= 4) {
      let ep = pos + 46 + nameLen;
      const eEnd = ep + extraLen;
      while (ep + 4 <= eEnd) {
        const tag = buf.readUInt16LE(ep);
        const dsz = buf.readUInt16LE(ep + 2);
        if (tag === 0x0001) {
          let xp = ep + 4;
          if (size === 0xffffffff && xp + 8 <= ep + 4 + dsz) {
            xp += 8; // skip uncomp or read directly
            if (xp + 8 <= ep + 4 + dsz) {
              size = Number(buf.readBigUInt64LE(xp));
              xp += 8;
            }
          }
          if (localOff === 0xffffffff && xp + 8 <= ep + 4 + dsz) {
            localOff = Number(buf.readBigUInt64LE(xp));
          }
        }
        ep += 4 + dsz;
      }
    }

    if (buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error(`Invalid Local File Header at offset ${localOff}`);
    }
    const lfNameLen = buf.readUInt16LE(localOff + 26);
    const lfExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lfNameLen + lfExtraLen;
    const data = buf.subarray(dataStart, dataStart + size);

    out.set(name, { name, size, data });
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return out;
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
        SE_ROOM_SECRET: "e2e-phase2-secret",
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
        SE_ROOM_SECRET: "e2e-phase2-secret",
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
  const senderDir = fs.mkdtempSync(path.join(os.tmpdir(), "se-p2-sender-"));
  const receiverDir = fs.mkdtempSync(path.join(os.tmpdir(), "se-p2-recv-"));
  const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "se-p2-files-"));

  const launchOpts = {
    channel: "chrome" as const,
    headless: true,
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
    args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
  };

  const senderCtx: BrowserContext = await chromium.launchPersistentContext(senderDir, launchOpts);
  const receiverCtx: BrowserContext = await chromium.launchPersistentContext(receiverDir, launchOpts);

  await receiverCtx.addInitScript(() => {
    Object.defineProperty(window, "showSaveFilePicker", {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(window, "showDirectoryPicker", {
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

  await expect(senderPage.locator('[data-testid^="peer-tile-"]').first()).toBeVisible();
  await expect(receiverPage.locator('[data-testid^="peer-tile-"]').first()).toBeVisible();

  const cleanup = async () => {
    await senderCtx.close();
    await receiverCtx.close();
    for (const dir of [senderDir, receiverDir, filesDir]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // ignore transient Windows Chromium file locks
      }
    }
  };

  return { senderPage, receiverPage, filesDir, cleanup };
}

function writeDeterministicSparseFile(
  filePath: string,
  totalBytes: number,
  headTag: string,
  tailTag: string,
): void {
  const fd = fs.openSync(filePath, "w");
  if (totalBytes > 0) {
    const head = Buffer.from(headTag);
    fs.writeSync(fd, head, 0, Math.min(head.length, totalBytes), 0);
    if (totalBytes > tailTag.length) {
      const tail = Buffer.from(tailTag);
      fs.writeSync(fd, tail, 0, tail.length, totalBytes - tail.length);
    }
    fs.ftruncateSync(fd, totalBytes);
  }
  fs.closeSync(fd);
}

test("1 GB transfer completes with BLAKE3 integrity badge and Link Efficiency %", async () => {
  const { senderPage, receiverPage, filesDir, cleanup } = await openIsolatedPair();
  const oneGiB = 1024 * 1024 * 1024;
  const filePath = path.join(filesDir, "p2-1gb-verified.bin");
  writeDeterministicSparseFile(filePath, oneGiB, "SE-P2-1GB-HEAD", "SE-P2-1GB-TAIL");

  const downloadPromise = receiverPage.waitForEvent("download").catch(() => null);
  try {
    await senderPage.locator('[data-testid^="peer-tile-"]').first().click();
    await senderPage.locator('[data-testid="send-file-input"]').setInputFiles(filePath);
    await senderPage.getByRole("button", { name: "Send", exact: true }).click();

    await expect(receiverPage.getByRole("dialog")).toBeVisible();
    await receiverPage.getByRole("button", { name: "Accept", exact: true }).click();

    await expect(senderPage.getByText("✓ Verified on your network")).toBeVisible({ timeout: 25_000 });
    await expect(receiverPage.getByText("✓ Verified on your network")).toBeVisible({ timeout: 25_000 });
    await expect(
      senderPage.getByRole("region", { name: "Active Transfer" }).getByText(/\d+% link efficiency/),
    ).toBeVisible({ timeout: 30_000 });

    const download = await downloadPromise;
    expect(download).not.toBeNull();
    expect(download!.suggestedFilename()).toBe("p2-1gb-verified.bin");
    const savedPath = await download!.path();
    expect(savedPath).toBeTruthy();
    expect(fs.statSync(savedPath!).size).toBe(oneGiB);

    await expect(senderPage.getByText("✓ BLAKE3 verified")).toBeVisible({ timeout: 120_000 });
    await expect(receiverPage.getByText("✓ BLAKE3 verified")).toBeVisible({ timeout: 120_000 });
    await expect(receiverPage.getByText("✓ Saved p2-1gb-verified.bin")).toBeVisible();
  } finally {
    await cleanup();
  }
});

test("supports mid-transfer reload interruption and IndexedDB bitmap resume", async () => {
  const { senderPage, receiverPage, filesDir, cleanup } = await openIsolatedPair();
  const totalBytes = 384 * 1024 * 1024;
  const filePath = path.join(filesDir, "resume-clip.mp4");
  writeDeterministicSparseFile(filePath, totalBytes, "SE-RESUME-HEAD", "SE-RESUME-TAIL");

  try {
    await senderPage.locator('[data-testid^="peer-tile-"]').first().click();
    await senderPage.locator('[data-testid="send-file-input"]').setInputFiles(filePath);
    await senderPage.getByRole("button", { name: "Send", exact: true }).click();

    await expect(receiverPage.getByRole("dialog")).toBeVisible();
    await receiverPage.getByRole("button", { name: "Accept", exact: true }).click();

    await expect(senderPage.getByText("✓ Verified on your network")).toBeVisible({ timeout: 25_000 });
    await expect(senderPage.getByRole("button", { name: "Pause", exact: true })).toBeVisible({ timeout: 20_000 });

    // Wait for >= 10% transferred then Pause cleanly so partial blocks flush to IndexedDB
    await expect(senderPage.getByText(/^[1-9]\d%$/)).toBeVisible({ timeout: 30_000 });
    await senderPage.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(senderPage.getByRole("heading", { name: /Paused/ })).toBeVisible();

    await expect
      .poll(
        async () =>
          await receiverPage.evaluate(async () => {
            return await new Promise<number>((resolve) => {
              const req = indexedDB.open("se_resume_v1", 1);
              req.onerror = () => resolve(0);
              req.onsuccess = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains("transfers")) {
                  db.close();
                  resolve(0);
                  return;
                }
                const tx = db.transaction("transfers", "readonly");
                const getAll = tx.objectStore("transfers").getAll();
                getAll.onsuccess = () => {
                  const recs = (getAll.result ?? []) as Array<{ completedBlocks: number; totalBlocks: number }>;
                  const first = recs[0];
                  db.close();
                  resolve(first && first.completedBlocks < first.totalBlocks ? first.completedBlocks : 0);
                };
                getAll.onerror = () => {
                  db.close();
                  resolve(0);
                };
              };
            });
          }),
        { timeout: 15_000 },
      )
      .toBeGreaterThan(0);

    // Simulate page reload mid-transfer on both peers
    await Promise.all([receiverPage.reload(), senderPage.reload()]);
    await expect(senderPage.locator('[data-testid^="peer-tile-"]').first()).toBeVisible();
    await expect(receiverPage.locator('[data-testid^="peer-tile-"]').first()).toBeVisible();

    await expect(receiverPage.getByRole("heading", { name: "Resumable transfers" })).toBeVisible();
    await expect(receiverPage.getByText(/blocks verified/)).toBeVisible();

    // Re-send the identical file; receiver automatically matches fingerprint & negotiates missing blocks
    const downloadPromise = receiverPage.waitForEvent("download").catch(() => null);
    await senderPage.locator('[data-testid^="peer-tile-"]').first().click();
    await senderPage.locator('[data-testid="send-file-input"]').setInputFiles(filePath);
    await senderPage.getByRole("button", { name: "Send", exact: true }).click();

    await expect(receiverPage.getByRole("dialog")).toBeVisible();
    await expect(receiverPage.getByText(/Resumable: \d+ of 96 blocks already verified on disk\./)).toBeVisible();
    await receiverPage.getByRole("button", { name: "Accept", exact: true }).click();

    await expect(senderPage.getByText("✓ Verified on your network")).toBeVisible({ timeout: 25_000 });
    await expect(receiverPage.getByText("✓ Verified on your network")).toBeVisible({ timeout: 25_000 });

    const download = await downloadPromise;
    expect(download).not.toBeNull();
    expect(download!.suggestedFilename()).toBe("resume-clip.mp4");
    const savedPath = await download!.path();
    expect(savedPath).toBeTruthy();
    expect(fs.statSync(savedPath!).size).toBe(totalBytes);

    // Verify intact header and tail across resumed + newly received blocks
    const rfd = fs.openSync(savedPath!, "r");
    const headBuf = Buffer.alloc(14);
    const tailBuf = Buffer.alloc(14);
    fs.readSync(rfd, headBuf, 0, 14, 0);
    fs.readSync(rfd, tailBuf, 0, 14, totalBytes - 14);
    fs.closeSync(rfd);
    expect(headBuf.toString("utf8")).toBe("SE-RESUME-HEAD");
    expect(tailBuf.toString("utf8")).toBe("SE-RESUME-TAIL");

    await expect(receiverPage.getByText("✓ BLAKE3 verified")).toBeVisible({ timeout: 60_000 });
    await receiverPage.getByRole("button", { name: "Done", exact: true }).click();
    await expect(receiverPage.getByRole("heading", { name: "Resumable transfers" })).toBeHidden();
  } finally {
    await cleanup();
  }
});

test("transfers mixed folders (small packs + empty + large file) via store-only ZIP64 fallback", async () => {
  const { senderPage, receiverPage, filesDir, cleanup } = await openIsolatedPair();
  const folderPath = path.join(filesDir, "se-folder-bundle");
  const deepDir = path.join(folderPath, "nested/deep");
  fs.mkdirSync(deepDir, { recursive: true });

  fs.writeFileSync(path.join(folderPath, "hello.txt"), "root hello from shareengine", "utf8");
  fs.writeFileSync(path.join(deepDir, "notes.json"), '{"phase":2,"verified":true}', "utf8");
  fs.writeFileSync(path.join(deepDir, "empty.txt"), "");
  writeDeterministicSparseFile(
    path.join(folderPath, "large.mp4"),
    6 * 1024 * 1024,
    "LARGE-FOLDER-HEAD",
    "LARGE-FOLDER-TAIL",
  );

  const downloadPromise = receiverPage.waitForEvent("download").catch(() => null);
  try {
    await senderPage.locator('[data-testid^="peer-tile-"]').first().click();
    await senderPage.locator('[data-testid="send-folder-input"]').setInputFiles(folderPath);
    await expect(senderPage.getByText("4 files")).toBeVisible();
    await senderPage.getByRole("button", { name: "Send", exact: true }).click();

    await expect(receiverPage.getByRole("dialog")).toBeVisible();
    await expect(receiverPage.getByText("Incoming folder")).toBeVisible();
    await expect(receiverPage.getByText("4 files")).toBeVisible();
    await receiverPage.getByRole("button", { name: "Accept", exact: true }).click();

    const download = await downloadPromise;
    expect(download).not.toBeNull();
    expect(download!.suggestedFilename()).toBe("se-folder-bundle.zip");
    const zipPath = await download!.path();
    expect(zipPath).toBeTruthy();

    const entries = parseStoreZipEntries(zipPath!);
    expect(entries.size).toBe(4);
    expect(entries.get("se-folder-bundle/hello.txt")?.data.toString("utf8")).toBe(
      "root hello from shareengine",
    );
    expect(entries.get("se-folder-bundle/nested/deep/notes.json")?.data.toString("utf8")).toBe(
      '{"phase":2,"verified":true}',
    );
    expect(entries.get("se-folder-bundle/nested/deep/empty.txt")?.size).toBe(0);
    const large = entries.get("se-folder-bundle/large.mp4");
    expect(large?.size).toBe(6 * 1024 * 1024);
    expect(large?.data.subarray(0, 17).toString("utf8")).toBe("LARGE-FOLDER-HEAD");
    expect(large?.data.subarray(large.size - 17).toString("utf8")).toBe("LARGE-FOLDER-TAIL");

    await expect(senderPage.getByText("✓ BLAKE3 verified")).toBeVisible({ timeout: 30_000 });
    await expect(receiverPage.getByText("✓ BLAKE3 verified")).toBeVisible({ timeout: 30_000 });
  } finally {
    await cleanup();
  }
});

test("packs and verifies 5,000 small files without crash", async () => {
  const { senderPage, receiverPage, filesDir, cleanup } = await openIsolatedPair();
  const packDir = path.join(filesDir, "se-5000-pack");
  fs.mkdirSync(packDir, { recursive: true });

  for (let i = 0; i < 5000; i++) {
    const id = String(i).padStart(4, "0");
    fs.writeFileSync(path.join(packDir, `item-${id}.txt`), `entry-${id}`, "utf8");
  }

  const downloadPromise = receiverPage.waitForEvent("download").catch(() => null);
  try {
    await senderPage.locator('[data-testid^="peer-tile-"]').first().click();
    await senderPage.locator('[data-testid="send-folder-input"]').setInputFiles(packDir);
    await expect(senderPage.getByText("5000 files")).toBeVisible({ timeout: 30_000 });
    await senderPage.getByRole("button", { name: "Send", exact: true }).click();

    await expect(receiverPage.getByRole("dialog")).toBeVisible({ timeout: 30_000 });
    await expect(receiverPage.getByText("5000 files")).toBeVisible();
    await receiverPage.getByRole("button", { name: "Accept", exact: true }).click();

    const download = await downloadPromise;
    expect(download).not.toBeNull();
    expect(download!.suggestedFilename()).toBe("se-5000-pack.zip");
    const zipPath = await download!.path();
    expect(zipPath).toBeTruthy();

    const entries = parseStoreZipEntries(zipPath!);
    expect(entries.size).toBe(5000);
    expect(entries.get("se-5000-pack/item-0000.txt")?.data.toString("utf8")).toBe("entry-0000");
    expect(entries.get("se-5000-pack/item-2500.txt")?.data.toString("utf8")).toBe("entry-2500");
    expect(entries.get("se-5000-pack/item-4999.txt")?.data.toString("utf8")).toBe("entry-4999");

    await expect(receiverPage.getByText("✓ BLAKE3 verified")).toBeVisible({ timeout: 60_000 });
  } finally {
    await cleanup();
  }
});

test("runs Speed Lab probe across 1/2/4/8 PeerConnections and exports JSON report", async () => {
  const { senderPage, cleanup } = await openIsolatedPair();
  try {
    await senderPage.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Speed Lab" }).click();
    await expect(senderPage.getByRole("heading", { name: "Speed Lab" })).toBeVisible();

    await senderPage.getByRole("button", { name: "Run Speed Probe" }).click();
    await expect(senderPage.getByText(/Recommended connections: [1248]/)).toBeVisible({ timeout: 30_000 });
    await expect(senderPage.getByRole("button", { name: "Export JSON" })).toBeVisible();

    const dlPromise = senderPage.waitForEvent("download");
    await senderPage.getByRole("button", { name: "Export JSON" }).click();
    const download = await dlPromise;
    const jsonPath = await download.path();
    expect(jsonPath).toBeTruthy();

    const report = JSON.parse(fs.readFileSync(jsonPath!, "utf8")) as {
      chosenPeerConnections: number;
      probeCapacityBps: number;
      measurements: Array<{ peerConnections: number; goodputBytesPerSec: number }>;
    };
    expect([1, 2, 4, 8]).toContain(report.chosenPeerConnections);
    expect(report.probeCapacityBps).toBeGreaterThan(0);
    expect(report.measurements.length).toBe(4);
    expect(report.measurements.map((m) => m.peerConnections)).toEqual([1, 2, 4, 8]);

    // Verify adaptive compression toggle in Settings
    await senderPage.getByRole("button", { name: "Settings" }).click();
    await expect(senderPage.getByRole("heading", { name: "Settings" })).toBeVisible();
    const compGroup = senderPage.getByRole("group", { name: "Compression mode" });
    await compGroup.getByRole("button", { name: "Off" }).click();
    await expect(compGroup.getByRole("button", { name: "Off" })).toHaveAttribute("aria-pressed", "true");
    await compGroup.getByRole("button", { name: "Auto" }).click();
    await expect(compGroup.getByRole("button", { name: "Auto" })).toHaveAttribute("aria-pressed", "true");
  } finally {
    await cleanup();
  }
});

