import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");
const resultsDir = path.join(rootDir, "bench/results");

const PAYLOAD_MIB = Number(process.env.SE_ONE_SIDED_MIB ?? "256");
const BLOCK_SIZE = 4 * 1024 * 1024;
const STREAMS = 6;

async function startOriginServer() {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><body>ShareEngine Phase 6A Bench</body></html>");
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  const origin = `http://127.0.0.1:${addr.port}`;
  return { srv, origin };
}

async function spawnTurbo(dataDir, origin) {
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
    "OneSidedBenchHost",
    "--port",
    "0",
    "--loopback-port",
    "0",
    "--lan-http",
    "--lan-port",
    "0",
    "--lan-host",
    "127.0.0.1",
    "--allow-origin",
    origin,
    "--auto-approve-origin",
    origin,
  ];
  const proc = fs.existsSync(binPath)
    ? spawn(binPath, args, { cwd: rootDir, stdio: ["ignore", "pipe", "pipe"] })
    : spawn("cargo", ["run", "--release", "-p", "turbo", "--", ...args], {
        cwd: rootDir,
        stdio: ["ignore", "pipe", "pipe"],
      });

  const ready = await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) reject(new Error("Timed out waiting for shareengine-turbo ready"));
    }, 60_000);
    let buf = "";
    proc.stdout?.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (const line of buf.split(/\r?\n/)) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const parsed = JSON.parse(line.trim());
          if (parsed.event === "ready" && !settled) {
            settled = true;
            clearTimeout(timer);
            resolve(parsed);
          }
        } catch {
          // ignore partial line
        }
      }
    });
    proc.once("exit", (code) => {
      if (!settled) reject(new Error(`Turbo exited early: ${String(code)}`));
    });
  });

  return { proc, ready };
}

async function getLoopbackToken(loopbackPort, origin) {
  const res = await fetch(`http://127.0.0.1:${loopbackPort}/v1/session`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ origin, clientName: "bench-one-sided" }),
  });
  if (!res.ok) throw new Error(`POST /v1/session failed: ${res.status}`);
  const data = await res.json();
  return data.token;
}

