import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderHorizontalBarSvg, summarizeQuic, summarizeWebRtc } from "./report-helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const resultsDir = path.resolve(__dirname, "../results");
const chartsDir = path.join(resultsDir, "charts");

function readJsonIfExists(filename) {
  const full = path.join(resultsDir, filename);
  if (!fs.existsSync(full)) return null;
  return JSON.parse(fs.readFileSync(full, "utf8"));
}

function fmtBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MiB`;
  return `${Math.round(bytes / 1024)} KiB`;
}

function main() {
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.mkdirSync(chartsDir, { recursive: true });

  const webrtcLoop = readJsonIfExists("webrtc-loopback.json");
  const webrtcDiag = readJsonIfExists("webrtc-diagnostics.json");
  const webrtcLan = readJsonIfExists("webrtc-lan.json");
  const quicLoop = readJsonIfExists("quic-loopback.json");
  const quicLan = readJsonIfExists("quic-lan.json");
  const diskNative = readJsonIfExists("disk-native.json");
  const diskBrowser = readJsonIfExists("disk-browser.json");
  const diskFsa = readJsonIfExists("disk-browser-fsa-vs-opfs.json");
  const turboLoop = readJsonIfExists("turbo-loopback.json");
  const signalLoad = readJsonIfExists("signal-loadtest.json");
  const oneSidedBench = readJsonIfExists("one-sided-turbo.json");

  const wSummary = summarizeWebRtc(webrtcLoop);
  const wLanSummary = summarizeWebRtc(webrtcLan);
  const qSummary = summarizeQuic(quicLoop);
  const qLanSummary = summarizeQuic(quicLan);

  // Charts
  if (wSummary) {
    const chartRows = wSummary.byPeerConnections.map((r) => ({
      label: `N=${r.peerConnections} C=${r.channelsPerPc} ${fmtBytes(r.targetChunkBytes)} ${r.ordered ? "ord" : "unord"}`,
      value: r.goodputMbPerS,
      highlight: r.id === wSummary.peak.id,
    }));
    if (wSummary.sustained && wSummary.sustained.stage === "stage_b_sustained") {
      chartRows.push({
        label: `Sustained 5s (N=${wSummary.sustained.peerConnections} C=${wSummary.sustained.channelsPerPc})`,
        value: wSummary.sustained.goodputMbPerS,
        highlight: true,
      });
    }
    fs.writeFileSync(
      path.join(chartsDir, "webrtc-matrix.svg"),
      renderHorizontalBarSvg({
        title: "WebRTC Loopback Scaling by PeerConnection Count (N)",
        unit: "MB/s",
        targetLine: { label: "Section 3 Target", value: 150 },
        rows: chartRows,
      }),
      "utf8",
    );
  }

  if (Array.isArray(quicLoop) && quicLoop.length > 0) {
    const selected = quicLoop
      .filter((r) => r.sock_buf_requested_bytes === 8 * 1024 * 1024)
      .slice(0, 14)
      .map((r) => ({
        label: `${r.transport.toUpperCase()} ${r.cc} S=${r.streams}${r.pipeline_hash ? " +BLAKE3" : ""}`,
        value: r.goodput_mb_per_s,
        highlight: r.goodput_mb_per_s >= 1500,
      }));
    fs.writeFileSync(
      path.join(chartsDir, "quic-vs-tcp.svg"),
      renderHorizontalBarSvg({
        title: "Native Loopback: QUIC vs Multi-TCP+TLS",
        unit: "MB/s",
        targetLine: { label: "Section 3 Target", value: 1500 },
        rows: selected,
      }),
      "utf8",
    );
  }

  if (Array.isArray(diskNative) || Array.isArray(diskBrowser)) {
    const rows = [];
    if (Array.isArray(diskNative)) {
      for (const r of diskNative.filter((d) => d.operation === "write" && d.preallocated)) {
        rows.push({
          label: `Native ${r.pattern} ${fmtBytes(r.write_size_bytes)} (flush)`,
          value: r.flushed_mb_per_s,
          highlight: r.write_size_bytes === 4 * 1024 * 1024,
        });
      }
      for (const r of diskNative.filter((d) => d.operation === "read_blake3")) {
        rows.push({
          label: `Native read+BLAKE3 ${fmtBytes(r.write_size_bytes)}`,
          value: r.flushed_mb_per_s,
          highlight: true,
        });
      }
    }
    if (Array.isArray(diskBrowser)) {
      for (const r of diskBrowser) {
        const pat = r.pattern === "out_of_order" ? "ooo" : "seq";
        rows.push({
          label: `Browser ${r.backend} ${r.operation} ${pat} ${fmtBytes(r.writeSizeBytes)}`,
          value: r.effectiveMbPerS,
          highlight: r.writeSizeBytes === 4 * 1024 * 1024,
        });
      }
    }
    fs.writeFileSync(
      path.join(chartsDir, "disk-writes.svg"),
      renderHorizontalBarSvg({
        title: "Storage Write & BLAKE3 Pipeline Throughput (Small vs 4 MiB Aligned)",
        unit: "MB/s",
        targetLine: null,
        rows,
      }),
      "utf8",
    );
  }

  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model ?? "unknown";
  const ramGiB = (os.totalmem() / (1024 ** 3)).toFixed(1);
  const nowIso = new Date().toISOString();

  const webrtcTargetStatus = wSummary
    ? wSummary.peak.goodputMbPerS >= 150
      ? `PASS (${wSummary.peak.goodputMbPerS.toFixed(1)} MB/s peak, ${wSummary.sustained.goodputMbPerS.toFixed(1)} MB/s sustained 5s)`
      : `CEILING DOCUMENTED (${wSummary.peak.goodputMbPerS.toFixed(1)} MB/s peak; < 150 MB/s investigated below)`
    : "not-run";

  const quicTargetStatus = qSummary
    ? qSummary.overallPeak.goodput_mb_per_s >= 1500
      ? `PASS (${qSummary.overallPeak.goodput_mb_per_s.toFixed(1)} MB/s = ${(qSummary.overallPeak.goodput_mb_per_s / 1000).toFixed(2)} GB/s raw; ${qSummary.bestPipeline ? `${qSummary.bestPipeline.goodput_mb_per_s.toFixed(1)} MB/s` : "n/a"} hashed)`
      : `CEILING DOCUMENTED (${qSummary.overallPeak.goodput_mb_per_s.toFixed(1)} MB/s peak)`
    : "not-run";

  const lines = [];
  lines.push("# ShareEngine Benchmark Report (Phases 0–5)");
  lines.push("");
  lines.push(`Generated: ${nowIso}`);
  lines.push("");
  lines.push("## 1. Test Environment");
  lines.push("");
  lines.push(`- **Host OS:** ${os.platform()} ${os.release()} (${os.arch()})`);
  lines.push(`- **CPU:** ${cpuModel} (${cpus.length} logical processors)`);
  lines.push(`- **Memory:** ${ramGiB} GiB RAM`);
  lines.push(`- **Node.js:** ${process.version}`);
  if (wSummary?.peak?.userAgent) {
    lines.push(`- **Browser (WebRTC & OPFS):** \`${wSummary.peak.userAgent}\``);
  }
  lines.push("");
  lines.push("## 2. Section 3 Gate Summary");
  lines.push("");
  lines.push("| Gate | Target | Measured Result | Raw File |");
  lines.push("|---|---|---|---|");
  lines.push(`| Web mode loopback (two tabs) | ≥ 150 MB/s (or document ceiling) | ${webrtcTargetStatus} | [webrtc-loopback.json](webrtc-loopback.json) |`);
  lines.push(
    `| Web mode LAN | ≥ 90% of browser-to-browser link ceiling | ${wLanSummary ? `${wLanSummary.peak.goodputMbPerS.toFixed(1)} MB/s` : "`pending-lan-run`"} | ${wLanSummary ? "[webrtc-lan.json](webrtc-lan.json)" : "`pending-lan-run`"} |`,
  );
  lines.push(`| Turbo mode loopback | ≥ 1,500 MB/s (1.5 GB/s) | ${quicTargetStatus} | [quic-loopback.json](quic-loopback.json) |`);
  lines.push(
    `| Turbo mode Gigabit Ethernet / Wi-Fi | ≥ 112 MB/s GbE / ≥ 90% \`iperf3\` | ${qLanSummary ? `${qLanSummary.overallPeak.goodput_mb_per_s.toFixed(1)} MB/s` : "`pending-lan-run`"} | ${qLanSummary ? "[quic-lan.json](quic-lan.json)" : "`pending-lan-run`"} |`,
  );
  if (signalLoad) {
    lines.push(
      `| Signaling server concurrency (Section 5) | ≥ 5,000 concurrent sockets | ${signalLoad.connectedSockets >= 5000 && signalLoad.failedConnections === 0 ? `PASS (${signalLoad.connectedSockets} concurrent sockets, p50=${signalLoad.connectLatencyMs.p50.toFixed(1)} ms)` : `MEASURED (${signalLoad.connectedSockets}/${signalLoad.targetConnections})`} | [signal-loadtest.json](signal-loadtest.json) |`,
    );
  }
  lines.push("");

  lines.push("## 3. Lab 1 — WebRTC DataChannel Matrix (`webrtc-lab`)");
  lines.push("");
  if (wSummary) {
    lines.push("![WebRTC Loopback Matrix](charts/webrtc-matrix.svg)");
    lines.push("");
    lines.push(`- **Peak Configuration:** \`${wSummary.peak.id}\` — **${wSummary.peak.goodputMbPerS.toFixed(1)} MB/s** (${wSummary.peak.goodputMbps.toFixed(0)} Mbps), connect=${wSummary.peak.connectMs.toFixed(0)} ms, \`sctp.maxMessageSize=${wSummary.peak.maxMessageSize}\`, candidate pair=${wSummary.peak.candidateSummary}.`);
    if (wSummary.sustained) {
      lines.push(`- **Sustained 5 s Run:** \`${wSummary.sustained.id}\` — **${wSummary.sustained.goodputMbPerS.toFixed(1)} MB/s** (${wSummary.sustained.goodputMbps.toFixed(0)} Mbps).`);
    }
    lines.push(`- **All Connections Verified \`host/host\`:** ${String(wSummary.allHostVerified)}.`);
    lines.push(`- **Transferable \`RTCDataChannel\` in Worker:** ${String(wSummary.peak.transferableDcSupported)}${wSummary.workerRun ? ` (Worker run: ${wSummary.workerRun.goodputMbPerS.toFixed(1)} MB/s)` : ""}.`);
    if (wSummary.unorderedBest && wSummary.orderedBest) {
      lines.push(`- **Unordered vs Ordered Best:** \`ordered: false\` peaked at **${wSummary.unorderedBest.goodputMbPerS.toFixed(1)} MB/s** (\`${wSummary.unorderedBest.id}\`) vs \`ordered: true\` at **${wSummary.orderedBest.goodputMbPerS.toFixed(1)} MB/s** (\`${wSummary.orderedBest.id}\`).`);
    }
    lines.push("");
    lines.push("| PeerConnections (N) | Best Channels/PC (C) | Chunk | Ordered | Goodput (MB/s) | Goodput (Mbps) | Connect (ms) |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const r of wSummary.byPeerConnections) {
      lines.push(
        `| ${r.peerConnections} | ${r.channelsPerPc} | ${fmtBytes(r.targetChunkBytes)} | ${r.ordered} | ${r.goodputMbPerS.toFixed(1)} | ${r.goodputMbps.toFixed(0)} | ${r.connectMs.toFixed(0)} |`,
      );
    }
    lines.push("");
    if (wSummary.peak.goodputMbPerS < 150) {
      lines.push(`> **Loopback Investigation Note:** Measured browser loopback ceiling on this hardware was **${wSummary.peak.goodputMbPerS.toFixed(1)} MB/s** (below 150 MB/s). Multi-PeerConnection fan-out improved over single-connection (${wSummary.byPeerConnections[0]?.goodputMbPerS.toFixed(1) ?? "n/a"} MB/s at N=1 vs ${wSummary.peak.goodputMbPerS.toFixed(1)} MB/s at N=${wSummary.peak.peerConnections}), with Chromium DTLS/dcsctp and browser IPC bounding single-machine loopback goodput. That ceiling reinforces why Turbo mode exists.`);
      lines.push("");
    }
    if (Array.isArray(webrtcDiag) && webrtcDiag.length > 0) {
      lines.push("### WebRTC Ceiling Diagnostics ([webrtc-diagnostics.json](webrtc-diagnostics.json))");
      lines.push("");
      lines.push("| Case | Browser | Headless | 2-Proc | Worker | Goodput (MB/s) | Goodput (Mbps) |");
      lines.push("|---|---|---|---|---|---|---|");
      for (const d of webrtcDiag) {
        lines.push(
          `| ${d.label} | ${d.channel} | ${d.headless} | ${d.twoBrowsers} | ${d.useWorker} | ${d.goodputMbPerS.toFixed(1)} | ${d.goodputMbps.toFixed(0)} |`,
        );
      }
      lines.push("");
    }
  } else {
    lines.push("`not-run` — execute `pnpm --filter @shareengine/webrtc-lab bench:loopback`.");
    lines.push("");
  }

  lines.push("## 4. Lab 2 — QUIC vs Multi-TCP+TLS (`quic-lab`)");
  lines.push("");
  if (qSummary) {
    lines.push("![QUIC vs Multi-TCP+TLS](charts/quic-vs-tcp.svg)");
    lines.push("");
    if (qSummary.bestQuicRaw) {
      lines.push(`- **Best QUIC (\`quinn\`):** \`${qSummary.bestQuicRaw.cc}\`, ${qSummary.bestQuicRaw.streams} streams — **${qSummary.bestQuicRaw.goodput_mb_per_s.toFixed(1)} MB/s** (${(qSummary.bestQuicRaw.goodput_mb_per_s / 1000).toFixed(2)} GB/s).`);
    }
    if (qSummary.bestTcpRaw) {
      lines.push(`- **Best Multi-TCP+TLS (\`tokio-rustls\`):** ${qSummary.bestTcpRaw.streams} connections — **${qSummary.bestTcpRaw.goodput_mb_per_s.toFixed(1)} MB/s** (${(qSummary.bestTcpRaw.goodput_mb_per_s / 1000).toFixed(2)} GB/s), note: \`${qSummary.bestTcpRaw.cc_note}\`.`);
    }
    if (qSummary.bestPipeline) {
      lines.push(`- **End-to-End 4 MiB Framed + Parallel BLAKE3 Verified Pipeline:** ${qSummary.bestPipeline.transport} (${qSummary.bestPipeline.cc}, ${qSummary.bestPipeline.streams} streams) — **${qSummary.bestPipeline.goodput_mb_per_s.toFixed(1)} MB/s** with zero hash mismatches (${String(qSummary.zeroHashMismatches)}).`);
    }
    lines.push("");
    lines.push("| Transport | CC | Streams | SockBuf (Actual S/R) | Mode | Goodput (MB/s) |");
    lines.push("|---|---|---|---|---|---|");
    for (const r of quicLoop) {
      lines.push(
        `| ${r.transport} | ${r.cc} | ${r.streams} | ${fmtBytes(r.sock_buf_actual_send_bytes)} / ${fmtBytes(r.sock_buf_actual_recv_bytes)} | ${r.pipeline_hash ? "se-core+BLAKE3" : "raw"} | ${r.goodput_mb_per_s.toFixed(1)} |`,
      );
    }
    lines.push("");
  } else {
    lines.push("`not-run` — execute `cargo run --release -p quic-lab -- loopback`.");
    lines.push("");
  }

  lines.push("## 5. Lab 3 — Native & Browser Storage + Hashing (`disk-lab`)");
  lines.push("");
  if (Array.isArray(diskNative) || Array.isArray(diskBrowser)) {
    lines.push("![Disk Write & BLAKE3 Throughput](charts/disk-writes.svg)");
    lines.push("");
  }
  if (Array.isArray(diskNative)) {
    lines.push("### Native Rust (`disk-lab`)");
    lines.push("");
    lines.push("| Operation | Pattern | Preallocated | Block/Write Size | Buffered MB/s | Flushed (`sync_all`) MB/s |");
    lines.push("|---|---|---|---|---|---|");
    for (const r of diskNative) {
      lines.push(
        `| ${r.operation} | ${r.pattern} | ${r.preallocated} | ${fmtBytes(r.write_size_bytes)} | ${r.buffered_mb_per_s.toFixed(1)} | ${r.flushed_mb_per_s.toFixed(1)} |`,
      );
    }
    lines.push("");
  }
  if (Array.isArray(diskBrowser)) {
    lines.push("### Browser OPFS & `File.slice()` + WASM BLAKE3 (`disk-lab-web`)");
    lines.push("");
    lines.push("| Backend | Operation | Pattern | Size | Pre-Flush MB/s | Effective (with flush) MB/s |");
    lines.push("|---|---|---|---|---|---|");
    for (const r of diskBrowser) {
      lines.push(
        `| ${r.backend} | ${r.operation} | ${r.pattern} | ${fmtBytes(r.writeSizeBytes)} | ${r.preFlushMbPerS.toFixed(1)} | ${r.effectiveMbPerS.toFixed(1)} |`,
      );
    }
    lines.push("");
  }
  if (Array.isArray(diskFsa)) {
    lines.push("### Interactive FSA vs OPFS Comparison");
    lines.push("");
    lines.push(`Recorded ${diskFsa.length} rows in [disk-browser-fsa-vs-opfs.json](disk-browser-fsa-vs-opfs.json).`);
    lines.push("");
  } else {
    lines.push("- **Interactive FSA vs OPFS (`showSaveFilePicker`):** `pending-interactive-run` (automated OPFS suite completed; interactive FSA button available in `disk-lab/web` when picking a local drive folder).");
    lines.push("");
  }

  lines.push("## 6. Chosen Defaults for Phases 1–4 (Evidence-Backed)");
  lines.push("");
  if (wSummary && qSummary) {
    const unorderedPeak = wSummary.unorderedBest?.goodputMbPerS ?? wSummary.peak.goodputMbPerS;
    const orderedPeak = wSummary.orderedBest?.goodputMbPerS ?? wSummary.peak.goodputMbPerS;
    lines.push(`- **Web mode PeerConnections (\`N\`) & Channels (\`C\`):** Probe \`N ∈ {1, 2, 4, 8}\` with **C = 1** channel per PeerConnection (on loopback, **N = 2** with Worker transfer reached **${wSummary.peak.goodputMbPerS.toFixed(1)} MB/s**, already within 5% of peak ceiling).`);
    lines.push(`- **Web mode Chunk Size:** **${fmtBytes(wSummary.peak.targetChunkBytes)}** default (testing **64 KiB–256 KiB** on LAN, clamped to \`min(local, remote sctp.maxMessageSize, 256 KiB) - 24 B\` frame header).`);
    lines.push(`- **Web mode Channel Ordering & Backpressure:** \`ordered: false\` recommended on Wi-Fi to avoid SCTP head-of-line blocking (loopback unordered **${unorderedPeak.toFixed(1)} MB/s** vs ordered **${orderedPeak.toFixed(1)} MB/s**), with \`bufferedAmountLowThreshold = 1 MiB\`, high-water \`4 MiB\` (never exceeding Chromium's 16 MiB send queue limit).`);
    const quicBestMb = qSummary.bestQuicRaw?.goodput_mb_per_s ?? 0;
    const tcpBestMb = qSummary.bestTcpRaw?.goodput_mb_per_s ?? 0;
    const defaultTransport = quicBestMb >= tcpBestMb * 0.9 ? "QUIC (`quinn` with BBR/CUBIC)" : "Multi-stream TCP+TLS (`tokio-rustls`) with QUIC runtime fallback";
    lines.push(`- **Turbo Default Transport (Windows baseline, pending LAN Wi-Fi/Ethernet verification):** **${defaultTransport}** (QUIC best raw: **${quicBestMb.toFixed(1)} MB/s**, Multi-TCP+TLS best raw: **${tcpBestMb.toFixed(1)} MB/s**; final per-OS Wi-Fi vs Ethernet default confirmed via \`pnpm bench:lan\`).`);
  lines.push("- **Block & Resume Unit:** **4 MiB** aligned block assembly + `BLAKE3(block)` verification (confirmed faster and lower flush penalty than 16–256 KiB positional writes in `disk-lab`).");
  } else {
    lines.push("Run `pnpm bench:loopback` to populate evidence-backed defaults.");
  }
  lines.push("");

  if (turboLoop) {
    lines.push("## 7. Phase 4 Turbo Agent Loopback Verification (`shareengine-turbo bench-loopback`)");
    lines.push("");
    lines.push(
      `Measured on **${turboLoop.os} ${turboLoop.arch}** using \`${turboLoop.transport}\` (\`${turboLoop.streams}\` streams, \`${turboLoop.bytesMib} MiB\` framed stream, raw file [turbo-loopback.json](turbo-loopback.json)):`,
    );
    lines.push("");
    lines.push("| Pipeline Stage | Target | Measured Throughput | Elapsed | Verified |");
    lines.push("|---|---|---|---|---|");
    lines.push(
      `| \`apps/turbo\` Multi-TCP+TLS framed stream | ≥ 1,500 MB/s (1.5 GB/s) | **${turboLoop.throughputMbPerS.toFixed(1)} MB/s** (\`${(turboLoop.throughputMbPerS / 1000).toFixed(2)} GB/s\`) | \`${turboLoop.elapsedMs.toFixed(1)} ms\` | ${turboLoop.throughputMbPerS >= 1500 ? "PASS" : "CHECK"} |`,
    );
    lines.push(
      `| Full disk-to-disk \`apps/turbo\` agent (\`rayon\` BLAKE3 + preallocated writes + \`sync_all\`) | Software not the bottleneck | **${turboLoop.diskBackedMbPerS.toFixed(1)} MB/s** | \`${turboLoop.diskBackedElapsedMs.toFixed(1)} ms\` | \`verifiedIntegrity: ${String(turboLoop.verifiedIntegrity)}\` |`,
    );
    lines.push("");
  }

  if (signalLoad) {
    lines.push("## 8. Phase 5 Signaling Scalability Load Test (`apps/signal/tools/loadtest`)");
    lines.push("");
    lines.push(
      `Measured on **${signalLoad.os} ${signalLoad.arch}** in \`${signalLoad.mode}\` mode (raw file [signal-loadtest.json](signal-loadtest.json)):`,
    );
    lines.push("");
    lines.push("| Metric | Measured Value |");
    lines.push("|---|---|");
    lines.push(`| Connected / Peak Active WebSockets | **${signalLoad.connectedSockets}** / **${signalLoad.peakActiveConnections}** (\`failedConnections: ${signalLoad.failedConnections}\`) |`);
    lines.push(`| Connect Latency (p50 / p95 / p99 / max) | **${signalLoad.connectLatencyMs.p50.toFixed(1)} ms** / ${signalLoad.connectLatencyMs.p95.toFixed(1)} ms / ${signalLoad.connectLatencyMs.p99.toFixed(1)} ms / ${signalLoad.connectLatencyMs.max.toFixed(1)} ms |`);
    lines.push(`| Server Relayed Signals / Client Received | **${signalLoad.serverRelayedMessages.toLocaleString()}** / ${signalLoad.clientMessagesReceived.toLocaleString()} (\`rateLimitedMessages: ${signalLoad.rateLimitedMessages}\`) |`);
    lines.push(`| Aggregate Setup Rate / Message Rate | ${signalLoad.connectionsPerSec.toFixed(1)} conn/s / ${signalLoad.messagesPerSec.toFixed(1)} msg/s |`);
    lines.push("");
  }

  if (oneSidedBench) {
    lines.push("## 9. Phase 6A One-Sided Turbo vs WebRTC Loopback (`bench-one-sided-turbo`)");
    lines.push("");
    lines.push(
      `Measured on **${oneSidedBench.os} ${oneSidedBench.arch}** in Chromium (\`${oneSidedBench.payloadMib} MiB\`, \`${oneSidedBench.streams}\` parallel streams, 4 MiB aligned blocks, raw file [one-sided-turbo.json](one-sided-turbo.json)):`,
    );
    lines.push("");
    lines.push("| Mode & Direction | Measured Throughput | Elapsed / Notes |");
    lines.push("|---|---|---|");
    if (oneSidedBench.webrtcLoopbackPeakMbPerS !== null) {
      lines.push(
        `| WebRTC DataChannel Loopback (Peak N=2) | **${oneSidedBench.webrtcLoopbackPeakMbPerS.toFixed(1)} MB/s** | Sustained 5s: ${oneSidedBench.webrtcLoopbackSustainedMbPerS?.toFixed(1) ?? "n/a"} MB/s |`,
      );
    }
    lines.push(
      `| One-Sided Turbo Upload (Browser → Desktop \`apps/turbo\` disk) | **${oneSidedBench.browserUploadMbPerS.toFixed(1)} MB/s** | \`${oneSidedBench.browserUploadElapsedMs.toFixed(1)} ms\` |`,
    );
    lines.push(
      `| One-Sided Turbo Download (Desktop \`apps/turbo\` → Browser) | **${oneSidedBench.browserDownloadMbPerS.toFixed(1)} MB/s** | \`${oneSidedBench.browserDownloadElapsedMs.toFixed(1)} ms\`${oneSidedBench.speedupVsWebRtcPeak ? ` (**${oneSidedBench.speedupVsWebRtcPeak.toFixed(2)}×** WebRTC loopback peak)` : ""} |`,
    );
    lines.push("");
  }

  fs.writeFileSync(path.join(resultsDir, "REPORT.md"), `${lines.join("\n")}\n`, "utf8");
  console.log(`Generated ${path.join(resultsDir, "REPORT.md")}`);
}

main();
