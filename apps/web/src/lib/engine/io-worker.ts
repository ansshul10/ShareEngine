import { BlockBitmap } from "./block-bitmap.js";
import {
  BROADCAST_FAST_HIGH_WATER_BYTES,
  BoundedBroadcastRing,
  computeBroadcastPeerPacing,
  resolveBroadcastLowThreshold,
} from "./broadcast-ring.js";
import {
  COMPRESSION_MAX_LINK_BYTES_PER_SEC,
  evaluateCompressionSample,
  getZstdCodec,
  shouldSkipCompressionByName,
  type CompressionSetting,
  type ZstdCodec,
} from "./compression.js";
import { CreditWindow, DEFAULT_CREDIT_WINDOW_BLOCKS } from "./credit-window.js";
import type { ManifestEntryWire } from "./control.js";
import {
  decodeFrameHeader,
  DEFAULT_BLOCK_SIZE,
  encodeFrameHeaderInto,
  FRAME_FLAG_EOF,
  FRAME_FLAG_PROBE,
  FRAME_HEADER_LEN,
  FrameType,
} from "./frame.js";
import { LazyBlake3Pool } from "./hash-pool.js";
import {
  PackUnpackStream,
  readPackSlice,
  SMALL_FILE_THRESHOLD,
  type VirtualPack,
} from "./pack.js";
import { ThroughputMonitor } from "./probe.js";
import { Zip64Writer } from "./zip64.js";

const HIGH_WATER_BYTES = 4 * 1024 * 1024;
const LOW_THRESHOLD_BYTES = 1 * 1024 * 1024;
const MAX_INFLIGHT_OPFS_WRITES = 8; // <= 32 MiB buffered OPFS offload ceiling

export interface SendBundleFileInput {
  index: number;
  file: File;
  relativePath: string;
  size: number;
  mtimeMs: number;
  mime: string;
}

type WorkerCommand =
  | { type: "attach-channels"; role: "sender" | "receiver"; channels: RTCDataChannel[] }
  | { type: "attach-channel"; role: "sender" | "receiver"; channel: RTCDataChannel; expectedCount: number }
  | { type: "attach-opfs-port"; port: MessagePort }
  | { type: "set-active-channels"; count: number }
  | { type: "run-probe-send"; transferId: number; payloadBytes: number; steps: number[]; stepDurationMs: number }
  | { type: "probe-step-continue" }
  | { type: "flush-probe-step"; stepN: number }
  | {
      type: "start-send-bundle";
      transferId: number;
      files: SendBundleFileInput[];
      manifestEntries: ManifestEntryWire[];
      packTotalBytes: number[];
      payloadBytes: number;
      activeChannelCount: number;
      compressionMode: CompressionSetting;
      initialCredits: number;
      skipBlockIndices: number[];
      precomputedHashes: Record<number, string>;
      linkCapacityBps: number;
    }
  | { type: "credit-grant"; grant: number }
  | {
      type: "start-recv-bundle";
      transferId: number;
      totalBytes: number;
      rootName: string;
      isFolder: boolean;
      storageMode: "opfs-file" | "opfs-zip64" | "opfs-text" | "fsa-file" | "fsa-dir";
      opfsFileName: string;
      entries: ManifestEntryWire[];
      packTotalBytes: number[];
      skipBlockIndices: number[];
      existingHashes: Record<number, string>;
      probeCapacityBps: number;
    }
  | { type: "attach-broadcast-peer-channels"; peerId: string; channels: RTCDataChannel[] }
  | {
      type: "start-broadcast-bundle";
      transferId: number;
      peerIds: string[];
      files: SendBundleFileInput[];
      manifestEntries: ManifestEntryWire[];
      packTotalBytes: number[];
      payloadBytes: number;
      initialCredits: number;
      compressionMode?: CompressionSetting;
      linkCapacityBps?: number;
    }
  | { type: "broadcast-peer-ready"; peerId: string; payloadBytes: number }
  | { type: "broadcast-credit-grant"; peerId: string; grant: number }
  | { type: "broadcast-peer-drop"; peerId: string }
  | { type: "expected-block-hash"; blockIndex: number; hashHex: string }
  | { type: "disk-write-ack"; globalBlockIndex: number }
  | { type: "verify-root"; expectedRootHashHex: string }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "interrupt" }
  | { type: "cancel" };

interface StreamBlockDescriptor {
  globalBlockIndex: number;
  streamIndex: number;
  localBlockIndex: number;
  totalBlocksInStream: number;
  byteOffsetInStream: number;
  byteLength: number;
  isPack: boolean;
  packIndex: number;
  largeManifestEntry?: ManifestEntryWire | undefined;
  largeFile?: File | undefined;
}

interface PendingChunkBlock {
  buf: Uint8Array;
  received: number;
  expected: number;
}

let channels: RTCDataChannel[] = [];
let activeChannelCount = 2;
let openChannelCount = 0;
let expectedChannelCount = 0;
let paused = false;
let canceled = false;
let resumeResolvers: Array<() => void> = [];

let senderCredits: CreditWindow | null = null;
const hashPool = new LazyBlake3Pool();
let zstdCodec: ZstdCodec | null = null;
const probeBuf = new Uint8Array(64 * 1024);
probeBuf.fill(0x37);

let opfsPort: MessagePort | null = null;
let opfsPortSeq = 1;
const opfsCtrlWaiters = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();
let opfsWriteWaiters: Array<() => void> = [];

let probeRecvStartedAt: number | null = null;
let probeRecvBytes = 0;
let probeContinueResolve: (() => void) | null = null;

interface RecvSession {
  transferId: number;
  totalBytes: number;
  rootName: string;
  isFolder: boolean;
  storageMode: "opfs-file" | "opfs-zip64" | "opfs-text" | "fsa-file" | "fsa-dir";
  opfsFileName: string;
  opfsPortOpen: boolean;
  entries: ManifestEntryWire[];
  packTotalBytes: number[];
  descriptors: StreamBlockDescriptor[];
  streamStartBlock: Map<number, number>;
  bitmap: BlockBitmap;
  expectedHashes: Map<number, string>;
  verifiedHashes: string[];
  reassembling: Map<number, PendingChunkBlock>;
  completedRawBlocks: Map<number, Uint8Array>;
  verifyingSet: Set<number>;
  verifiedOrderBuffer: Map<number, Uint8Array>;
  textBlocks: Map<number, Uint8Array>;
  packUnpackers: Map<number, { nextLocalIdx: number; queue: Map<number, Uint8Array>; unpacker: PackUnpackStream }>;
  zip64: Zip64Writer | null;
  nextZipGlobalBlock: number;
  access: FileSystemSyncAccessHandle | null;
  opfsRoot: FileSystemDirectoryHandle | null;
  receivedPayloadBytes: number;
  inFlightWrites: number;
  startedAt: number | null;
  lastProgressAt: number;
  monitor: ThroughputMonitor;
  probeCapacityBps: number;
  expectedRootHashHex: string | null;
  verifyingRoot: boolean;
  finished: boolean;
  eofSeen: boolean;
}

interface BroadcastPeerState {
  peerId: string;
  channels: RTCDataChannel[];
  openCount: number;
  credits: CreditWindow;
  payloadBytes: number;
  started: boolean;
  dropped: boolean;
  done: boolean;
  sentBytes: number;
  sentBlocks: number;
  nextCursor: number;
  ewmaBps: number;
  waitStalls: number;
  paced: boolean;
  creditCap: number;
  highWaterBytes: number;
  lowThresholdBytes: number;
  chunkYieldMs: number;
}

interface BroadcastSession {
  transferId: number;
  descriptors: StreamBlockDescriptor[];
  packs: VirtualPack[];
  blockHashesHex: string[];
  ring: BoundedBroadcastRing<Uint8Array>;
  peers: Map<string, BroadcastPeerState>;
  streamUseZstd: Map<number, boolean>;
  compressionMode: CompressionSetting;
  linkCapacityBps: number;
  producerDone: boolean;
  producerError: Error | null;
  waiters: Array<() => void>;
}

let recv: RecvSession | null = null;
const pendingExpectedHashes = new Map<number, string>();
let pendingExpectedRootHashHex: string | null = null;
let broadcast: BroadcastSession | null = null;
const pendingBroadcastChannels = new Map<string, RTCDataChannel[]>();

function wakeBroadcastWaiters(): void {
  if (!broadcast) return;
  const list = broadcast.waiters;
  broadcast.waiters = [];
  for (const w of list) w();
}

function waitBroadcastEvent(): Promise<void> {
  if (!broadcast) return Promise.resolve();
  return new Promise((resolve) => {
    broadcast!.waiters.push(resolve);
  });
}

