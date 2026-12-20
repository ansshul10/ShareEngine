import { describe, expect, it } from "vitest";
import { selectOptimalPeerConnections, ThroughputMonitor } from "./probe.js";

describe("Speed probe selection & re-probe monitor", () => {
  it("chooses the smallest N within 5% of peak measured goodput", () => {
    const picked = selectOptimalPeerConnections([
      { peerConnections: 1, bytesTransferred: 10e6, elapsedMs: 400, goodputBytesPerSec: 25_000_000 },
      { peerConnections: 2, bytesTransferred: 24e6, elapsedMs: 400, goodputBytesPerSec: 60_000_000 },
      { peerConnections: 4, bytesTransferred: 25e6, elapsedMs: 400, goodputBytesPerSec: 62_500_000 },
      { peerConnections: 8, bytesTransferred: 24.8e6, elapsedMs: 400, goodputBytesPerSec: 62_000_000 },
    ]);
    // 60 MB/s is within 5% of 62.5 MB/s (59.375 MB/s), so N=2 wins over N=4
    expect(picked.chosenN).toBe(2);
    expect(picked.probeCapacityBps).toBe(62_500_000);
  });

  it("triggers re-probe only after >30% drop sustained for 3 seconds", () => {
    const mon = new ThroughputMonitor();
    mon.record(0, 0, 100_000_000);
    mon.record(1000, 100_000_000, 100_000_000);

    // Drop to 60 MB/s (< 70 MB/s threshold) at t=1500 -> should not fire immediately
    let res = mon.record(2500, 160_000_000, 100_000_000);
    expect(res.shouldReprobe).toBe(false);

    res = mon.record(4500, 280_000_000, 100_000_000);
    expect(res.shouldReprobe).toBe(false);

    res = mon.record(5600, 346_000_000, 100_000_000);
    expect(res.shouldReprobe).toBe(true);
  });
});

