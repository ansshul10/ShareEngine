export interface BufferedBlockEntry<T = Uint8Array> {
  blockIndex: number;
  payload: T;
  hashHex: string;
}

export interface PeerPullResult<T = Uint8Array> {
  blockIndex: number;
  source: "ring" | "evicted";
  entry?: BufferedBlockEntry<T>;
}

/**
 * Bounded per-peer ring buffer for one-to-many broadcast transfers (Section 6.11).
 * A single producer reads/hashes each 4 MiB block once into up to `capacity` retained slots.
 * Fast receivers read straight from RAM; if a lagging receiver falls more than `capacity`
 * blocks behind the producer head, those slots evict to a disk-reread queue (`evicted`)
 * so the slowest receiver NEVER stalls faster receivers or grows memory unboundedly.
 */
export class BoundedBroadcastRing<T = Uint8Array> {
  readonly capacity: number;
  private readonly slots = new Map<number, BufferedBlockEntry<T>>();
  private readonly peers = new Map<string, { nextCursor: number; evictedQueue: number[] }>();
  private head = -1;
  private ringHits = 0;
  private evictionCount = 0;

  constructor(capacity = 8) {
    if (capacity < 1) throw new Error("Ring buffer capacity must be >= 1");
    this.capacity = capacity;
  }

  registerPeer(peerId: string, startCursor = 0): void {
    this.peers.set(peerId, { nextCursor: startCursor, evictedQueue: [] });
  }

  unregisterPeer(peerId: string): void {
    this.peers.delete(peerId);
  }

  retainedCount(): number {
    return this.slots.size;
  }

  oldestRetainedIndex(): number {
    if (this.head < 0) return 0;
    return Math.max(0, this.head - this.capacity + 1);
  }

  pushBlock(blockIndex: number, payload: T, hashHex: string): void {
    if (blockIndex > this.head) {
      this.head = blockIndex;
    }
    this.slots.set(blockIndex, { blockIndex, payload, hashHex });

    const oldestAllowed = this.oldestRetainedIndex();
    for (const idx of Array.from(this.slots.keys())) {
      if (idx < oldestAllowed) {
        this.slots.delete(idx);
        for (const peerState of this.peers.values()) {
          if (peerState.nextCursor <= idx) {
            peerState.evictedQueue.push(idx);
            peerState.nextCursor = idx + 1;
            this.evictionCount += 1;
          }
        }
      }
    }
  }

  hasPendingForPeer(peerId: string): boolean {
    const p = this.peers.get(peerId);
    if (!p) return false;
    return p.evictedQueue.length > 0 || p.nextCursor <= this.head;
  }

  pullNextForPeer(peerId: string): PeerPullResult<T> | null {
    const p = this.peers.get(peerId);
    if (!p) return null;

    if (p.evictedQueue.length > 0) {
      const idx = p.evictedQueue.shift()!;
      return { blockIndex: idx, source: "evicted" };
    }

    if (p.nextCursor > this.head) {
      return null;
    }

    const idx = p.nextCursor;
    const entry = this.slots.get(idx);
    p.nextCursor += 1;

    if (!entry) {
      this.evictionCount += 1;
      return { blockIndex: idx, source: "evicted" };
    }
    this.ringHits += 1;
    return { blockIndex: idx, source: "ring", entry };
  }

  getStats(): {
    capacity: number;
    retained: number;
    head: number;
    ringHits: number;
    evictions: number;
    peerCount: number;
  } {
    return {
      capacity: this.capacity,
      retained: this.slots.size,
      head: this.head,
      ringHits: this.ringHits,
      evictions: this.evictionCount,
      peerCount: this.peers.size,
    };
  }
}

export const BROADCAST_FAST_HIGH_WATER_BYTES = 4 * 1024 * 1024;
export const BROADCAST_SLOW_HIGH_WATER_BYTES = 768 * 1024;
export const BROADCAST_FAST_CREDIT_CAP = 16;
export const BROADCAST_SLOW_CREDIT_CAP = 3;

export interface BroadcastPacingInput {
  peerId: string;
  ewmaBps: number;
  nextCursor: number;
  waitStalls: number;
  done: boolean;
  dropped: boolean;
}

export interface BroadcastPacingDecision {
  creditCap: number;
  highWaterBytes: number;
  lowThresholdBytes: number;
  chunkYieldMs: number;
  paced: boolean;
}

export function resolveBroadcastLowThreshold(highWaterBytes: number): number {
  return Math.max(64 * 1024, Math.min(1024 * 1024, Math.floor(highWaterBytes / 2)));
}

/**
 * Computes per-peer RTCPeerConnection count for broadcast fan-out,
 * removing the 1-2 PC ceiling while capping total active PCs <= 12.
 */
export function resolveBroadcastPerPeerConnections(
  peerCount: number,
  maxTotalPcs = 12,
  maxPerPeerCap = 4,
): number {
  if (peerCount <= 0) return 1;
  const desired = peerCount <= 2 ? 4 : peerCount === 3 ? 3 : 2;
  const budgetPerPeer = Math.max(1, Math.floor(maxTotalPcs / peerCount));
  return Math.max(1, Math.min(desired, maxPerPeerCap, budgetPerPeer));
}

/**
 * Hotspot airtime-aware pacing: when a fast peer and a congested slow peer are active
 * simultaneously, gently caps the slow peer's inflight credits & buffer high-water mark
 * so it keeps making steady progress without flooding shared Wi-Fi airtime.
 * Immediately restores full 16-block credits once no faster peer is active.
 */
export function computeBroadcastPeerPacing(
  peers: BroadcastPacingInput[],
): Map<string, BroadcastPacingDecision> {
  const result = new Map<string, BroadcastPacingDecision>();
  const active = peers.filter((p) => !p.done && !p.dropped);
  if (active.length === 0) return result;

  const fastestBps = Math.max(0, ...active.map((p) => p.ewmaBps));
  const fastestCursor = Math.max(0, ...active.map((p) => p.nextCursor));

  for (const p of active) {
    const isSignificantlySlower =
      active.length > 1 &&
      ((fastestBps > 0 && p.ewmaBps > 0 && fastestBps >= p.ewmaBps * 3 && p.waitStalls >= 1) ||
        (p.waitStalls >= 3 && p.nextCursor + 2 <= fastestCursor));

    if (isSignificantlySlower) {
      result.set(p.peerId, {
        creditCap: BROADCAST_SLOW_CREDIT_CAP,
        highWaterBytes: BROADCAST_SLOW_HIGH_WATER_BYTES,
        lowThresholdBytes: resolveBroadcastLowThreshold(BROADCAST_SLOW_HIGH_WATER_BYTES),
        chunkYieldMs: 4,
        paced: true,
      });
    } else {
      result.set(p.peerId, {
        creditCap: BROADCAST_FAST_CREDIT_CAP,
        highWaterBytes: BROADCAST_FAST_HIGH_WATER_BYTES,
        lowThresholdBytes: resolveBroadcastLowThreshold(BROADCAST_FAST_HIGH_WATER_BYTES),
        chunkYieldMs: 0,
        paced: false,
      });
    }
  }
  return result;
}

/**
 * Aggregates live broadcast speed as the sum of active recipients' current speeds.
 */
export function aggregateBroadcastSpeed(
  recipients: Array<{ status: string; speedBytesPerSec?: number | null }>,
): number {
  let sum = 0;
  for (const r of recipients) {
    if (r.status === "transferring" || r.status === "accepted" || r.status === "verifying") {
      const s = r.speedBytesPerSec ?? 0;
      if (Number.isFinite(s) && s > 0) sum += s;
    }
  }
  return sum;
}

