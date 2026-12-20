import { chromium } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { startSignalServer } from "./signal-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");
const resultsDir = path.resolve(pkgDir, "../results");

async function runDiagCase({ label, channel, headless, twoBrowsers, separateContexts, n, c, chunkKiB, loKiB, hiKiB, useWorker }) {
  const signal = await startSignalServer(0);
  const server = await createServer({
    root: pkgDir,
    configFile: path.join(pkgDir, "vite.config.ts"),
    server: { port: 0, host: "127.0.0.1" },
  });
  await server.listen();
  const vitePort = server.httpServer.address().port;

  const b1 = await chromium.launch({
    channel,
    headless,
    args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
  });
  const b2 = twoBrowsers
    ? await chromium.launch({
        channel,
        headless,
        args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
      })
    : b1;

  try {
    const c1 = await b1.newContext();
    const c2 = twoBrowsers ? await b2.newContext() : separateContexts ? await b1.newContext() : c1;
    const recvPage = await c1.newPage();
    const sendPage = await c2.newPage();

    await recvPage.goto(`http://127.0.0.1:${vitePort}/?role=receiver&room=diag&wsPort=${signal.port}`);
    await sendPage.goto(`http://127.0.0.1:${vitePort}/?role=sender&room=diag&wsPort=${signal.port}`);

    const out = await sendPage.evaluate(
      async ({ wsUrl, n, c, chunkKiB, loKiB, hiKiB, useWorker }) => {
        const mod = await import("/src/engine.ts");
        const res = await mod.runSenderMatrix({
          wsUrl,
          room: "diag",
          stageACells: [
            {
              id: "diag",
              stage: "stage_a_matrix",
              peerConnections: n,
              channelsPerPc: c,
              targetChunkBytes: chunkKiB * 1024,
              ordered: false,
              lowThresholdBytes: loKiB * 1024,
              highWaterBytes: hiKiB * 1024,
              useWorker,
            },
          ],
          durationMs: 2500,
          minBytes: 8 * 1024 * 1024,
          onLog: () => {},
          onResult: () => {},
        });
        return res[0];
      },
      { wsUrl: `ws://127.0.0.1:${signal.port}/ws`, n, c, chunkKiB, loKiB, hiKiB, useWorker },
    );

    const row = {
      label,
      channel,
      headless,
      twoBrowsers,
      separateContexts,
      peerConnections: n,
      channelsPerPc: c,
      chunkKiB,
      lowKiB: loKiB,
      highKiB: hiKiB,
      useWorker,
      goodputMbPerS: out.goodputMbPerS,
      goodputMbps: out.goodputMbps,
      hostPairVerified: out.hostPairVerified,
      candidateSummary: out.candidateSummary,
      bytesTransferred: out.bytesTransferred,
      elapsedMs: out.elapsedMs,
      userAgent: out.userAgent,
    };
    console.log(`${label.padEnd(44)} -> ${row.goodputMbPerS.toFixed(1).padStart(6)} MB/s (${row.goodputMbps.toFixed(0).padStart(4)} Mbps) host=${row.hostPairVerified} cand=${row.candidateSummary}`);
    return row;
  } finally {
    await b1.close();
    if (b2 !== b1) await b2.close();
    await server.close();
    await signal.close();
  }
}

async function main() {
  const cases = [
    { label: "chrome-headless-same-ctx-n1", channel: "chrome", headless: true, twoBrowsers: false, separateContexts: false, n: 1, c: 1, chunkKiB: 256, loKiB: 1024, hiKiB: 4096, useWorker: false },
    { label: "chrome-headless-sep-ctx-n4", channel: "chrome", headless: true, twoBrowsers: false, separateContexts: true, n: 4, c: 1, chunkKiB: 256, loKiB: 1024, hiKiB: 4096, useWorker: false },
    { label: "chrome-headless-2proc-n4", channel: "chrome", headless: true, twoBrowsers: true, separateContexts: true, n: 4, c: 1, chunkKiB: 256, loKiB: 1024, hiKiB: 4096, useWorker: false },
    { label: "chrome-headless-worker-n4", channel: "chrome", headless: true, twoBrowsers: false, separateContexts: true, n: 4, c: 1, chunkKiB: 256, loKiB: 1024, hiKiB: 4096, useWorker: true },
    { label: "chrome-headed-sep-ctx-n4", channel: "chrome", headless: false, twoBrowsers: false, separateContexts: true, n: 4, c: 1, chunkKiB: 256, loKiB: 1024, hiKiB: 4096, useWorker: false },
    { label: "msedge-headless-sep-ctx-n4", channel: "msedge", headless: true, twoBrowsers: false, separateContexts: true, n: 4, c: 1, chunkKiB: 256, loKiB: 1024, hiKiB: 4096, useWorker: false },
  ];

  const rows = [];
  for (const c of cases) {
    rows.push(await runDiagCase(c));
  }

  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(path.join(resultsDir, "webrtc-diagnostics.json"), JSON.stringify(rows, null, 2), "utf8");
  console.log(`Saved ${rows.length} WebRTC diagnostic rows to ${path.join(resultsDir, "webrtc-diagnostics.json")}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

