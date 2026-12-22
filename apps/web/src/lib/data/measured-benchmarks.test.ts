import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MEASURED_BENCHMARKS } from "./measured-benchmarks.js";

function repoRoot(): string {
  return path.resolve(import.meta.dirname, "../../../../../");
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

describe("MEASURED_BENCHMARKS integrity against /bench/results/", () => {
  it("matches saved Phase 0–5 benchmark files without invented values", () => {
    const root = repoRoot();
    const reportMd = fs.readFileSync(path.join(root, "bench/results/REPORT.md"), "utf8");
    const turboJson = JSON.parse(
      fs.readFileSync(path.join(root, "bench/results/turbo-loopback.json"), "utf8"),
    ) as { throughputMbPerS: number; diskBackedMbPerS: number; verifiedIntegrity: boolean };
    const oneSidedJson = JSON.parse(
      fs.readFileSync(path.join(root, "bench/results/one-sided-turbo.json"), "utf8"),
    ) as { browserUploadMbPerS: number; browserDownloadMbPerS: number };
    const signalJson = JSON.parse(
      fs.readFileSync(path.join(root, "bench/results/signal-loadtest.json"), "utf8"),
    ) as {
      connectedSockets: number;
      failedConnections: number;
      serverRelayedMessages: number;
      connectLatencyMs: { p50: number };
    };

    expect(reportMd).toContain(`**${MEASURED_BENCHMARKS.webrtcLoopbackPeakMbPerS.toFixed(1)} MB/s**`);
    expect(reportMd).toContain(`| 1 | 4 | 64 KiB | true | ${MEASURED_BENCHMARKS.webrtcLoopbackSinglePcMbPerS.toFixed(1)} |`);
    expect(reportMd).toContain(`**${MEASURED_BENCHMARKS.webrtcLoopbackSustainedMbPerS.toFixed(1)} MB/s**`);
    expect(reportMd).toContain(`| opfs | write | out_of_order | 64 KiB | ${MEASURED_BENCHMARKS.opfs64KibOooMbPerS.toFixed(1)} |`);
    expect(reportMd).toContain(`| opfs | write | out_of_order | 4 MiB | ${MEASURED_BENCHMARKS.opfs4MibOooMbPerS.toFixed(1)} |`);
    expect(reportMd).toContain(`| opfs | write | sequential | 4 MiB | ${MEASURED_BENCHMARKS.opfs4MibSeqMbPerS.toFixed(1)} |`);
    expect(reportMd).toContain(`| file_slice | read_blake3 | sequential | 4 MiB | ${MEASURED_BENCHMARKS.fileSliceBlake34MibMbPerS.toFixed(1)} |`);
    expect(reportMd).toContain(`**${MEASURED_BENCHMARKS.quicLoopbackRawMbPerS.toFixed(1)} MB/s**`);
    expect(reportMd).toContain(`**${MEASURED_BENCHMARKS.multiTcpLoopbackRawMbPerS.toFixed(1)} MB/s**`);
    expect(reportMd).toContain(`**${MEASURED_BENCHMARKS.multiTcpLoopbackHashedMbPerS.toFixed(1)} MB/s**`);

    expect(turboJson.verifiedIntegrity).toBe(true);
    expect(MEASURED_BENCHMARKS.turboAgentRawMbPerS).toBe(round1(turboJson.throughputMbPerS));
    expect(MEASURED_BENCHMARKS.turboAgentDiskBlake3MbPerS).toBe(round1(turboJson.diskBackedMbPerS));
    expect(MEASURED_BENCHMARKS.oneSidedUploadMbPerS).toBe(round1(oneSidedJson.browserUploadMbPerS));
    expect(MEASURED_BENCHMARKS.oneSidedDownloadMbPerS).toBe(round1(oneSidedJson.browserDownloadMbPerS));

    expect(signalJson.failedConnections).toBe(0);
    expect(MEASURED_BENCHMARKS.signalConcurrentSockets).toBe(signalJson.connectedSockets);
    expect(MEASURED_BENCHMARKS.signalRelayedMessages).toBe(signalJson.serverRelayedMessages);
    expect(MEASURED_BENCHMARKS.signalP50ConnectMs).toBe(round1(signalJson.connectLatencyMs.p50));
  });
});