function bindWorkerChannel(dc: RTCDataChannel, role: "sender" | "receiver"): void {
  dc.binaryType = "arraybuffer";
  dc.bufferedAmountLowThreshold = LOW_THRESHOLD_BYTES;
  if (role === "receiver") {
    dc.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
      void handleIncomingFrame(ev.data);
    };
  }
  const markOpen = () => {
    openChannelCount += 1;
    if (expectedChannelCount > 0 && openChannelCount >= expectedChannelCount) {
      self.postMessage({ type: "channels-open" });
    }
  };
  if (dc.readyState === "open") markOpen();
  else dc.onopen = markOpen;
}

function waitBufferedLow(
  dc: RTCDataChannel,
  lowThresholdBytes = LOW_THRESHOLD_BYTES,
  shouldAbort: () => boolean = () => canceled,
): Promise<void> {
  if (shouldAbort() || dc.bufferedAmount <= lowThresholdBytes || dc.readyState !== "open") {
    return Promise.resolve();
  }
  try {
    dc.bufferedAmountLowThreshold = lowThresholdBytes;
  } catch {
    // Ignore if channel transitioned to closing/closed
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      dc.removeEventListener("bufferedamountlow", finish);
      dc.removeEventListener("close", finish);
      resolve();
    };
    const timer = setTimeout(finish, 150);
    dc.addEventListener("bufferedamountlow", finish);
    dc.addEventListener("close", finish);
  });
}

