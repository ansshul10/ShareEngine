export const DEFAULT_CREDIT_WINDOW_BLOCKS = 16;

export class CreditWindow {
  private available: number;
  private readonly maxWindow: number;
  private closed = false;
  private waiters: Array<(ok: boolean) => void> = [];

  constructor(initialCredits = DEFAULT_CREDIT_WINDOW_BLOCKS, maxWindow = initialCredits) {
    if (initialCredits < 0 || maxWindow < 1) {
      throw new RangeError("Invalid credit window sizing");
    }
    this.available = Math.min(initialCredits, maxWindow);
    this.maxWindow = maxWindow;
  }

  get current(): number {
    return this.available;
  }

  get capacity(): number {
    return this.maxWindow;
  }

  tryConsume(blocks = 1): boolean {
    if (this.closed || blocks <= 0 || this.available < blocks) {
      return false;
    }
    this.available -= blocks;
    return true;
  }

  async acquire(blocks = 1): Promise<boolean> {
    if (blocks <= 0) return true;
    while (!this.closed) {
      if (this.available >= blocks) {
        this.available -= blocks;
        return true;
      }
      const ok = await new Promise<boolean>((resolve) => {
        this.waiters.push(resolve);
      });
      if (!ok) return false;
    }
    return false;
  }

  grant(blocks: number): number {
    if (this.closed || blocks <= 0) return this.available;
    this.available = Math.min(this.maxWindow, this.available + blocks);
    const pending = this.waiters;
    this.waiters = [];
    for (const resolve of pending) resolve(true);
    return this.available;
  }

  close(): void {
    this.closed = true;
    const pending = this.waiters;
    this.waiters = [];
    for (const resolve of pending) resolve(false);
  }
}

