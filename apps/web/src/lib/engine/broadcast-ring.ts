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

