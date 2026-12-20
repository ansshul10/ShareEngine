import type { ManifestEntryWire } from "./control.js";

const MAX_OPEN_WRITABLES = 8;

/**
 * Serialized directory tree writer backed by `FileSystemDirectoryHandle` (`showDirectoryPicker`),
 * using bounded open writable streams so tens of thousands of files never exhaust OS handles.
 */
export class DirectoryTreeWriter {
  private readonly rootDir: FileSystemDirectoryHandle;
  private readonly entriesByIndex = new Map<number, ManifestEntryWire>();
  private readonly dirCache = new Map<string, FileSystemDirectoryHandle>();
  private readonly openStreams = new Map<number, FileSystemWritableFileStream>();
  private readonly onError: (err: Error) => void;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    rootDir: FileSystemDirectoryHandle,
    entries: ManifestEntryWire[],
    onError: (err: Error) => void = () => {},
  ) {
    this.rootDir = rootDir;
    this.onError = onError;
    this.dirCache.set("", rootDir);
    for (const e of entries) {
      this.entriesByIndex.set(e.index, e);
    }
  }

  private async ensureParentDir(relativePath: string): Promise<{ dir: FileSystemDirectoryHandle; name: string }> {
    const parts = relativePath.split("/").filter(Boolean);
    const name = parts.pop() ?? "file";
    const dirKey = parts.join("/");
    const cached = this.dirCache.get(dirKey);
    if (cached) return { dir: cached, name };

    let cur = this.rootDir;
    let accum = "";
    for (const seg of parts) {
      accum = accum ? `${accum}/${seg}` : seg;
      let next = this.dirCache.get(accum);
      if (!next) {
        next = await cur.getDirectoryHandle(seg, { create: true });
        this.dirCache.set(accum, next);
      }
      cur = next;
    }
    return { dir: cur, name };
  }

  private async getWritable(entryIndex: number): Promise<FileSystemWritableFileStream> {
    const existing = this.openStreams.get(entryIndex);
    if (existing) {
      // Refresh LRU insertion order
      this.openStreams.delete(entryIndex);
      this.openStreams.set(entryIndex, existing);
      return existing;
    }

    if (this.openStreams.size >= MAX_OPEN_WRITABLES) {
      const oldestKey = this.openStreams.keys().next().value;
      if (typeof oldestKey === "number") {
        const oldest = this.openStreams.get(oldestKey);
        this.openStreams.delete(oldestKey);
        await oldest?.close().catch(() => {});
      }
    }

    const entry = this.entriesByIndex.get(entryIndex);
    if (!entry) throw new Error(`Unknown manifest entry index ${entryIndex}`);
    const { dir, name } = await this.ensureParentDir(entry.relativePath);
    const fh = await dir.getFileHandle(name, { create: true });
    const writable = await fh.createWritable({ keepExistingData: true });
    this.openStreams.set(entryIndex, writable);
    return writable;
  }

  enqueueChunk(
    entryIndex: number,
    offsetInFile: number,
    data: ArrayBuffer,
    finalChunk: boolean,
    onBlockAck?: () => void,
  ): void {
    this.queue = this.queue
      .then(async () => {
        const writable = await this.getWritable(entryIndex);
        if (data.byteLength > 0) {
          await writable.write({
            type: "write",
            position: offsetInFile,
            data: new Uint8Array(data),
          });
        }
        if (finalChunk) {
          this.openStreams.delete(entryIndex);
          await writable.close();
        }
        onBlockAck?.();
      })
      .catch((err) => {
        this.onError(err instanceof Error ? err : new Error(String(err)));
      });
  }

  enqueueBarrier(onReady: () => void): void {
    this.queue = this.queue.then(() => {
      onReady();
    });
  }

  async flushAndCloseAll(): Promise<void> {
    await this.queue;
    for (const [, ws] of this.openStreams) {
      await ws.close().catch(() => {});
    }
    this.openStreams.clear();
  }

  async abortAll(): Promise<void> {
    for (const [, ws] of this.openStreams) {
      await ws.abort().catch(() => {});
    }
    this.openStreams.clear();
  }
}
