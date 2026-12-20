import { chromium } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { startSignalServer } from "./signal-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");
const resultsDir = path.resolve(pkgDir, "../results");

function resultsToCsv(results) {
  const header =
    "id,stage,peer_connections,channels_per_pc,target_chunk_bytes,effective_payload_bytes,ordered,low_threshold_bytes,high_water_bytes,use_worker,transferable_dc_supported,connect_ms,host_pair_verified,candidate_summary,max_message_size,bytes_transferred,elapsed_ms,goodput_mb_per_s,goodput_mib_per_s,goodput_mbps";
  const rows = results.map(
    (r) =>
      `${r.id},${r.stage},${r.peerConnections},${r.channelsPerPc},${r.targetChunkBytes},${r.effectivePayloadBytes},${r.ordered},${r.lowThresholdBytes},${r.highWaterBytes},${r.useWorker},${r.transferableDcSupported},${r.connectMs.toFixed(3)},${r.hostPairVerified},${r.candidateSummary},${r.maxMessageSize},${r.bytesTransferred},${r.elapsedMs.toFixed(3)},${r.goodputMbPerS.toFixed(3)},${r.goodputMibPerS.toFixed(3)},${r.goodputMbps.toFixed(3)}`,
  );
  return `${header}\n${rows.join("\n")}\n`;
}

async function main() {
  const vitePort = 4173;
  const signal = await startSignalServer(47890);
  const durationMs = process.env.SE_WEBRTC_DURATION_MS ?? "1500";
  const minMib = process.env.SE_WEBRTC_MIN_MIB ?? "8";
  const fullFlag = process.argv.includes("--full") ? "&full=1" : "";

  const server = await createServer({
    root: pkgDir,
    configFile: path.join(pkgDir, "vite.config.ts"),
    server: { port: vitePort, strictPort: true, host: "127.0.0.1" },
  });
  await server.listen();

  try {
    const browser = await chromium.launch({
      channel: "chrome",
      headless: true,
      args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
    });

    const recvContext = await browser.newContext();
    const sendContext = await browser.newContext();
    const receiverPage = await recvContext.newPage();
    const senderPage = await sendContext.newPage();

    senderPage.on("console", (msg) => {
      if (msg.type() === "error") {
        console.error(`[sender console.error] ${msg.text()}`);
      } else if (msg.text().startsWith("[webrtc-lab]")) {
        console.log(msg.text());
      }
    });
    receiverPage.on("console", (msg) => {
      if (msg.type() === "error") {
        console.error(`[receiver console.error] ${msg.text()}`);
      }
    });

    await receiverPage.goto(
      `http://127.0.0.1:${vitePort}/?role=receiver&room=loopback&wsPort=${signal.port}`,
    );
    await senderPage.goto(
      `http://127.0.0.1:${vitePort}/?role=sender&autorun=1&room=loopback&wsPort=${signal.port}&durationMs=${durationMs}&minMib=${minMib}${fullFlag}`,
    );

    await senderPage.waitForFunction(
      () => globalThis.__WEBRTC_LAB_STATUS__ === "done" || globalThis.__WEBRTC_LAB_STATUS__ === "error",
      undefined,
      { timeout: 600000 },
    );

    const payload = await senderPage.evaluate(() => ({
      status: globalThis.__WEBRTC_LAB_STATUS__,
      error: globalThis.__WEBRTC_LAB_ERROR__,
      results: globalThis.__WEBRTC_LAB_RESULTS__,
    }));

    await browser.close();

    if (payload.status !== "done" || !Array.isArray(payload.results)) {
      throw new Error(`webrtc-lab loopback failed: ${payload.error ?? "unknown error"}`);
    }

    fs.mkdirSync(resultsDir, { recursive: true });
    fs.writeFileSync(
      path.join(resultsDir, "webrtc-loopback.json"),
      JSON.stringify(payload.results, null, 2),
      "utf8",
    );
    fs.writeFileSync(
      path.join(resultsDir, "webrtc-loopback.csv"),
      resultsToCsv(payload.results),
      "utf8",
    );

    const peak = [...payload.results].sort((a, b) => b.goodputMbPerS - a.goodputMbPerS)[0];
    console.log(
      `Saved ${payload.results.length} WebRTC loopback runs. Peak: ${peak ? `${peak.goodputMbPerS.toFixed(1)} MB/s (${peak.id})` : "none"}`,
    );
  } finally {
    await server.close();
    await signal.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
