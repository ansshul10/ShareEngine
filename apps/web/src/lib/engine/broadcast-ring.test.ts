import { describe, expect, it } from "vitest";
import { BoundedBroadcastRing } from "./broadcast-ring.js";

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
});

