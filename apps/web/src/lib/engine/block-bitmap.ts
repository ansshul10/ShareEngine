export class BlockBitmap {
  readonly totalBlocks: number;
  readonly bytes: Uint8Array;

  constructor(totalBlocks: number, backing?: Uint8Array) {
    if (!Number.isInteger(totalBlocks) || totalBlocks < 0) {
      throw new RangeError(`Invalid totalBlocks: ${totalBlocks}`);
    }
    this.totalBlocks = totalBlocks;
    const byteLen = Math.ceil(totalBlocks / 8);
    if (backing) {
      if (backing.byteLength !== byteLen) {
        throw new RangeError(`Expected bitmap byteLength ${byteLen}, got ${backing.byteLength}`);
      }
      this.bytes = new Uint8Array(backing);
    } else {
      this.bytes = new Uint8Array(byteLen);
    }
  }

  has(blockIndex: number): boolean {
    if (blockIndex < 0 || blockIndex >= this.totalBlocks) return false;
    const byteIdx = blockIndex >>> 3;
    const bitMask = 1 << (blockIndex & 7);
    return ((this.bytes[byteIdx] ?? 0) & bitMask) !== 0;
  }

  mark(blockIndex: number): boolean {
    if (blockIndex < 0 || blockIndex >= this.totalBlocks) {
      throw new RangeError(`Block index out of range: ${blockIndex}`);
    }
    const byteIdx = blockIndex >>> 3;
    const bitMask = 1 << (blockIndex & 7);
    const prev = this.bytes[byteIdx] ?? 0;
    if ((prev & bitMask) !== 0) return false;
    this.bytes[byteIdx] = prev | bitMask;
    return true;
  }

  completedCount(): number {
    let count = 0;
    for (let i = 0; i < this.totalBlocks; i++) {
      if (this.has(i)) count += 1;
    }
    return count;
  }

  isComplete(): boolean {
    return this.completedCount() === this.totalBlocks;
  }

  missingIndices(): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.totalBlocks; i++) {
      if (!this.has(i)) out.push(i);
    }
    return out;
  }

  toBase64(): string {
    let bin = "";
    for (let i = 0; i < this.bytes.length; i++) {
      bin += String.fromCharCode(this.bytes[i] ?? 0);
    }
    return btoa(bin);
  }

  static fromBase64(b64: string, totalBlocks: number): BlockBitmap {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      arr[i] = bin.charCodeAt(i);
    }
    return new BlockBitmap(totalBlocks, arr);
  }
}