async function drainChannels(subset: RTCDataChannel[]): Promise<void> {
  const deadline = performance.now() + 300;
  while (performance.now() < deadline && !canceled) {
    const anyBuffered = subset.some((c) => c.readyState === "open" && c.bufferedAmount > 0);
    if (!anyBuffered) return;
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function waitIfPaused(): Promise<void> {
  while (paused && !canceled) {
    await new Promise<void>((resolve) => resumeResolvers.push(resolve));
  }
}

function buildDescriptors(
  manifestEntries: ManifestEntryWire[],
  packTotalBytes: number[],
  inputFiles?: SendBundleFileInput[],
): {
  descriptors: StreamBlockDescriptor[];
  streamStartBlock: Map<number, number>;
  packs: VirtualPack[];
} {
  const largeManifest = manifestEntries.filter((e) => !e.packed);
  const fileMap = new Map<number, File>();
  if (inputFiles) {
    for (const f of inputFiles) fileMap.set(f.index, f.file);
  }

  // Reconstruct VirtualPacks when sending
  const packs: VirtualPack[] = [];
  if (inputFiles) {
    const smallManifest = manifestEntries.filter((e) => e.packed);
    const byPack = new Map<number, ManifestEntryWire[]>();
    for (const m of smallManifest) {
      const pIdx = m.packIndex ?? 0;
      const arr = byPack.get(pIdx) ?? [];
      arr.push(m);
      byPack.set(pIdx, arr);
    }
    const te = new TextEncoder();
    for (let p = 0; p < packTotalBytes.length; p++) {
      const items = byPack.get(p) ?? [];
      const parts = items.map((m) => {
        const pathBytes = te.encode(m.relativePath);
        const hdr = new Uint8Array(24 + pathBytes.byteLength);
        const v = new DataView(hdr.buffer);
        v.setUint32(0, 0x5345504b, true);
        v.setUint16(4, pathBytes.byteLength, true);
        v.setUint16(6, 0, true);
        v.setFloat64(8, m.mtimeMs, true);
        v.setBigUint64(16, BigInt(m.size), true);
        hdr.set(pathBytes, 24);
        const offsetInPack = m.packOffset ?? 0;
        return {
          entryIndex: m.index,
          headerBytes: hdr,
          file: fileMap.get(m.index)!,
          offsetInPack,
          payloadOffsetInPack: offsetInPack + hdr.byteLength,
          payloadLength: m.size,
        };
      });
      packs.push({
        packIndex: p,
        fileIndex: largeManifest.length + p,
        totalBytes: packTotalBytes[p] ?? 0,
        parts,
      });
    }
  }

  const descriptors: StreamBlockDescriptor[] = [];
  const streamStartBlock = new Map<number, number>();
  let globalIdx = 0;

  for (let s = 0; s < largeManifest.length; s++) {
    const entry = largeManifest[s]!;
    streamStartBlock.set(s, globalIdx);
    const numBlocks = entry.size === 0 ? 0 : Math.ceil(entry.size / DEFAULT_BLOCK_SIZE);
    for (let lb = 0; lb < numBlocks; lb++) {
      const off = lb * DEFAULT_BLOCK_SIZE;
      descriptors.push({
        globalBlockIndex: globalIdx++,
        streamIndex: s,
        localBlockIndex: lb,
        totalBlocksInStream: numBlocks,
        byteOffsetInStream: off,
        byteLength: Math.min(DEFAULT_BLOCK_SIZE, entry.size - off),
        isPack: false,
        packIndex: -1,
        largeManifestEntry: entry,
        largeFile: fileMap.get(entry.index),
      });
    }
  }

  for (let p = 0; p < packTotalBytes.length; p++) {
    const streamIdx = largeManifest.length + p;
    const total = packTotalBytes[p] ?? 0;
    streamStartBlock.set(streamIdx, globalIdx);
    const numBlocks = total === 0 ? 0 : Math.ceil(total / DEFAULT_BLOCK_SIZE);
    for (let lb = 0; lb < numBlocks; lb++) {
      const off = lb * DEFAULT_BLOCK_SIZE;
      descriptors.push({
        globalBlockIndex: globalIdx++,
        streamIndex: streamIdx,
        localBlockIndex: lb,
        totalBlocksInStream: numBlocks,
        byteOffsetInStream: off,
        byteLength: Math.min(DEFAULT_BLOCK_SIZE, total - off),
        isPack: true,
        packIndex: p,
      });
    }
  }

  return { descriptors, streamStartBlock, packs };
}

self.onmessage = (ev: MessageEvent<WorkerCommand>) => {
  const msg = ev.data;
  switch (msg.type) {
    case "attach-channels":
      channels = msg.channels;
      activeChannelCount = channels.length;
      openChannelCount = 0;
      expectedChannelCount = msg.channels.length;
      paused = false;
      canceled = false;
      for (const dc of channels) bindWorkerChannel(dc, msg.role);
      return;

    case "attach-channel":
      if (channels.length === 0) {
        openChannelCount = 0;
        paused = false;
        canceled = false;
      }
      expectedChannelCount = msg.expectedCount;
      activeChannelCount = msg.expectedCount;
      channels.push(msg.channel);
      bindWorkerChannel(msg.channel, msg.role);
      return;

    case "attach-opfs-port":
      attachOpfsPort(msg.port);
      return;

    case "set-active-channels":
      activeChannelCount = Math.max(1, Math.min(msg.count, channels.length));
      return;

    case "run-probe-send":
      void runProbeSender(msg.transferId, msg.payloadBytes, msg.steps, msg.stepDurationMs);
      return;

    case "probe-step-continue":
      probeContinueResolve?.();
      probeContinueResolve = null;
      return;

    case "flush-probe-step": {
      const elapsedMs = probeRecvStartedAt !== null ? Math.max(1, performance.now() - probeRecvStartedAt) : 1;
      const bytesReceived = probeRecvBytes;
      probeRecvStartedAt = null;
      probeRecvBytes = 0;
      self.postMessage({ type: "probe-step-stats", stepN: msg.stepN, bytesReceived, elapsedMs });
      return;
    }

    case "start-send-bundle":
      pendingExpectedHashes.clear();
      pendingExpectedRootHashHex = null;
      void runSenderBundle(msg);
      return;

    case "credit-grant":
      senderCredits?.grant(msg.grant);
      return;

    case "start-recv-bundle":
      void initReceiverBundle(msg);
      return;

    case "attach-broadcast-peer-channels":
      attachBroadcastPeerChannels(msg.peerId, msg.channels);
      return;

    case "start-broadcast-bundle":
      pendingExpectedHashes.clear();
      pendingExpectedRootHashHex = null;
      void runBroadcastBundle(msg);
      return;

    case "broadcast-peer-ready":
      if (broadcast) {
        const p = broadcast.peers.get(msg.peerId);
        if (p && !p.started && !p.dropped) {
          p.payloadBytes = msg.payloadBytes;
          p.started = true;
          void pumpBroadcastPeer(p);
        }
      }
      return;

    case "broadcast-credit-grant":
      broadcast?.peers.get(msg.peerId)?.credits.grant(msg.grant);
      wakeBroadcastWaiters();
      return;

    case "broadcast-peer-drop":
      if (broadcast) {
        const p = broadcast.peers.get(msg.peerId);
        if (p) {
          p.dropped = true;
          p.credits.close();
          broadcast.ring.unregisterPeer(msg.peerId);
          wakeBroadcastWaiters();
        }
      }
      return;

    case "expected-block-hash":
      if (recv) {
        recv.expectedHashes.set(msg.blockIndex, msg.hashHex);
        void maybeVerifyBlock(msg.blockIndex);
      } else {
        pendingExpectedHashes.set(msg.blockIndex, msg.hashHex);
      }
      return;

    case "disk-write-ack":
      if (recv) {
        recv.inFlightWrites = Math.max(0, recv.inFlightWrites - 1);
        const h = recv.verifiedHashes[msg.globalBlockIndex] ?? "";
        self.postMessage({
          type: "block-verified",
          globalBlockIndex: msg.globalBlockIndex,
          hashHex: h,
          bitmapBase64: recv.bitmap.toBase64(),
          completedBlocks: recv.bitmap.completedCount(),
        });
        void maybeFinalizeReceiver();
      }
      return;

    case "verify-root":
      if (recv) {
        recv.expectedRootHashHex = msg.expectedRootHashHex;
        void maybeFinalizeReceiver();
      } else {
        pendingExpectedRootHashHex = msg.expectedRootHashHex;
      }
      return;

    case "pause":
      paused = true;
      return;

    case "resume":
      paused = false;
      for (const r of resumeResolvers) r();
      resumeResolvers = [];
      return;

    case "interrupt":
      canceled = true;
      paused = false;
      pendingExpectedHashes.clear();
      pendingExpectedRootHashHex = null;
      senderCredits?.close();
      for (const r of resumeResolvers) r();
      resumeResolvers = [];
      for (const w of opfsWriteWaiters) w();
      opfsWriteWaiters = [];
      flushCloseReceiverForResume();
      return;

    case "cancel":
      canceled = true;
      paused = false;
      pendingExpectedHashes.clear();
      pendingExpectedRootHashHex = null;
      senderCredits?.close();
      if (broadcast) {
        for (const p of broadcast.peers.values()) p.credits.close();
        wakeBroadcastWaiters();
        broadcast = null;
      }
      pendingBroadcastChannels.clear();
      probeContinueResolve?.();
      probeContinueResolve = null;
      for (const r of resumeResolvers) r();
      resumeResolvers = [];
      for (const w of opfsWriteWaiters) w();
      opfsWriteWaiters = [];
      void cleanupReceiverOnCancel();
      return;
  }
};

function attachOpfsPort(port: MessagePort): void {
  opfsPort = port;
  port.onmessage = (ev: MessageEvent<{ type: string; id?: number; message?: string }>) => {
    const m = ev.data;
    if (!m) return;
    if (m.type === "written" && typeof m.id === "number") {
      if (recv) {
        recv.inFlightWrites = Math.max(0, recv.inFlightWrites - 1);
        opfsWriteWaiters.shift()?.();
        const h = recv.verifiedHashes[m.id] ?? "";
        self.postMessage({
          type: "block-verified",
          globalBlockIndex: m.id,
          hashHex: h,
          bitmapBase64: recv.bitmap.toBase64(),
          completedBlocks: recv.bitmap.completedCount(),
        });
        void maybeFinalizeReceiver();
      }
      return;
    }
    const pendingId = typeof m.id === "number" ? -Math.abs(m.id) : null;
    if (m.type === "error") {
      const msgText = m.message || "OPFS offload worker error";
      if (pendingId !== null && opfsCtrlWaiters.has(pendingId)) {
        const w = opfsCtrlWaiters.get(pendingId)!;
        opfsCtrlWaiters.delete(pendingId);
        w.reject(new Error(msgText));
      } else {
        canceled = true;
        for (const wake of opfsWriteWaiters) wake();
        opfsWriteWaiters = [];
        void cleanupReceiverOnCancel();
        self.postMessage({ type: "worker-error", message: msgText });
      }
      return;
    }
    if (pendingId !== null) {
      const w = opfsCtrlWaiters.get(pendingId);
      if (w) {
        opfsCtrlWaiters.delete(pendingId);
        w.resolve();
      }
    }
  };
}

function callOpfsPort(msg: Record<string, unknown>): Promise<void> {
  if (!opfsPort) return Promise.reject(new Error("OPFS offload port not attached"));
  const negId = -(opfsPortSeq++);
  return new Promise((resolve, reject) => {
    opfsCtrlWaiters.set(negId, { resolve, reject });
    opfsPort!.postMessage({ ...msg, id: Math.abs(negId) });
  });
}

async function runProbeSender(
  transferId: number,
  payloadBytes: number,
  steps: number[],
  stepDurationMs: number,
): Promise<void> {
  try {
    const chunkPayload = Math.min(payloadBytes, probeBuf.byteLength - FRAME_HEADER_LEN);
    const frameBuf = new Uint8Array(FRAME_HEADER_LEN + chunkPayload);
    frameBuf.set(probeBuf.subarray(0, chunkPayload), FRAME_HEADER_LEN);

    for (const stepN of steps) {
      if (canceled) return;
      const subset = channels.slice(0, Math.min(stepN, channels.length));
      if (subset.length === 0) continue;

      const deadline = performance.now() + stepDurationMs;
      let cursor = 0;
      let seqOffset = 0;

      while (performance.now() < deadline && !canceled) {
        const dc = await pickOpenChannel(subset, FRAME_HEADER_LEN + chunkPayload);
        if (!dc || canceled) break;
        encodeFrameHeaderInto(frameBuf, {
          frameType: FrameType.Data,
          flags: FRAME_FLAG_PROBE,
          transferId,
          fileIndex: 0xffffffff,
          offset: BigInt(seqOffset),
          payloadLen: chunkPayload,
        });
        dc.send(frameBuf);
        seqOffset += chunkPayload;
        cursor = (cursor + 1) % subset.length;
      }
      await drainChannels(subset);
      const waitAck = new Promise<void>((resolve) => {
        probeContinueResolve = resolve;
      });
      self.postMessage({ type: "probe-step-tx-done", stepN: subset.length });
      await waitAck;
    }
  } catch (err) {
    self.postMessage({
      type: "worker-error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function pickOpenChannel(
  subset: RTCDataChannel[],
  frameLen: number,
  highWaterBytes = HIGH_WATER_BYTES,
  shouldAbort: () => boolean = () => canceled,
  onWait?: (stalledMs: number) => boolean,
  lowThresholdBytes = resolveBroadcastLowThreshold(highWaterBytes),
): Promise<RTCDataChannel | null> {
  let cursor = 0;
  let stallStartAt = 0;
  let lastBufferedSum = -1;

  while (!shouldAbort()) {
    for (let attempt = 0; attempt < subset.length; attempt++) {
      const idx = (cursor + attempt) % subset.length;
      const dc = subset[idx]!;
      if (dc.readyState === "open" && dc.bufferedAmount + frameLen <= highWaterBytes) {
        cursor = (idx + 1) % subset.length;
        return dc;
      }
    }
    const openSubs = subset.filter((c) => c.readyState === "open");
    if (openSubs.length === 0) return null;

    const bufferedSum = openSubs.reduce((acc, c) => acc + c.bufferedAmount, 0);
    const now = performance.now();
    if (lastBufferedSum < 0 || bufferedSum < lastBufferedSum) {
      stallStartAt = now;
    }
    lastBufferedSum = bufferedSum;
    if (onWait && !onWait(now - stallStartAt)) {
      return null;
    }

    const beforeWait = performance.now();
    await Promise.race(openSubs.map((c) => waitBufferedLow(c, lowThresholdBytes, shouldAbort)));
    if (!shouldAbort() && performance.now() - beforeWait < 4) {
      // Prevent tight microtask spin if bufferedAmount is between lowThreshold and highWater - frameLen
      await new Promise<void>((r) => setTimeout(r, 12));
    }
  }
  return null;
}

async function runSenderBundle(
  msg: Extract<WorkerCommand, { type: "start-send-bundle" }>,
): Promise<void> {
  try {
    const { descriptors, packs } = buildDescriptors(msg.manifestEntries, msg.packTotalBytes, msg.files);
    const totalBlocks = descriptors.length;
    const skipSet = new Set(msg.skipBlockIndices);
    const blockHashesHex = new Array<string>(totalBlocks);
    for (const [idxStr, hex] of Object.entries(msg.precomputedHashes)) {
      const idx = Number(idxStr);
      if (Number.isInteger(idx) && idx >= 0 && idx < totalBlocks) {
        blockHashesHex[idx] = hex;
      }
    }

    senderCredits = new CreditWindow(msg.initialCredits, DEFAULT_CREDIT_WINDOW_BLOCKS);

    const activeSubs = () => channels.slice(0, Math.min(activeChannelCount, channels.length));
    const frameBuf = new Uint8Array(FRAME_HEADER_LEN + msg.payloadBytes);
    let cumulativeSent = 0;
    for (const d of descriptors) {
      if (skipSet.has(d.globalBlockIndex)) cumulativeSent += d.byteLength;
    }

    const totalPayloadBytes = descriptors.reduce((acc, d) => acc + d.byteLength, 0);
    const startMs = performance.now();
    let lastProgressAt = 0;
    const monitor = new ThroughputMonitor();
    const linkRate = msg.linkCapacityBps > 0 ? msg.linkCapacityBps : 30_000_000;

    // Cache adaptive compression decision per streamIndex
    const streamCompression = new Map<number, boolean>();

    const readDescriptorBytes = async (d: StreamBlockDescriptor): Promise<Uint8Array> => {
      if (d.isPack) {
        return await readPackSlice(packs[d.packIndex]!, d.byteOffsetInStream, d.byteLength);
      }
      const ab = await d.largeFile!
        .slice(d.byteOffsetInStream, d.byteOffsetInStream + d.byteLength)
        .arrayBuffer();
      return new Uint8Array(ab);
    };

    const readAndHashBlock = async (
      d: StreamBlockDescriptor,
    ): Promise<{ d: StreamBlockDescriptor; view: Uint8Array; hashPromise: Promise<string> }> => {
      const raw = await readDescriptorBytes(d);
      if (raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength && raw.buffer instanceof ArrayBuffer) {
        const { hashHex, buffer } = await hashPool.hashOwnedBuffer(raw.buffer);
        blockHashesHex[d.globalBlockIndex] = hashHex;
        self.postMessage({ type: "block-hash", blockIndex: d.globalBlockIndex, hashHex });
        return { d, view: new Uint8Array(buffer), hashPromise: Promise.resolve(hashHex) };
      }
      const hashPromise = hashPool.hashBlock(raw).then((hex) => {
        blockHashesHex[d.globalBlockIndex] = hex;
        self.postMessage({ type: "block-hash", blockIndex: d.globalBlockIndex, hashHex: hex });
        return hex;
      });
      return { d, view: raw, hashPromise };
    };

    const pendingToSend = descriptors.filter((d) => !skipSet.has(d.globalBlockIndex));

    // Read-ahead 1 block so File.slice() and BLAKE3 overlap network I/O cleanly
    let nextPrefetch: Promise<{ d: StreamBlockDescriptor; view: Uint8Array; hashPromise: Promise<string> }> | null =
      pendingToSend.length > 0 ? readAndHashBlock(pendingToSend[0]!) : null;

    if (totalBlocks === 0) {
      // Single 0-byte file or empty bundle -> send 1 EOF control marker frame
      const dc = await pickOpenChannel(activeSubs(), FRAME_HEADER_LEN);
      if (dc) {
        encodeFrameHeaderInto(frameBuf, {
          frameType: FrameType.Data,
          flags: FRAME_FLAG_EOF,
          transferId: msg.transferId,
          fileIndex: 0,
          offset: 0n,
          payloadLen: 0,
        });
        dc.send(frameBuf.subarray(0, FRAME_HEADER_LEN));
      }
      const rootHashHex = await hashPool.hashRoot([]);
      self.postMessage({ type: "send-finished", rootHashHex, totalSent: 0 });
      return;
    }

    for (let i = 0; i < pendingToSend.length; i++) {
      if (canceled) return;
      const gotCredit = await senderCredits.acquire(1);
      if (!gotCredit || canceled) return;

      const curJob = await nextPrefetch!;
      nextPrefetch =
        i + 1 < pendingToSend.length ? readAndHashBlock(pendingToSend[i + 1]!) : null;

      const { d, view: blockView, hashPromise } = curJob;

      // Adaptive zstd sampling on first block of compressible large files (< 600 MB/s links)
      let useZstd = streamCompression.get(d.streamIndex);
      if (useZstd === undefined) {
        useZstd = false;
        const name = d.largeManifestEntry?.relativePath ?? "";
        if (
          !d.isPack &&
          msg.compressionMode !== "off" &&
          linkRate <= COMPRESSION_MAX_LINK_BYTES_PER_SEC &&
          blockView.byteLength >= 64 * 1024 &&
          (msg.compressionMode === "on" || !shouldSkipCompressionByName(name))
        ) {
          try {
            if (!zstdCodec) zstdCodec = await getZstdCodec();
            const sample = blockView.subarray(0, Math.min(256 * 1024, blockView.byteLength));
            const t0 = performance.now();
            const comp = zstdCodec.compress(sample, 1);
            const decision = evaluateCompressionSample({
              rawLength: sample.byteLength,
              compressedLength: comp.byteLength,
              elapsedMs: performance.now() - t0,
              measuredLinkBytesPerSec: linkRate,
              mode: msg.compressionMode,
              fileName: name,
            });
            useZstd = decision.enabled;
            self.postMessage({
              type: "compression-decision",
              enabled: decision.enabled,
              reason: decision.reason,
              ratio: decision.ratio,
            });
          } catch {
            useZstd = false;
          }
        }
        streamCompression.set(d.streamIndex, useZstd);
      }

      let pos = 0;
      const isFinalPendingBlock = i === pendingToSend.length - 1;
      while (pos < blockView.byteLength) {
        if (canceled) return;
        await waitIfPaused();
        if (canceled) return;

        const chunkLen = Math.min(msg.payloadBytes, blockView.byteLength - pos);
        const absOffset = d.byteOffsetInStream + pos;
        const rawSlice = blockView.subarray(pos, pos + chunkLen);

        let frameType: (typeof FrameType)[keyof typeof FrameType] = FrameType.Data;
        let payloadToSend = rawSlice;

        if (useZstd && zstdCodec && chunkLen >= 1024) {
          const compressed = zstdCodec.compress(rawSlice, 1);
          if (compressed.byteLength < rawSlice.byteLength && compressed.byteLength <= msg.payloadBytes) {
            frameType = FrameType.DataZstd;
            payloadToSend = compressed;
          }
        }

        const frameLen = FRAME_HEADER_LEN + payloadToSend.byteLength;
        const dc = await pickOpenChannel(activeSubs(), frameLen);
        if (!dc || canceled) return;

        const isLastChunkOverall = isFinalPendingBlock && pos + chunkLen >= blockView.byteLength;
        encodeFrameHeaderInto(frameBuf, {
          frameType,
          flags: isLastChunkOverall ? FRAME_FLAG_EOF : 0,
          transferId: msg.transferId,
          fileIndex: d.streamIndex,
          offset: BigInt(absOffset),
          payloadLen: payloadToSend.byteLength,
        });
        frameBuf.set(payloadToSend, FRAME_HEADER_LEN);
        dc.send(frameLen === frameBuf.byteLength ? frameBuf : frameBuf.subarray(0, frameLen));

        pos += chunkLen;
        cumulativeSent += chunkLen;

        const now = performance.now();
        if (now - lastProgressAt >= 200 || isLastChunkOverall) {
          const secs = Math.max((now - startMs) / 1000, 0.001);
          const mon = monitor.record(now, cumulativeSent, msg.linkCapacityBps || null);
          self.postMessage({
            type: "progress",
            bytesTransferred: cumulativeSent,
            speedBytesPerSec: cumulativeSent / secs,
            instant1sBps: mon.instant1sBps,
            best1sBps: mon.best1sBps,
            shouldReprobe: mon.shouldReprobe,
            verifiedBlocks: i + 1,
            cpuBusyRatio: hashPool.getCpuBusyRatio(),
            writeBacklogBlocks: DEFAULT_CREDIT_WINDOW_BLOCKS - (senderCredits?.current ?? 0),
          });
          lastProgressAt = now;
        }
      }

      // Ensure this block's BLAKE3 hash resolved cleanly before releasing loop
      await hashPromise;
    }

    // Ensure all missing hashes (e.g. skipped blocks on resume that weren't in precomputedHashes) exist
    for (let idx = 0; idx < totalBlocks; idx++) {
      if (!blockHashesHex[idx]) {
        const bytes = await readDescriptorBytes(descriptors[idx]!);
        blockHashesHex[idx] = await hashPool.hashBlock(bytes);
      }
    }

    const rootHashHex = await hashPool.hashRoot(blockHashesHex);
    self.postMessage({ type: "send-finished", rootHashHex, totalSent: totalPayloadBytes });
  } catch (err) {
    self.postMessage({
      type: "worker-error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function initReceiverBundle(
  msg: Extract<WorkerCommand, { type: "start-recv-bundle" }>,
): Promise<void> {
  try {
    const { descriptors, streamStartBlock } = buildDescriptors(msg.entries, msg.packTotalBytes);
    const totalBlocks = descriptors.length;
    const bitmap = new BlockBitmap(totalBlocks);
    const verifiedHashes = new Array<string>(totalBlocks).fill("");

    let preDoneBytes = 0;
    for (const idx of msg.skipBlockIndices) {
      if (idx >= 0 && idx < totalBlocks) {
        bitmap.mark(idx);
        preDoneBytes += descriptors[idx]?.byteLength ?? 0;
        const h = msg.existingHashes[idx];
        if (h) verifiedHashes[idx] = h;
      }
    }

    let opfsRoot: FileSystemDirectoryHandle | null = null;
    let access: FileSystemSyncAccessHandle | null = null;
    let zip64: Zip64Writer | null = null;
    let opfsPortOpen = false;

    if (msg.storageMode === "opfs-file" && opfsPort) {
      await callOpfsPort({
        type: "open",
        fileName: msg.opfsFileName,
        truncateZero: msg.totalBytes === 0,
      });
      opfsPortOpen = true;
    } else if (msg.storageMode === "opfs-file" || msg.storageMode === "opfs-zip64") {
      opfsRoot = await navigator.storage.getDirectory();
      const fh = await opfsRoot.getFileHandle(msg.opfsFileName, { create: true });
      access = await fh.createSyncAccessHandle();
      if (msg.totalBytes === 0 && msg.storageMode === "opfs-file") {
        access.truncate(0);
      }
      if (msg.storageMode === "opfs-zip64") {
        zip64 = new Zip64Writer({
          writeAt(offset, data) {
            access!.write(data, { at: offset });
          },
        });
      }
    }

    recv = {
      transferId: msg.transferId,
      totalBytes: msg.totalBytes,
      rootName: msg.rootName,
      isFolder: msg.isFolder,
      storageMode: msg.storageMode,
      opfsFileName: msg.opfsFileName,
      opfsPortOpen,
      entries: msg.entries,
      packTotalBytes: msg.packTotalBytes,
      descriptors,
      streamStartBlock,
      bitmap,
      expectedHashes: new Map(),
      verifiedHashes,
      reassembling: new Map(),
      completedRawBlocks: new Map(),
      verifyingSet: new Set(),
      verifiedOrderBuffer: new Map(),
      textBlocks: new Map(),
      packUnpackers: new Map(),
      zip64,
      nextZipGlobalBlock: 0,
      access,
      opfsRoot,
      receivedPayloadBytes: preDoneBytes,
      inFlightWrites: 0,
      startedAt: null,
      lastProgressAt: 0,
      monitor: new ThroughputMonitor(),
      probeCapacityBps: msg.probeCapacityBps,
      expectedRootHashHex: pendingExpectedRootHashHex,
      verifyingRoot: false,
      finished: false,
      eofSeen: false,
    };

    pendingExpectedRootHashHex = null;
    for (const [bIdx, hex] of pendingExpectedHashes) {
      recv.expectedHashes.set(bIdx, hex);
    }
    pendingExpectedHashes.clear();

    // Write empty files immediately in fsa-dir if totalBlocks === 0
    if (msg.storageMode === "fsa-dir") {
      for (const entry of msg.entries) {
        if (!entry.packed && entry.size === 0) {
          self.postMessage({
            type: "dir-write-entry-chunk",
            entryIndex: entry.index,
            offsetInFile: 0,
            finalChunk: true,
            buffer: new ArrayBuffer(0),
          });
        }
      }
    } else if (msg.storageMode === "opfs-zip64" && zip64) {
      await flushZipBlocks();
    }
    self.postMessage({ type: "recv-initialized" });
    for (const bIdx of recv.expectedHashes.keys()) {
      void maybeVerifyBlock(bIdx);
    }
    void maybeFinalizeReceiver();
  } catch (err) {
    canceled = true;
    await cleanupReceiverOnCancel();
    self.postMessage({
      type: "worker-error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleIncomingFrame(raw: ArrayBuffer): Promise<void> {
  if (canceled) return;
  try {
    const view = new Uint8Array(raw);
    const hdr = decodeFrameHeader(view);

    if ((hdr.flags & FRAME_FLAG_PROBE) !== 0) {
      if (probeRecvStartedAt === null) probeRecvStartedAt = performance.now();
      probeRecvBytes += hdr.payloadLen;
      return;
    }

    if (!recv || hdr.transferId !== recv.transferId) return;

    if (recv.startedAt === null) {
      recv.startedAt = performance.now();
      recv.lastProgressAt = recv.startedAt;
    }
    if ((hdr.flags & FRAME_FLAG_EOF) !== 0) {
      recv.eofSeen = true;
    }

    let payload: Uint8Array = view.subarray(FRAME_HEADER_LEN, FRAME_HEADER_LEN + hdr.payloadLen);
    if (hdr.frameType === FrameType.DataZstd && payload.byteLength > 0) {
      if (!zstdCodec) zstdCodec = await getZstdCodec();
      payload = zstdCodec.decompress(payload);
    }

    let offset = Number(hdr.offset);
    let payloadPos = 0;
    let remaining = payload.byteLength;
    const baseBlock = recv.streamStartBlock.get(hdr.fileIndex);
    if (baseBlock === undefined && remaining > 0) {
      throw new Error(`Unknown stream fileIndex=${hdr.fileIndex}`);
    }

    while (remaining > 0 && baseBlock !== undefined) {
      const localBlockIdx = Math.floor(offset / DEFAULT_BLOCK_SIZE);
      const globalIdx = baseBlock + localBlockIdx;
      const desc = recv.descriptors[globalIdx];
      if (!desc) throw new Error(`Invalid block descriptor ${globalIdx}`);

      const inBlockOffset = offset % DEFAULT_BLOCK_SIZE;
      const writeLen = Math.min(remaining, desc.byteLength - inBlockOffset);

      if (!recv.bitmap.has(globalIdx) && !recv.completedRawBlocks.has(globalIdx)) {
        let blk = recv.reassembling.get(globalIdx);
        if (!blk) {
          blk = { buf: new Uint8Array(desc.byteLength), received: 0, expected: desc.byteLength };
          recv.reassembling.set(globalIdx, blk);
        }
        blk.buf.set(payload.subarray(payloadPos, payloadPos + writeLen), inBlockOffset);
        blk.received += writeLen;
        recv.receivedPayloadBytes += writeLen;

        if (blk.received >= blk.expected) {
          recv.reassembling.delete(globalIdx);
          recv.completedRawBlocks.set(globalIdx, blk.buf);
          void maybeVerifyBlock(globalIdx);
        }
      }

      offset += writeLen;
      payloadPos += writeLen;
      remaining -= writeLen;
    }

    const now = performance.now();
    if (now - recv.lastProgressAt >= 200 || recv.receivedPayloadBytes >= recv.totalBytes) {
      const secs = Math.max((now - (recv.startedAt ?? now)) / 1000, 0.001);
      const mon = recv.monitor.record(now, recv.receivedPayloadBytes, recv.probeCapacityBps || null);
      self.postMessage({
        type: "progress",
        bytesTransferred: recv.receivedPayloadBytes,
        speedBytesPerSec: recv.receivedPayloadBytes / secs,
        instant1sBps: mon.instant1sBps,
        best1sBps: mon.best1sBps,
        shouldReprobe: mon.shouldReprobe,
        verifiedBlocks: recv.bitmap.completedCount(),
        cpuBusyRatio: hashPool.getCpuBusyRatio(),
        writeBacklogBlocks:
          recv.inFlightWrites + recv.completedRawBlocks.size + recv.verifiedOrderBuffer.size,
      });
      recv.lastProgressAt = now;
    }

    await maybeFinalizeReceiver();
  } catch (err) {
    canceled = true;
    await cleanupReceiverOnCancel();
    self.postMessage({
      type: "worker-error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function maybeVerifyBlock(globalIdx: number): Promise<void> {
  if (!recv || canceled || recv.verifyingSet.has(globalIdx)) return;
  const buf = recv.completedRawBlocks.get(globalIdx);
  const expectedHex = recv.expectedHashes.get(globalIdx);
  if (!buf || !expectedHex) return;

  recv.verifyingSet.add(globalIdx);
  try {
    let actualHex: string;
    let verifiedBuf: Uint8Array;
    if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength && buf.buffer instanceof ArrayBuffer) {
      const hashed = await hashPool.hashOwnedBuffer(buf.buffer);
      actualHex = hashed.hashHex;
      verifiedBuf = new Uint8Array(hashed.buffer);
    } else {
      actualHex = await hashPool.hashBlock(buf);
      verifiedBuf = buf;
    }
    if (!recv || canceled) return;
    if (actualHex !== expectedHex) {
      throw new Error(`BLAKE3 block verification failed on block ${globalIdx}`);
    }

    recv.completedRawBlocks.delete(globalIdx);
    recv.verifyingSet.delete(globalIdx);
    recv.verifiedHashes[globalIdx] = actualHex;
    recv.bitmap.mark(globalIdx);

    const desc = recv.descriptors[globalIdx]!;

    if (recv.storageMode === "opfs-file") {
      if (recv.opfsPortOpen && opfsPort) {
        while (recv && !canceled && recv.inFlightWrites >= MAX_INFLIGHT_OPFS_WRITES) {
          await new Promise<void>((resolve) => opfsWriteWaiters.push(resolve));
        }
        if (!recv || canceled || !recv.opfsPortOpen || !opfsPort) return;
        recv.inFlightWrites += 1;
        opfsPort.postMessage(
          {
            type: "write",
            id: globalIdx,
            position: desc.byteOffsetInStream,
            data: verifiedBuf.buffer,
          },
          [verifiedBuf.buffer],
        );
      } else if (recv.access) {
        recv.access.write(verifiedBuf, { at: desc.byteOffsetInStream });
        self.postMessage({
          type: "block-verified",
          globalBlockIndex: globalIdx,
          hashHex: actualHex,
          bitmapBase64: recv.bitmap.toBase64(),
          completedBlocks: recv.bitmap.completedCount(),
        });
      }
    } else if (recv.storageMode === "fsa-file") {
      recv.inFlightWrites += 1;
      self.postMessage(
        {
          type: "fsa-write-block",
          globalBlockIndex: globalIdx,
          offset: desc.byteOffsetInStream,
          buffer: verifiedBuf.buffer,
        },
        [verifiedBuf.buffer],
      );
    } else if (recv.storageMode === "fsa-dir") {
      await handleDirVerifiedBlock(desc, verifiedBuf);
    } else if (recv.storageMode === "opfs-zip64") {
      recv.verifiedOrderBuffer.set(globalIdx, verifiedBuf);
      await flushZipBlocks();
    } else if (recv.storageMode === "opfs-text") {
      recv.textBlocks.set(globalIdx, verifiedBuf);
      self.postMessage({
        type: "block-verified",
        globalBlockIndex: globalIdx,
        hashHex: actualHex,
        bitmapBase64: recv.bitmap.toBase64(),
        completedBlocks: recv.bitmap.completedCount(),
      });
    }

    await maybeFinalizeReceiver();
  } catch (err) {
    canceled = true;
    await cleanupReceiverOnCancel();
    self.postMessage({
      type: "worker-error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleDirVerifiedBlock(desc: StreamBlockDescriptor, buf: Uint8Array): Promise<void> {
  if (!recv) return;
  if (!desc.isPack && desc.largeManifestEntry) {
    recv.inFlightWrites += 1;
    const isFinal = desc.localBlockIndex === desc.totalBlocksInStream - 1;
    self.postMessage(
      {
        type: "dir-write-entry-chunk",
        entryIndex: desc.largeManifestEntry.index,
        offsetInFile: desc.byteOffsetInStream,
        finalChunk: isFinal,
        buffer: buf.buffer,
        creditBlockIdx: desc.globalBlockIndex,
      },
      [buf.buffer],
    );
    return;
  }

  // Unpack small files sequentially per packIndex cleanly
  let state = recv.packUnpackers.get(desc.packIndex);
  if (!state) {
    const pathToEntry = new Map<string, ManifestEntryWire>();
    for (const e of recv.entries) {
      if (e.packed && e.packIndex === desc.packIndex) pathToEntry.set(e.relativePath, e);
    }
    let activeEntry: ManifestEntryWire | null = null;
    let entryOffset = 0;

    const unpacker = new PackUnpackStream({
      onEntryStart(relPath, _mtime, totalSize) {
        activeEntry = pathToEntry.get(relPath) ?? null;
        entryOffset = 0;
        if (activeEntry && totalSize === 0) {
          self.postMessage({
            type: "dir-write-entry-chunk",
            entryIndex: activeEntry.index,
            offsetInFile: 0,
            finalChunk: true,
            buffer: new ArrayBuffer(0),
          });
          activeEntry = null;
        }
      },
      onEntryData(chunk) {
        if (!activeEntry) return;
        const copy = new Uint8Array(chunk.byteLength);
        copy.set(chunk);
        const off = entryOffset;
        entryOffset += copy.byteLength;
        const isLast = entryOffset >= activeEntry.size;
        self.postMessage(
          {
            type: "dir-write-entry-chunk",
            entryIndex: activeEntry.index,
            offsetInFile: off,
            finalChunk: isLast,
            buffer: copy.buffer,
          },
          [copy.buffer],
        );
      },
      onEntryEnd() {
        activeEntry = null;
      },
    });
    state = { nextLocalIdx: 0, queue: new Map(), unpacker };
    recv.packUnpackers.set(desc.packIndex, state);
  }

  state.queue.set(desc.localBlockIndex, buf);
  while (state.queue.has(state.nextLocalIdx)) {
    const nextBuf = state.queue.get(state.nextLocalIdx)!;
    state.queue.delete(state.nextLocalIdx);
    state.nextLocalIdx += 1;
    await state.unpacker.push(nextBuf);
  }
  recv.inFlightWrites += 1;
  self.postMessage({
    type: "dir-pack-sync",
    globalBlockIndex: desc.globalBlockIndex,
  });
}

async function flushZipBlocks(): Promise<void> {
  if (!recv || !recv.zip64) return;
  const zip = recv.zip64;

  // Before flushing stream blocks, emit any 0-byte non-packed entries cleanly once
  if (recv.nextZipGlobalBlock === 0 && recv.descriptors.length > 0) {
    for (const e of recv.entries) {
      if (!e.packed && e.size === 0) {
        await zip.startEntry(e.relativePath, e.mtimeMs, 0);
        await zip.endEntry();
      }
    }
  }

  while (recv.verifiedOrderBuffer.has(recv.nextZipGlobalBlock)) {
    const idx = recv.nextZipGlobalBlock;
    const buf = recv.verifiedOrderBuffer.get(idx)!;
    recv.verifiedOrderBuffer.delete(idx);
    const desc = recv.descriptors[idx]!;

    if (!desc.isPack && desc.largeManifestEntry) {
      if (desc.localBlockIndex === 0) {
        await zip.startEntry(desc.largeManifestEntry.relativePath, desc.largeManifestEntry.mtimeMs, desc.largeManifestEntry.size);
      }
      await zip.writeChunk(buf);
      if (desc.localBlockIndex === desc.totalBlocksInStream - 1) {
        await zip.endEntry();
      }
    } else if (desc.isPack) {
      let state = recv.packUnpackers.get(desc.packIndex);
      if (!state) {
        const unpacker = new PackUnpackStream({
          async onEntryStart(relPath, mtimeMs, totalSize) {
            await zip.startEntry(relPath, mtimeMs, totalSize);
          },
          async onEntryData(chunk) {
            await zip.writeChunk(chunk);
          },
          async onEntryEnd() {
            await zip.endEntry();
          },
        });
        state = { nextLocalIdx: 0, queue: new Map(), unpacker };
        recv.packUnpackers.set(desc.packIndex, state);
      }
      await state.unpacker.push(buf);
    }

    recv.nextZipGlobalBlock += 1;
    self.postMessage({
      type: "block-verified",
      globalBlockIndex: idx,
      hashHex: recv.verifiedHashes[idx] ?? "",
      bitmapBase64: recv.bitmap.toBase64(),
      completedBlocks: recv.bitmap.completedCount(),
    });
  }
}

async function maybeFinalizeReceiver(): Promise<void> {
  if (!recv || recv.finished || recv.verifyingRoot || canceled) return;
  const allBlocksDone =
    recv.descriptors.length === 0 ? recv.eofSeen : recv.bitmap.isComplete();
  if (!allBlocksDone || recv.inFlightWrites > 0 || recv.expectedRootHashHex === null) return;
  if (recv.storageMode === "opfs-zip64" && recv.nextZipGlobalBlock < recv.descriptors.length) return;

  recv.verifyingRoot = true;
  try {
    const computedRoot = await hashPool.hashRoot(
      recv.descriptors.length === 0 ? [] : recv.verifiedHashes,
    );
    if (!recv || canceled) return;
    if (computedRoot !== recv.expectedRootHashHex) {
      throw new Error("Final file BLAKE3 root digest mismatch");
    }

    recv.finished = true;
    if (recv.storageMode === "opfs-zip64" && recv.zip64) {
      // Handle folder containing only 0-byte uncompressed files
      if (recv.descriptors.length === 0) {
        for (const e of recv.entries) {
          await recv.zip64.startEntry(e.relativePath, e.mtimeMs, 0);
          await recv.zip64.endEntry();
        }
      }
      const archiveBytes = await recv.zip64.finalize(recv.entries.length >= 0xffff);
      recv.access?.flush();
      recv.access?.close();
      recv.access = null;
      self.postMessage({
        type: "recv-verified-opfs",
        opfsFileName: recv.opfsFileName,
        downloadName: `${recv.rootName}.zip`,
        totalBytes: archiveBytes,
        rootHashHex: computedRoot,
      });
      return;
    }

    if (recv.storageMode === "opfs-text") {
      const assembled = new Uint8Array(recv.totalBytes);
      let cursor = 0;
      for (let i = 0; i < recv.descriptors.length; i++) {
        const blk = recv.textBlocks.get(i);
        if (blk) {
          assembled.set(blk, cursor);
          cursor += blk.byteLength;
        }
      }
      recv.textBlocks.clear();
      const text = new TextDecoder().decode(assembled.subarray(0, recv.totalBytes));
      self.postMessage({
        type: "recv-verified-text",
        text,
        totalBytes: recv.totalBytes,
        rootHashHex: computedRoot,
      });
      return;
    }

    if (recv.storageMode === "opfs-file") {
      if (recv.opfsPortOpen && opfsPort) {
        await callOpfsPort({ type: "close" });
        recv.opfsPortOpen = false;
      } else {
        recv.access?.flush();
        recv.access?.close();
        recv.access = null;
      }
      self.postMessage({
        type: "recv-verified-opfs",
        opfsFileName: recv.opfsFileName,
        downloadName: recv.rootName,
        totalBytes: recv.totalBytes,
        rootHashHex: computedRoot,
      });
      return;
    }

    self.postMessage({
      type: "recv-verified-fsa",
      rootHashHex: computedRoot,
      totalBytes: recv.totalBytes,
    });
  } catch (err) {
    canceled = true;
    await cleanupReceiverOnCancel();
    self.postMessage({
      type: "worker-error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function cleanupReceiverOnCancel(): Promise<void> {
  if (!recv) return;
  const { access, opfsRoot, opfsFileName, opfsPortOpen } = recv;
  recv = null;
  try {
    if (opfsPortOpen && opfsPort) {
      await callOpfsPort({ type: "abort" }).catch(() => {});
    } else {
      access?.close();
      await opfsRoot?.removeEntry(opfsFileName);
    }
  } catch {
    // ignore cleanup errors
  }
}

function flushCloseReceiverForResume(): void {
  if (!recv) return;
  const { access, opfsPortOpen } = recv;
  recv = null;
  try {
    if (opfsPortOpen && opfsPort) {
      opfsPort.postMessage({ type: "close", id: 0 });
    } else {
      access?.flush();
      access?.close();
    }
  } catch {
    // ignore close errors
  }
}

// Re-export SMALL_FILE_THRESHOLD marker reference to keep pack threshold aligned
void SMALL_FILE_THRESHOLD;

function attachBroadcastPeerChannels(peerId: string, dcs: RTCDataChannel[]): void {
  const existingPeer = broadcast?.peers.get(peerId);
  if (existingPeer) {
    existingPeer.channels = dcs;
    existingPeer.openCount = 0;
  } else {
    pendingBroadcastChannels.set(peerId, dcs);
  }
  let openCount = 0;
  let reported = false;
  for (const dc of dcs) {
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = LOW_THRESHOLD_BYTES;
    const onOpen = () => {
      openCount += 1;
      const pState = broadcast?.peers.get(peerId);
      if (pState) {
        pState.channels = dcs;
        pState.openCount = openCount;
      }
      if (!reported && openCount >= dcs.length) {
        reported = true;
        self.postMessage({ type: "broadcast-peer-channels-open", peerId });
      }
    };
    if (dc.readyState === "open") onOpen();
    else dc.onopen = onOpen;
  }
}

async function readDescriptorFromSource(
  d: StreamBlockDescriptor,
  packs: VirtualPack[],
): Promise<Uint8Array> {
  if (d.isPack) {
    return await readPackSlice(packs[d.packIndex]!, d.byteOffsetInStream, d.byteLength);
  }
  const ab = await d.largeFile!
    .slice(d.byteOffsetInStream, d.byteOffsetInStream + d.byteLength)
    .arrayBuffer();
  return new Uint8Array(ab);
}

function refreshBroadcastPacing(b: BroadcastSession): void {
  const decisions = computeBroadcastPeerPacing(Array.from(b.peers.values()));
  for (const [pid, d] of decisions) {
    const p = b.peers.get(pid);
    if (!p) continue;
    p.creditCap = d.creditCap;
    p.highWaterBytes = d.highWaterBytes;
    p.lowThresholdBytes = d.lowThresholdBytes;
    p.chunkYieldMs = d.chunkYieldMs;
    p.paced = d.paced;
    for (const dc of p.channels) {
      if (dc.readyState === "open") {
        try {
          dc.bufferedAmountLowThreshold = d.lowThresholdBytes;
        } catch {
          // Ignore closing channel
        }
      }
    }
  }
}

async function runBroadcastBundle(
  msg: Extract<WorkerCommand, { type: "start-broadcast-bundle" }>,
): Promise<void> {
  try {
    canceled = false;
    paused = false;
    const { descriptors, packs } = buildDescriptors(msg.manifestEntries, msg.packTotalBytes, msg.files);
    const totalBlocks = descriptors.length;
    const ring = new BoundedBroadcastRing<Uint8Array>(8);
    const peersMap = new Map<string, BroadcastPeerState>();

    for (const pid of msg.peerIds) {
      ring.registerPeer(pid, 0);
      const chans = pendingBroadcastChannels.get(pid) ?? [];
      pendingBroadcastChannels.delete(pid);
      peersMap.set(pid, {
        peerId: pid,
        channels: chans,
        openCount: chans.filter((c) => c.readyState === "open").length,
        credits: new CreditWindow(msg.initialCredits, DEFAULT_CREDIT_WINDOW_BLOCKS),
        payloadBytes: msg.payloadBytes,
        started: false,
        dropped: false,
        done: false,
        sentBytes: 0,
        sentBlocks: 0,
        nextCursor: 0,
        ewmaBps: 0,
        waitStalls: 0,
        paced: false,
        creditCap: DEFAULT_CREDIT_WINDOW_BLOCKS,
        highWaterBytes: BROADCAST_FAST_HIGH_WATER_BYTES,
        lowThresholdBytes: resolveBroadcastLowThreshold(BROADCAST_FAST_HIGH_WATER_BYTES),
        chunkYieldMs: 0,
      });
    }

    broadcast = {
      transferId: msg.transferId,
      descriptors,
      packs,
      blockHashesHex: new Array<string>(totalBlocks),
      ring,
      peers: peersMap,
      streamUseZstd: new Map<number, boolean>(),
      compressionMode: msg.compressionMode ?? "auto",
      linkCapacityBps: msg.linkCapacityBps && msg.linkCapacityBps > 0 ? msg.linkCapacityBps : 30_000_000,
      producerDone: false,
      producerError: null,
      waiters: [],
    };

    if (totalBlocks === 0) {
      broadcast.producerDone = true;
      wakeBroadcastWaiters();
      return;
    }

    for (let idx = 0; idx < totalBlocks; idx++) {
      if (canceled || !broadcast) return;
      // Keep producer within 6 blocks of the fastest active peer so RAM stays bounded
      // while NEVER blocking on lagging/stalled receivers.
      while (!canceled && broadcast) {
        const activePeers = Array.from(broadcast.peers.values()).filter((p) => !p.dropped && !p.done);
        if (activePeers.length === 0) {
          broadcast.producerDone = true;
          wakeBroadcastWaiters();
          return;
        }
        const fastestCursor = Math.max(...activePeers.map((p) => p.nextCursor));
        if (idx <= fastestCursor + 5) break;
        await waitBroadcastEvent();
      }
      if (canceled || !broadcast) return;

      const d = descriptors[idx]!;
      const view = await readDescriptorFromSource(d, packs);
      const hashHex = await hashPool.hashBlock(view);
      if (canceled || !broadcast) return;

      // Run adaptive Zstd compressibility check ONCE per stream in the producer
      if (!broadcast.streamUseZstd.has(d.streamIndex)) {
        let useZstd = false;
        const name = d.largeManifestEntry?.relativePath ?? "";
        if (
          !d.isPack &&
          broadcast.compressionMode !== "off" &&
          broadcast.linkCapacityBps <= COMPRESSION_MAX_LINK_BYTES_PER_SEC &&
          view.byteLength >= 64 * 1024 &&
          (broadcast.compressionMode === "on" || !shouldSkipCompressionByName(name))
        ) {
          try {
            if (!zstdCodec) zstdCodec = await getZstdCodec();
            const sample = view.subarray(0, Math.min(256 * 1024, view.byteLength));
            const t0 = performance.now();
            const comp = zstdCodec.compress(sample, 1);
            const decision = evaluateCompressionSample({
              rawLength: sample.byteLength,
              compressedLength: comp.byteLength,
              elapsedMs: performance.now() - t0,
              measuredLinkBytesPerSec: broadcast.linkCapacityBps,
              mode: broadcast.compressionMode,
              fileName: name,
            });
            useZstd = decision.enabled;
          } catch {
            useZstd = false;
          }
        }
        broadcast.streamUseZstd.set(d.streamIndex, useZstd);
      }

      broadcast.blockHashesHex[idx] = hashHex;
      self.postMessage({ type: "broadcast-block-hash", blockIndex: idx, hashHex });
      broadcast.ring.pushBlock(idx, view, hashHex);
      wakeBroadcastWaiters();
    }

    if (broadcast) {
      broadcast.producerDone = true;
      wakeBroadcastWaiters();
    }
  } catch (err) {
    if (broadcast) {
      broadcast.producerError = err instanceof Error ? err : new Error(String(err));
      broadcast.producerDone = true;
      wakeBroadcastWaiters();
    }
    self.postMessage({
      type: "worker-error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function pumpBroadcastPeer(peer: BroadcastPeerState): Promise<void> {
  const b = broadcast;
  if (!b) return;
  try {
    const startMs = performance.now();
    let lastEmit = startMs;
    let lastEmitBytes = 0;
    const totalPayloadBytes = b.descriptors.reduce((acc, d) => acc + d.byteLength, 0);
    const frameBuf = new Uint8Array(FRAME_HEADER_LEN + peer.payloadBytes);
    const shouldAbortPeer = () => canceled || peer.dropped;
    let lastProgressBytes = 0;
    let lastProgressAt = startMs;

    if (b.descriptors.length === 0) {
      const dc = await pickOpenChannel(
        peer.channels,
        FRAME_HEADER_LEN,
        peer.highWaterBytes,
        shouldAbortPeer,
        undefined,
        peer.lowThresholdBytes,
      );
      if (dc && !shouldAbortPeer()) {
        encodeFrameHeaderInto(frameBuf, {
          frameType: FrameType.Data,
          flags: FRAME_FLAG_EOF,
          transferId: b.transferId,
          fileIndex: 0,
          offset: 0n,
          payloadLen: 0,
        });
        dc.send(frameBuf.subarray(0, FRAME_HEADER_LEN));
      }
      const rootHashHex = await hashPool.hashRoot([]);
      peer.done = true;
      refreshBroadcastPacing(b);
      self.postMessage({
        type: "broadcast-peer-send-finished",
        peerId: peer.peerId,
        rootHashHex,
        totalSent: 0,
      });
      wakeBroadcastWaiters();
      return;
    }

    while (!shouldAbortPeer() && peer.sentBlocks < b.descriptors.length) {
      while (
        !shouldAbortPeer() &&
        !b.ring.hasPendingForPeer(peer.peerId) &&
        !b.producerDone
      ) {
        await waitBroadcastEvent();
      }
      if (shouldAbortPeer()) return;
      if (b.producerError) throw b.producerError;

      refreshBroadcastPacing(b);
      // Respect dynamic inflight credit cap when slow peer is paced behind a fast peer
      while (!shouldAbortPeer() && DEFAULT_CREDIT_WINDOW_BLOCKS - peer.credits.current >= peer.creditCap) {
        await waitBroadcastEvent();
        refreshBroadcastPacing(b);
      }
      if (shouldAbortPeer()) return;

      const pulled = b.ring.pullNextForPeer(peer.peerId);
      if (!pulled) {
        if (b.producerDone) break;
        continue;
      }

      const okCredit = await peer.credits.acquire(1);
      if (!okCredit || shouldAbortPeer()) return;

      const desc = b.descriptors[pulled.blockIndex]!;
      let blockView: Uint8Array;
      if (pulled.source === "ring" && pulled.entry) {
        blockView = pulled.entry.payload;
      } else {
        // Yield cleanly so evicted disk re-reads for a lagging peer never starve fast peers
        await new Promise<void>((r) => setTimeout(r, 0));
        if (shouldAbortPeer()) return;
        blockView = await readDescriptorFromSource(desc, b.packs);
      }

      const useZstd = b.streamUseZstd.get(desc.streamIndex) === true;
      let pos = 0;
      const isFinalBlock = peer.sentBlocks === b.descriptors.length - 1;
      while (pos < blockView.byteLength) {
        if (shouldAbortPeer()) return;
        await waitIfPaused();
        if (shouldAbortPeer()) return;

        const chunkLen = Math.min(peer.payloadBytes, blockView.byteLength - pos);
        const rawSlice = blockView.subarray(pos, pos + chunkLen);
        let frameType: (typeof FrameType)[keyof typeof FrameType] = FrameType.Data;
        let payloadToSend = rawSlice;

        if (useZstd && zstdCodec && chunkLen >= 1024) {
          const compressed = zstdCodec.compress(rawSlice, 1);
          if (compressed.byteLength < rawSlice.byteLength && compressed.byteLength <= peer.payloadBytes) {
            frameType = FrameType.DataZstd;
            payloadToSend = compressed;
          }
        }

        const frameLen = FRAME_HEADER_LEN + payloadToSend.byteLength;
        const dc = await pickOpenChannel(
          peer.channels,
          frameLen,
          peer.highWaterBytes,
          shouldAbortPeer,
          (stalledMs) => {
            peer.waitStalls = Math.min(peer.waitStalls + 1, 20);
            refreshBroadcastPacing(b);
            const nowWait = performance.now();
            if (peer.sentBytes > lastProgressBytes) {
              lastProgressBytes = peer.sentBytes;
              lastProgressAt = nowWait;
            }
            if (stalledMs >= 15_000 && nowWait - lastProgressAt >= 15_000) {
              throw new Error("Stalled: peer stopped draining data");
            }
            return true;
          },
          peer.lowThresholdBytes,
        );
        if (!dc || shouldAbortPeer()) return;

        const isLastOverall = isFinalBlock && pos + chunkLen >= blockView.byteLength;
        encodeFrameHeaderInto(frameBuf, {
          frameType,
          flags: isLastOverall ? FRAME_FLAG_EOF : 0,
          transferId: b.transferId,
          fileIndex: desc.streamIndex,
          offset: BigInt(desc.byteOffsetInStream + pos),
          payloadLen: payloadToSend.byteLength,
        });
        frameBuf.set(payloadToSend, FRAME_HEADER_LEN);
        dc.send(frameLen === frameBuf.byteLength ? frameBuf : frameBuf.subarray(0, frameLen));

        pos += chunkLen;
        peer.sentBytes += chunkLen;
        lastProgressBytes = peer.sentBytes;
        lastProgressAt = performance.now();

        if (peer.chunkYieldMs > 0) {
          await new Promise<void>((r) => setTimeout(r, peer.chunkYieldMs));
        }

        const now = performance.now();
        if (now - lastEmit >= 200 || isLastOverall) {
          const dt = Math.max((now - lastEmit) / 1000, 0.05);
          const instBps = (peer.sentBytes - lastEmitBytes) / dt;
          peer.ewmaBps = peer.ewmaBps > 0 ? peer.ewmaBps * 0.6 + instBps * 0.4 : instBps;
          peer.waitStalls = Math.max(0, peer.waitStalls - 1);
          lastEmit = now;
          lastEmitBytes = peer.sentBytes;
          refreshBroadcastPacing(b);
          self.postMessage({
            type: "broadcast-peer-progress",
            peerId: peer.peerId,
            bytesTransferred: peer.sentBytes,
            speedBytesPerSec: peer.ewmaBps,
            verifiedBlocks: peer.sentBlocks + (pos >= blockView.byteLength ? 1 : 0),
            paced: peer.paced,
          });
        }
      }

      peer.sentBlocks += 1;
      peer.nextCursor = peer.sentBlocks;
      wakeBroadcastWaiters();
    }

    while (!b.producerDone && !shouldAbortPeer()) {
      await waitBroadcastEvent();
    }
    if (shouldAbortPeer()) return;
    if (b.producerError) throw b.producerError;

    const rootHashHex = await hashPool.hashRoot(b.blockHashesHex);
    peer.done = true;
    // Immediately release slow peers to full speed once a fast peer finishes
    refreshBroadcastPacing(b);
    self.postMessage({
      type: "broadcast-peer-send-finished",
      peerId: peer.peerId,
      rootHashHex,
      totalSent: totalPayloadBytes,
    });
    wakeBroadcastWaiters();
  } catch (err) {
    peer.dropped = true;
    refreshBroadcastPacing(b);
    wakeBroadcastWaiters();
    self.postMessage({
      type: "broadcast-peer-error",
      peerId: peer.peerId,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
