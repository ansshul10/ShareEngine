export interface ProbeStepMeasurement {
  peerConnections: number;
  bytesTransferred: number;
  elapsedMs: number;
  goodputBytesPerSec: number;
}

export const PROBE_STEPS = [1, 2, 4, 8] as const;

/**
 * Selects the smallest `N ∈ {1, 2, 4, 8}` whose goodput is within 5% of peak measured goodput.
 */
export function selectOptimalPeerConnections(measurements: ProbeStepMeasurement[]): {
  chosenN: number;
  probeCapacityBps: number;
} {
  if (measurements.length === 0) {
    return { chosenN: 2, probeCapacityBps: 0 };
  }
  let best = measurements[0]!;
  for (const m of measurements) {
    if (m.goodputBytesPerSec > best.goodputBytesPerSec) {
      best = m;
    }
  }
  const threshold = best.goodputBytesPerSec * 0.95;
  const sortedByN = [...measurements].sort((a, b) => a.peerConnections - b.peerConnections);
  const smallestWithinFivePct = sortedByN.find((m) => m.goodputBytesPerSec >= threshold);
  return {
    chosenN: smallestWithinFivePct?.peerConnections ?? best.peerConnections,
    probeCapacityBps: best.goodputBytesPerSec,
  };
}

/**
 * Tracks 1 s rolling throughput windows and signals a re-probe when goodput falls
 * more than 30% below `max(probeCapacityBps, best1sBps)` continuously for 3 seconds.
 */
export class ThroughputMonitor {
  private windowSamples: Array<{ tMs: number; totalBytes: number }> = [];
  private lowSinceMs: number | null = null;
  best1sBps = 0;

  reset(): void {
    this.windowSamples = [];
    this.lowSinceMs = null;
    this.best1sBps = 0;
  }

  record(
    nowMs: number,
    cumulativeBytes: number,
    probeCapacityBps: number | null,
  ): {
    instant1sBps: number;
    best1sBps: number;
    shouldReprobe: boolean;
  } {
    this.windowSamples.push({ tMs: nowMs, totalBytes: cumulativeBytes });
    while (this.windowSamples.length > 2 && nowMs - this.windowSamples[0]!.tMs > 1000) {
      this.windowSamples.shift();
    }

    let instant1sBps = 0;
    if (this.windowSamples.length >= 2) {
      const first = this.windowSamples[0]!;
      const last = this.windowSamples[this.windowSamples.length - 1]!;
      const dtSec = Math.max((last.tMs - first.tMs) / 1000, 0.05);
      instant1sBps = Math.max(0, (last.totalBytes - first.totalBytes) / dtSec);
      if (instant1sBps > this.best1sBps && dtSec >= 0.4) {
        this.best1sBps = instant1sBps;
      }
    }

    const ref = Math.max(probeCapacityBps ?? 0, this.best1sBps);
    let shouldReprobe = false;
    if (ref > 0 && instant1sBps > 0 && instant1sBps < ref * 0.7) {
      if (this.lowSinceMs === null) {
        this.lowSinceMs = nowMs;
      } else if (nowMs - this.lowSinceMs >= 3000) {
        shouldReprobe = true;
        this.lowSinceMs = nowMs; // debounce repeated triggers
      }
    } else {
      this.lowSinceMs = null;
    }

    return {
      instant1sBps,
      best1sBps: this.best1sBps,
      shouldReprobe,
    };
  }
}

