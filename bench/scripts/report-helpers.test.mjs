import { describe, expect, it } from "vitest";
import { renderHorizontalBarSvg, summarizeQuic, summarizeWebRtc } from "./report-helpers.mjs";

describe("Benchmark report aggregation & SVG rendering", () => {
  it("renders valid SVG with target line and bars", () => {
    const svg = renderHorizontalBarSvg({
      title: "Test Throughput",
      unit: "MB/s",
      targetLine: { label: "Target", value: 150 },
      rows: [
        { label: "N=4 C=1", value: 180.4, highlight: true },
        { label: "N=1 C=1", value: 65.2, highlight: false },
      ],
    });
    expect(svg).toContain("<svg");
    expect(svg).toContain("Target (150 MB/s)");
    expect(svg).toContain("180.4 MB/s");
  });

  it("summarizes WebRTC and QUIC benchmark arrays accurately", () => {
    const webrtc = summarizeWebRtc([
      {
        id: "n1",
        stage: "stage_a_matrix",
        peerConnections: 1,
        channelsPerPc: 1,
        targetChunkBytes: 65536,
        ordered: false,
        useWorker: false,
        hostPairVerified: true,
        goodputMbPerS: 90,
      },
      {
        id: "n4",
        stage: "stage_a_matrix",
        peerConnections: 4,
        channelsPerPc: 1,
        targetChunkBytes: 262144,
        ordered: false,
        useWorker: false,
        hostPairVerified: true,
        goodputMbPerS: 210,
      },
      {
        id: "n4-ord",
        stage: "stage_a_matrix",
        peerConnections: 4,
        channelsPerPc: 1,
        targetChunkBytes: 262144,
        ordered: true,
        useWorker: false,
        hostPairVerified: true,
        goodputMbPerS: 175,
      },
    ]);
    expect(webrtc?.peak.id).toBe("n4");
    expect(webrtc?.byPeerConnections).toHaveLength(2);
    expect(webrtc?.allHostVerified).toBe(true);

    const quic = summarizeQuic([
      { transport: "quic", cc: "bbr", streams: 4, pipeline_hash: false, goodput_mb_per_s: 1750, hash_mismatches: 0 },
      { transport: "tcp_tls", cc: "cubic", streams: 4, pipeline_hash: false, goodput_mb_per_s: 1920, hash_mismatches: 0 },
      { transport: "quic", cc: "bbr", streams: 4, pipeline_hash: true, goodput_mb_per_s: 1610, hash_mismatches: 0 },
    ]);
    expect(quic?.bestTcpRaw.goodput_mb_per_s).toBe(1920);
    expect(quic?.bestPipeline.goodput_mb_per_s).toBe(1610);
    expect(quic?.zeroHashMismatches).toBe(true);
  });
});

