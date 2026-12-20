export interface ManifestEntryWire {
  index: number;
  relativePath: string;
  size: number;
  mtimeMs: number;
  mime: string;
  packed: boolean;
  packIndex?: number;
  packOffset?: number;
}

export type CtrlChannelMessage =
  | { t: "recv-ready"; initialCredit: number }
  | {
      t: "manifest";
      transferId: number;
      isFolder: boolean;
      rootName: string;
      totalBytes: number;
      blockSize: number;
      totalBlocks: number;
      entriesChunkIndex: number;
      entriesChunkTotal: number;
      entries: ManifestEntryWire[];
      packTotalBytes?: number[];
    }
  | { t: "have"; bitmapBase64: string; totalBlocks: number; firstBlockHash: string; lastBlockHash: string }
  | { t: "credit"; grant: number }
  | { t: "blockHash"; blockIndex: number; hashHex: string }
  | { t: "compression"; enabled: boolean; reason: string; ratio?: number }
  | { t: "probe-step-done"; stepN: number }
  | { t: "probe-step-ack"; stepN: number; bytesReceived: number; elapsedMs: number }
  | { t: "probe-complete" }
  | { t: "probeResult"; probeCapacityBps: number; chosenN: number }
  | { t: "pause" }
  | { t: "resume" }
  | { t: "send-finished"; rootHashHex: string }
  | { t: "recv-ack"; totalBytes: number; rootHashHex: string }
  | { t: "telemetry"; writeBacklogBlocks: number; cpuBusyRatio: number }
  | { t: "error"; message: string };

export function parseCtrlMessage(raw: string): CtrlChannelMessage | null {
  try {
    const obj = JSON.parse(raw) as Partial<CtrlChannelMessage>;
    if (!obj || typeof obj.t !== "string") return null;
    return obj as CtrlChannelMessage;
  } catch {
    return null;
  }
}

