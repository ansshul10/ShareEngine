import { runReceiverLoop, runSenderMatrix, type WebRtcRunResult } from "./engine.js";
import { buildStageACells, buildStageBCells } from "./matrix.js";

declare global {
  interface Window {
    __WEBRTC_LAB_STATUS__?: "idle" | "running" | "done" | "error";
    __WEBRTC_LAB_RESULTS__?: WebRtcRunResult[];
    __WEBRTC_LAB_ERROR__?: string;
  }
}

const statusEl = document.getElementById("status") as HTMLParagraphElement;
const roleLabel = document.getElementById("role-label") as HTMLElement;
const roomInput = document.getElementById("room-input") as HTMLInputElement;
const durationInput = document.getElementById("duration-input") as HTMLInputElement;
const bytesInput = document.getElementById("bytes-input") as HTMLInputElement;
const senderBtn = document.getElementById("btn-sender") as HTMLButtonElement;
const receiverBtn = document.getElementById("btn-receiver") as HTMLButtonElement;
const logEl = document.getElementById("log") as HTMLPreElement;
const resultsBody = document.getElementById("results-body") as HTMLTableSectionElement;

function log(line: string): void {
  logEl.textContent += `${line}\n`;
  logEl.scrollTop = logEl.scrollHeight;
  console.info(`[webrtc-lab] ${line}`);
}

function appendResult(res: WebRtcRunResult): void {
  const tr = document.createElement("tr");
  const cells = [
    String(res.peerConnections),
    String(res.channelsPerPc),
    String(Math.round(res.targetChunkBytes / 1024)),
    String(res.ordered),
    `${Math.round(res.lowThresholdBytes / 1024)}K/${Math.round(res.highWaterBytes / 1024)}K`,
    res.stage === "stage_b_sustained" ? "sustained" : res.useWorker ? "worker" : "main",
    res.connectMs.toFixed(0),
    String(res.hostPairVerified),
    String(res.maxMessageSize),
    res.goodputMbPerS.toFixed(1),
    res.goodputMbps.toFixed(0),
  ];
  for (const val of cells) {
    const td = document.createElement("td");
    td.textContent = val;
    tr.appendChild(td);
  }
  resultsBody.appendChild(tr);
}

export function resultsToCsv(results: WebRtcRunResult[]): string {
  const header =
    "id,stage,peer_connections,channels_per_pc,target_chunk_bytes,effective_payload_bytes,ordered,low_threshold_bytes,high_water_bytes,use_worker,transferable_dc_supported,connect_ms,host_pair_verified,candidate_summary,max_message_size,bytes_transferred,elapsed_ms,goodput_mb_per_s,goodput_mib_per_s,goodput_mbps";
  const rows = results.map(
    (r) =>
      `${r.id},${r.stage},${r.peerConnections},${r.channelsPerPc},${r.targetChunkBytes},${r.effectivePayloadBytes},${r.ordered},${r.lowThresholdBytes},${r.highWaterBytes},${r.useWorker},${r.transferableDcSupported},${r.connectMs.toFixed(3)},${r.hostPairVerified},${r.candidateSummary},${r.maxMessageSize},${r.bytesTransferred},${r.elapsedMs.toFixed(3)},${r.goodputMbPerS.toFixed(3)},${r.goodputMibPerS.toFixed(3)},${r.goodputMbps.toFixed(3)}`,
  );
  return `${header}\n${rows.join("\n")}\n`;
}

function defaultWsUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const override = params.get("ws");
  if (override) return override;
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const wsPort = params.get("wsPort") ?? window.location.port ?? "47890";
  return `${proto}//${window.location.hostname}:${wsPort}/ws`;
}

async function startSender(full = false): Promise<void> {
  window.__WEBRTC_LAB_STATUS__ = "running";
  resultsBody.innerHTML = "";
  logEl.textContent = "";
  roleLabel.textContent = "sender";
  statusEl.textContent = "Running WebRTC matrix...";

  const room = roomInput.value.trim() || "lab";
  const durationMs = Number(durationInput.value) || 1500;
  const minBytes = (Number(bytesInput.value) || 8) * 1024 * 1024;

  try {
    const stageACells = buildStageACells(full);
    const allResults = await runSenderMatrix({
      wsUrl: defaultWsUrl(),
      room,
      stageACells,
      buildStageBCells: full
        ? undefined
        : (stageAResults, transferable) => {
            const sorted = [...stageAResults].sort((a, b) => b.goodputMbPerS - a.goodputMbPerS);
            const topConfigs = sorted.slice(0, 3).map((r) => ({
              peerConnections: r.peerConnections,
              channelsPerPc: r.channelsPerPc,
              targetChunkBytes: r.targetChunkBytes,
              ordered: r.ordered,
            }));
            return buildStageBCells(topConfigs, transferable);
          },
      durationMs,
      minBytes,
      onLog: log,
      onResult: appendResult,
    });

    window.__WEBRTC_LAB_RESULTS__ = allResults;
    window.__WEBRTC_LAB_STATUS__ = "done";
    const peak = [...allResults].sort((a, b) => b.goodputMbPerS - a.goodputMbPerS)[0];
    statusEl.textContent = peak
      ? `Complete. Peak: ${peak.goodputMbPerS.toFixed(1)} MB/s (${peak.id})`
      : "Complete.";

    await fetch("/api/webrtc-results", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename:
          window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost"
            ? "webrtc-loopback"
            : "webrtc-lan",
        json: allResults,
        csv: resultsToCsv(allResults),
      }),
    }).catch(() => {});
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    window.__WEBRTC_LAB_STATUS__ = "error";
    window.__WEBRTC_LAB_ERROR__ = msg;
    statusEl.textContent = `Error: ${msg}`;
    log(`FATAL: ${msg}`);
  }
}

async function startReceiver(): Promise<void> {
  roleLabel.textContent = "receiver";
  statusEl.textContent = "Listening as Receiver...";
  const room = roomInput.value.trim() || "lab";
  await runReceiverLoop({ wsUrl: defaultWsUrl(), room, onLog: log });
}

senderBtn.addEventListener("click", () => {
  void startSender(false);
});
receiverBtn.addEventListener("click", () => {
  void startReceiver();
});

const params = new URLSearchParams(window.location.search);
if (params.has("room")) roomInput.value = params.get("room") ?? "lab";
if (params.has("durationMs")) durationInput.value = params.get("durationMs") ?? "1500";
if (params.has("minMib")) bytesInput.value = params.get("minMib") ?? "8";
statusEl.textContent = `Ready (crossOriginIsolated=${String(window.crossOriginIsolated)})`;

const role = params.get("role");
if (role === "receiver") {
  void startReceiver();
} else if (role === "sender" && params.get("autorun") === "1") {
  void startSender(params.get("full") === "1");
}
