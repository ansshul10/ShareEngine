import { describe, expect, it } from "vitest";
import {
  aggregateBroadcastSpeed,
  BoundedBroadcastRing,
  BROADCAST_FAST_CREDIT_CAP,
  BROADCAST_FAST_HIGH_WATER_BYTES,
  BROADCAST_SLOW_CREDIT_CAP,
  BROADCAST_SLOW_HIGH_WATER_BYTES,
  computeBroadcastPeerPacing,
  resolveBroadcastPerPeerConnections,
} from "./broadcast-ring.js";

describe("BoundedBroadcastRing", () => {
  it("keeps RAM bounded and allows fast peers to finish without stalling on slow peers", () => {
    const ring = new BoundedBroadcastRing<Uint8Array>(3);
    ring.registerPeer("fast", 0);
    ring.registerPeer("slow", 0);

    const fastPulled: Array<{ idx: number; source: string }> = [];

    for (let i = 0; i < 6; i++) {
      ring.pushBlock(i, new Uint8Array([i]), `hash-${i}`);
      expect(ring.retainedCount()).toBeLessThanOrEqual(3);

      // Fast peer drains immediately from shared ring memory
      const res = ring.pullNextForPeer("fast");
      expect(res?.source).toBe("ring");
      expect(res?.entry?.payload[0]).toBe(i);
      fastPulled.push({ idx: res!.blockIndex, source: res!.source });
    }

    expect(fastPulled).toHaveLength(6);
    expect(ring.hasPendingForPeer("fast")).toBe(false);

    // Slow peer had 3 early blocks evicted to disk fallback while retaining last 3 in RAM
    const slowResults: Array<{ blockIndex: number; source: string }> = [];
    while (ring.hasPendingForPeer("slow")) {
      const next = ring.pullNextForPeer("slow");
      if (next) slowResults.push({ blockIndex: next.blockIndex, source: next.source });
    }

    expect(slowResults.map((s) => s.blockIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(slowResults.slice(0, 3).every((s) => s.source === "evicted")).toBe(true);
    expect(slowResults.slice(3).every((s) => s.source === "ring")).toBe(true);
  });

  it("drops a stalled/disconnected peer without affecting healthy peers", () => {
    const ring = new BoundedBroadcastRing<Uint8Array>(4);
    ring.registerPeer("healthy", 0);
    ring.registerPeer("stalled", 0);

    ring.pushBlock(0, new Uint8Array([10]), "h0");
    ring.pushBlock(1, new Uint8Array([20]), "h1");

    expect(ring.pullNextForPeer("healthy")?.entry?.payload[0]).toBe(10);
    ring.unregisterPeer("stalled");
    expect(ring.hasPendingForPeer("stalled")).toBe(false);
    expect(ring.pullNextForPeer("healthy")?.entry?.payload[0]).toBe(20);
  });

  it("scales per-peer connections up to 4 while respecting 12-PC total cap", () => {
    expect(resolveBroadcastPerPeerConnections(2)).toBe(4);
    expect(resolveBroadcastPerPeerConnections(3)).toBe(3);
    expect(resolveBroadcastPerPeerConnections(4)).toBe(2);
    expect(resolveBroadcastPerPeerConnections(7)).toBe(1);
  });

  it("paces congested slow peer while fast peer is active and restores full speed on completion", () => {
    const whileBothActive = computeBroadcastPeerPacing([
      { peerId: "laptop", ewmaBps: 30_000_000, nextCursor: 10, waitStalls: 0, done: false, dropped: false },
      { peerId: "phone", ewmaBps: 2_000_000, nextCursor: 2, waitStalls: 2, done: false, dropped: false },
    ]);

    expect(whileBothActive.get("laptop")).toEqual({
      creditCap: BROADCAST_FAST_CREDIT_CAP,
      highWaterBytes: BROADCAST_FAST_HIGH_WATER_BYTES,
      chunkYieldMs: 0,
      paced: false,
    });
    expect(whileBothActive.get("phone")).toEqual({
      creditCap: BROADCAST_SLOW_CREDIT_CAP,
      highWaterBytes: BROADCAST_SLOW_HIGH_WATER_BYTES,
      chunkYieldMs: 4,
      paced: true,
    });

    // Once fast peer finishes, slow peer immediately regains full 16-block window
    const afterFastDone = computeBroadcastPeerPacing([
      { peerId: "laptop", ewmaBps: 30_000_000, nextCursor: 10, waitStalls: 0, done: true, dropped: false },
      { peerId: "phone", ewmaBps: 2_000_000, nextCursor: 3, waitStalls: 2, done: false, dropped: false },
    ]);
    expect(afterFastDone.get("phone")?.creditCap).toBe(BROADCAST_FAST_CREDIT_CAP);
    expect(afterFastDone.get("phone")?.highWaterBytes).toBe(BROADCAST_FAST_HIGH_WATER_BYTES);
    expect(afterFastDone.get("phone")?.paced).toBe(false);
  });

  it("aggregates global broadcast speed as sum of active peers only", () => {
    expect(
      aggregateBroadcastSpeed([
        { status: "transferring", speedBytesPerSec: 25_000_000 },
        { status: "transferring", speedBytesPerSec: 3_000_000 },
        { status: "done", speedBytesPerSec: 10_000_000 },
        { status: "failed", speedBytesPerSec: 5_000_000 },
      ]),
    ).toBe(28_000_000);
  });
});