async function provisionLanSession(loopbackPort, bearerToken, origin, body) {
  const res = await fetch(`http://127.0.0.1:${loopbackPort}/v1/lan/sessions`, {
    method: "POST",
    headers: {
      Origin: origin,
      Authorization: `Bearer ${bearerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`POST /v1/lan/sessions failed (${res.status}): ${await res.text()}`);
  }
  return await res.json();
}

function readWebRtcBaseline() {
  const p = path.join(resultsDir, "webrtc-loopback.json");
  if (!fs.existsSync(p)) return { peakMbPerS: null, sustainedMbPerS: null };
  const raw = JSON.parse(fs.readFileSync(p, "utf8"));
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw.rows) ? raw.rows : [];
  let peak = 0;
  let sustained = null;
  for (const r of rows) {
    if (typeof r.goodputMbPerS === "number") {
      if (r.stage === "stage_b_sustained") sustained = r.goodputMbPerS;
      if (r.goodputMbPerS > peak) peak = r.goodputMbPerS;
    }
  }
  return { peakMbPerS: peak || null, sustainedMbPerS: sustained };
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "se-bench-6a-"));
  const dataDir = path.join(tempDir, "turbo");
  const sourceFile = path.join(tempDir, `bench-${PAYLOAD_MIB}m.bin`);
  const totalBytes = PAYLOAD_MIB * 1024 * 1024;
  const totalBlocks = totalBytes / BLOCK_SIZE;

  const blockPattern = Buffer.allocUnsafe(BLOCK_SIZE);
  for (let i = 0; i < BLOCK_SIZE; i += 4) blockPattern.writeUInt32LE((i * 2654435761) >>> 0, i);
  const fd = fs.openSync(sourceFile, "w");
  for (let b = 0; b < totalBlocks; b++) {
    blockPattern.writeUInt32LE(b, 0);
    fs.writeSync(fd, blockPattern, 0, BLOCK_SIZE, null);
  }
  fs.closeSync(fd);

  const { srv, origin } = await startOriginServer();
  const { proc, ready } = await spawnTurbo(dataDir, origin);
  const browser = await chromium.launch({ channel: "chrome", headless: true });

  try {
    const loopbackToken = await getLoopbackToken(ready.loopbackPort, origin);
    const page = await browser.newPage();
    await page.goto(origin);

    // 1. Browser Upload (Browser -> Desktop Turbo disk via parallel XHR Blob PUT /lan/v1/upload streams)
    const uploadSess = await provisionLanSession(ready.loopbackPort, loopbackToken, origin, {
      direction: "receive",
      rootName: `upload-${PAYLOAD_MIB}m.bin`,
      isFolder: false,
      totalBytes,
      blockSize: BLOCK_SIZE,
      totalBlocks,
      peerDeviceId: "bench-browser-peer",
      peerName: "BenchBrowser",
      files: [{ fileIndex: 0, relativePath: `upload-${PAYLOAD_MIB}m.bin`, size: totalBytes }],
    });

    const uploadBench = await page.evaluate(
      async ({ baseUrl, transferId, token, blocks, blockSize, streams }) => {
        const block = new Uint8Array(blockSize);
        for (let i = 0; i < block.length; i += 4096) block[i] = (i >>> 12) & 0xff;
        const blob = new Blob([block]);
        let nextIdx = 0;
        const t0 = performance.now();
        async function worker() {
          while (true) {
            const idx = nextIdx++;
            if (idx >= blocks) return;
            while (true) {
              const status = await new Promise((resolve, reject) => {
                const xhr = new globalThis.XMLHttpRequest();
                xhr.open("PUT", `${baseUrl}/lan/v1/upload/${transferId}`, true);
                xhr.setRequestHeader("Authorization", `Bearer ${token}`);
                xhr.setRequestHeader("X-Block-Index", String(idx));
                xhr.onload = () => resolve(xhr.status);
                xhr.onerror = () => reject(new Error(`PUT block ${idx} network error`));
                xhr.send(blob);
              });
              if (status === 429) {
                await new Promise((r) => setTimeout(r, 15));
                continue;
              }
              if (status < 200 || status >= 300) throw new Error(`PUT block ${idx} failed: ${status}`);
              break;
            }
          }
        }
        await Promise.all(Array.from({ length: streams }, () => worker()));
        const fin = await fetch(`${baseUrl}/lan/v1/finalize/${transferId}`, {
          method: "POST",
          mode: "cors",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        if (!fin.ok) throw new Error(`finalize upload failed: ${fin.status}`);
        const elapsedMs = Math.max(1, performance.now() - t0);
        return { elapsedMs };
      },
      {
        baseUrl: ready.lanHttps.baseUrl,
        transferId: uploadSess.transferId,
        token: uploadSess.token,
        blocks: totalBlocks,
        blockSize: BLOCK_SIZE,
        streams: STREAMS,
      },
    );

    // 2. Browser Download (Desktop Turbo disk -> Browser via parallel XHR Range GET streams)
    const downloadSess = await provisionLanSession(ready.loopbackPort, loopbackToken, origin, {
      direction: "send",
      pickMode: "paths",
      paths: [sourceFile],
      peerDeviceId: "bench-browser-peer",
      peerName: "BenchBrowser",
    });

    const downloadBench = await page.evaluate(
      async ({ baseUrl, transferId, token, blocks, blockSize, totalBytes: total, streams }) => {
        let nextIdx = 0;
        let received = 0;
        const t0 = performance.now();
        async function worker() {
          while (true) {
            const idx = nextIdx++;
            if (idx >= blocks) return;
            const start = idx * blockSize;
            const end = Math.min(total - 1, start + blockSize - 1);
            const buf = await new Promise((resolve, reject) => {
              const xhr = new globalThis.XMLHttpRequest();
              xhr.open("GET", `${baseUrl}/lan/v1/download/${transferId}/0`, true);
              xhr.responseType = "arraybuffer";
              xhr.setRequestHeader("Authorization", `Bearer ${token}`);
              xhr.setRequestHeader("Range", `bytes=${start}-${end}`);
              xhr.onload = () => {
                if (xhr.status < 200 || xhr.status >= 300) {
                  reject(new Error(`GET block ${idx} failed: ${xhr.status}`));
                  return;
                }
                resolve(xhr.response);
              };
              xhr.onerror = () => reject(new Error(`GET block ${idx} network error`));
              xhr.send();
            });
            received += buf.byteLength;
          }
        }
        await Promise.all(Array.from({ length: streams }, () => worker()));
        await fetch(`${baseUrl}/lan/v1/finalize/${transferId}`, {
          method: "POST",
          mode: "cors",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        const elapsedMs = Math.max(1, performance.now() - t0);
        return { elapsedMs, received };
      },
      {
        baseUrl: ready.lanHttps.baseUrl,
        transferId: downloadSess.transferId,
        token: downloadSess.token,
        blocks: totalBlocks,
        blockSize: BLOCK_SIZE,
        totalBytes,
        streams: STREAMS,
      },
    );

    const totalMb = totalBytes / 1_000_000;
    const uploadMbPerS = totalMb / (uploadBench.elapsedMs / 1000);
    const downloadMbPerS = totalMb / (downloadBench.elapsedMs / 1000);
    const webrtc = readWebRtcBaseline();

    const record = {
      generatedAt: new Date().toISOString(),
      os: os.platform(),
      arch: os.arch(),
      browser: browser.version(),
      payloadMib: PAYLOAD_MIB,
      totalBytes,
      blockSizeBytes: BLOCK_SIZE,
      streams: STREAMS,
      webrtcLoopbackPeakMbPerS: webrtc.peakMbPerS,
      webrtcLoopbackSustainedMbPerS: webrtc.sustainedMbPerS,
      browserUploadMbPerS: Number(uploadMbPerS.toFixed(1)),
      browserUploadElapsedMs: Number(uploadBench.elapsedMs.toFixed(1)),
      browserDownloadMbPerS: Number(downloadMbPerS.toFixed(1)),
      browserDownloadElapsedMs: Number(downloadBench.elapsedMs.toFixed(1)),
      speedupVsWebRtcPeak:
        webrtc.peakMbPerS ? Number((downloadMbPerS / webrtc.peakMbPerS).toFixed(2)) : null,
      id: crypto.randomUUID(),
    };

    fs.mkdirSync(resultsDir, { recursive: true });
    fs.writeFileSync(
      path.join(resultsDir, "one-sided-turbo.json"),
      `${JSON.stringify(record, null, 2)}\n`,
      "utf8",
    );
    console.log("Saved bench/results/one-sided-turbo.json:", record);
  } finally {
    await browser.close();
    proc.kill();
    srv.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // ignore transient lock
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
