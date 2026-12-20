import {
  decodeFrameHeader,
  DEFAULT_BLOCK_SIZE,
  encodeFrameHeaderInto,
  FRAME_FLAG_EOF,
  FRAME_HEADER_LEN,
  FrameType,
} from "./frame.js";

const HIGH_WATER_BYTES = 4 * 1024 * 1024;
const LOW_THRESHOLD_BYTES = 1 * 1024 * 1024;
const MAX_IN_FLIGHT_FSA_WRITES = 4;

type WorkerCommand =
  | {
      type: "attach-channels";
      role: "sender" | "receiver";
      channels: RTCDataChannel[];
    }
  | {
      type: "attach-channel";
      role: "sender" | "receiver";
      channel: RTCDataChannel;
      expectedCount: number;
    }
  | {
      type: "start-send";
      file: File;
      transferId: number;
      payloadBytes: number;
    }
  | {
      type: "start-recv";
      transferId: number;
      totalBytes: number;
      fileName: string;
      storageMode: "opfs" | "fsa";
    }
  | { type: "fsa-write-ack" }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "cancel" };

interface PendingBlock {
  buf: Uint8Array;
  received: number;
  expected: number;
}

let channels: RTCDataChannel[] = [];
let openChannelCount = 0;
let expectedChannelCount = 0;
let paused = false;
let canceled = false;
let resumeResolvers: Array<() => void> = [];

function bindWorkerChannel(dc: RTCDataChannel, role: "sender" | "receiver"): void {
  dc.binaryType = "arraybuffer";
  dc.bufferedAmountLowThreshold = LOW_THRESHOLD_BYTES;
  if (role === "receiver") {
    dc.onmessage = (chunkEv: MessageEvent<ArrayBuffer>) => {
      void handleIncomingChunk(chunkEv.data);
    };
  }
  const markOpen = () => {
    openChannelCount += 1;
    if (expectedChannelCount > 0 && openChannelCount >= expectedChannelCount) {
      self.postMessage({ type: "channels-open" });
    }
  };
  if (dc.readyState === "open") {
    markOpen();
  } else {
    dc.onopen = markOpen;
  }
}

let recvState: {
  transferId: number;
  totalBytes: number;
  fileName: string;
  opfsFileName: string;
  storageMode: "opfs" | "fsa";
  access: FileSystemSyncAccessHandle | null;
  opfsRoot: FileSystemDirectoryHandle | null;
  blocks: Map<number, PendingBlock>;
  receivedBytes: number;
  startedAt: number | null;
  lastReportAt: number;
  eofSeen: boolean;
  inFlightFsa: number;
  fsaAckWaiters: Array<() => void>;
  finished: boolean;
} | null = null;

function waitBufferedLow(dc: RTCDataChannel): Promise<void> {
  if (dc.bufferedAmount <= LOW_THRESHOLD_BYTES || dc.readyState !== "open") {
    return Promise.resolve();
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
    // Safety fallback if a browser drops a bufferedamountlow edge under heavy Worker load
    const timer = setTimeout(finish, 200);
    dc.addEventListener("bufferedamountlow", finish);
    dc.addEventListener("close", finish);
  });
}

async function waitIfPaused(): Promise<void> {
  while (paused && !canceled) {
    await new Promise<void>((resolve) => {
      resumeResolvers.push(resolve);
    });
  }
}

function waitFsaCredit(): Promise<void> {
  if (!recvState || recvState.inFlightFsa < MAX_IN_FLIGHT_FSA_WRITES) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    recvState?.fsaAckWaiters.push(resolve);
  });
}

self.onmessage = (ev: MessageEvent<WorkerCommand>) => {
  const msg = ev.data;
  if (msg.type === "attach-channels") {
    channels = msg.channels;
    openChannelCount = 0;
    expectedChannelCount = msg.channels.length;
    paused = false;
    canceled = false;
    for (const dc of channels) {
      bindWorkerChannel(dc, msg.role);
    }
    return;
  }

  if (msg.type === "attach-channel") {
    if (channels.length === 0) {
      openChannelCount = 0;
      paused = false;
      canceled = false;
    }
    expectedChannelCount = msg.expectedCount;
    channels.push(msg.channel);
    bindWorkerChannel(msg.channel, msg.role);
    return;
  }

  if (msg.type === "start-send") {
    void runSender(msg.file, msg.transferId, msg.payloadBytes);
    return;
  }

  if (msg.type === "start-recv") {
    void initReceiver(msg.transferId, msg.totalBytes, msg.fileName, msg.storageMode);
    return;
  }

  if (msg.type === "fsa-write-ack") {
    if (recvState) {
      recvState.inFlightFsa = Math.max(0, recvState.inFlightFsa - 1);
      const next = recvState.fsaAckWaiters.shift();
      next?.();
      void maybeFinalizeReceiver();
    }
    return;
  }

  if (msg.type === "pause") {
    paused = true;
    return;
  }

  if (msg.type === "resume") {
    paused = false;
    const waiters = resumeResolvers;
    resumeResolvers = [];
    for (const w of waiters) w();
    return;
  }

  if (msg.type === "cancel") {
    canceled = true;
    paused = false;
    const waiters = resumeResolvers;
    resumeResolvers = [];
    for (const w of waiters) w();
    void cleanupReceiverOnCancel();
  }
};

async function runSender(file: File, transferId: number, payloadBytes: number): Promise<void> {
  try {
    const startMs = performance.now();
    let lastProgressAt = startMs;
    let totalSent = 0;

    if (file.size === 0) {
      const ch = channels[0];
      if (!ch) throw new Error("No open WebRTC data channel");
      const frame = new Uint8Array(FRAME_HEADER_LEN);
      encodeFrameHeaderInto(frame, {
        frameType: FrameType.Data,
        flags: FRAME_FLAG_EOF,
        transferId,
        fileIndex: 0,
        offset: 0n,
        payloadLen: 0,
      });
      ch.send(frame);
      self.postMessage({ type: "send-finished", totalSent: 0 });
      return;
    }

    const frameBuffers = channels.map(() => new Uint8Array(FRAME_HEADER_LEN + payloadBytes));
    let chCursor = 0;

    for (let blockStart = 0; blockStart < file.size; blockStart += DEFAULT_BLOCK_SIZE) {
      if (canceled) return;
      const blockEnd = Math.min(file.size, blockStart + DEFAULT_BLOCK_SIZE);
      const blockArrayBuf = await file.slice(blockStart, blockEnd).arrayBuffer();
      const blockView = new Uint8Array(blockArrayBuf);

      let pos = 0;
      while (pos < blockView.byteLength) {
        if (canceled) return;
        await waitIfPaused();
        if (canceled) return;

        const chunkLen = Math.min(payloadBytes, blockView.byteLength - pos);
        const frameLen = FRAME_HEADER_LEN + chunkLen;

        // Pick first open channel below high-water mark, advancing round-robin
        let pickedIdx = -1;
        for (let attempt = 0; attempt < channels.length; attempt++) {
          const idx = (chCursor + attempt) % channels.length;
          const candidate = channels[idx]!;
          if (candidate.readyState === "open" && candidate.bufferedAmount + frameLen <= HIGH_WATER_BYTES) {
            pickedIdx = idx;
            break;
          }
        }
        if (pickedIdx === -1) {
          await Promise.race(channels.map((c) => waitBufferedLow(c)));
          continue;
        }

        const dc = channels[pickedIdx]!;
        const frameBuf = frameBuffers[pickedIdx]!;
        chCursor = (pickedIdx + 1) % channels.length;

        const absOffset = blockStart + pos;
        const isLast = absOffset + chunkLen >= file.size;
        encodeFrameHeaderInto(frameBuf, {
          frameType: FrameType.Data,
          flags: isLast ? FRAME_FLAG_EOF : 0,
          transferId,
          fileIndex: 0,
          offset: BigInt(absOffset),
          payloadLen: chunkLen,
        });
        frameBuf.set(blockView.subarray(pos, pos + chunkLen), FRAME_HEADER_LEN);
        dc.send(frameLen === frameBuf.byteLength ? frameBuf : frameBuf.subarray(0, frameLen));

        pos += chunkLen;
        totalSent += chunkLen;

        const now = performance.now();
        if (now - lastProgressAt >= 200 || isLast) {
          const secs = Math.max((now - startMs) / 1000, 0.001);
          self.postMessage({
            type: "progress",
            bytesTransferred: totalSent,
            speedBytesPerSec: totalSent / secs,
          });
          lastProgressAt = now;
        }
      }
    }

    self.postMessage({ type: "send-finished", totalSent });
  } catch (err) {
    self.postMessage({
      type: "worker-error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function initReceiver(
  transferId: number,
  totalBytes: number,
  fileName: string,
  storageMode: "opfs" | "fsa",
): Promise<void> {
  try {
    let opfsRoot: FileSystemDirectoryHandle | null = null;
    let access: FileSystemSyncAccessHandle | null = null;
    const opfsFileName = `se-recv-${transferId}.bin`;

    if (storageMode === "opfs") {
      opfsRoot = await navigator.storage.getDirectory();
      const fh = await opfsRoot.getFileHandle(opfsFileName, { create: true });
      access = await fh.createSyncAccessHandle();
      if (totalBytes === 0) {
        access.truncate(0);
      }
    }

    recvState = {
      transferId,
      totalBytes,
      fileName,
      opfsFileName,
      storageMode,
      access,
      opfsRoot,
      blocks: new Map(),
      receivedBytes: 0,
      startedAt: null,
      lastReportAt: 0,
      eofSeen: false,
      inFlightFsa: 0,
      fsaAckWaiters: [],
      finished: false,
    };

    self.postMessage({ type: "recv-ready" });
  } catch (err) {
    self.postMessage({
      type: "worker-error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

const chunkWriteChain: { promise: Promise<void> } = { promise: Promise.resolve() };

function handleIncomingChunk(rawBuf: ArrayBuffer): Promise<void> {
  chunkWriteChain.promise = chunkWriteChain.promise.then(() => processIncomingChunk(rawBuf));
  return chunkWriteChain.promise;
}

async function processIncomingChunk(rawBuf: ArrayBuffer): Promise<void> {
  if (!recvState || canceled || recvState.finished) return;
  try {
    const view = new Uint8Array(rawBuf);
    const hdr = decodeFrameHeader(view);
    if (hdr.transferId !== recvState.transferId) return;

    if (recvState.startedAt === null) {
      recvState.startedAt = performance.now();
      recvState.lastReportAt = recvState.startedAt;
    }

    if ((hdr.flags & FRAME_FLAG_EOF) !== 0) {
      recvState.eofSeen = true;
    }

    const payload = view.subarray(FRAME_HEADER_LEN, FRAME_HEADER_LEN + hdr.payloadLen);
    let offset = Number(hdr.offset);
    let remaining = payload.byteLength;
    let payloadPos = 0;

    while (remaining > 0) {
      const blockIdx = Math.floor(offset / DEFAULT_BLOCK_SIZE);
      const inBlockOffset = offset % DEFAULT_BLOCK_SIZE;
      const expectedBlockLen = Math.min(
        DEFAULT_BLOCK_SIZE,
        recvState.totalBytes - blockIdx * DEFAULT_BLOCK_SIZE,
      );
      const writeLen = Math.min(remaining, expectedBlockLen - inBlockOffset);

      let block = recvState.blocks.get(blockIdx);
      if (!block) {
        block = {
          buf: new Uint8Array(expectedBlockLen),
          received: 0,
          expected: expectedBlockLen,
        };
        recvState.blocks.set(blockIdx, block);
      }

      block.buf.set(payload.subarray(payloadPos, payloadPos + writeLen), inBlockOffset);
      block.received += writeLen;
      recvState.receivedBytes += writeLen;
      offset += writeLen;
      payloadPos += writeLen;
      remaining -= writeLen;

      if (block.received >= block.expected) {
        recvState.blocks.delete(blockIdx);
        const blockByteOffset = blockIdx * DEFAULT_BLOCK_SIZE;
        if (recvState.storageMode === "opfs" && recvState.access) {
          recvState.access.write(block.buf, { at: blockByteOffset });
        } else if (recvState.storageMode === "fsa") {
          await waitFsaCredit();
          if (canceled || !recvState) return;
          recvState.inFlightFsa += 1;
          self.postMessage(
            {
              type: "fsa-write-block",
              offset: blockByteOffset,
              buffer: block.buf.buffer,
            },
            [block.buf.buffer],
          );
        }
      }
    }

    const now = performance.now();
    if (
      now - recvState.lastReportAt >= 200 ||
      recvState.receivedBytes >= recvState.totalBytes
    ) {
      const secs = Math.max((now - (recvState.startedAt ?? now)) / 1000, 0.001);
      self.postMessage({
        type: "progress",
        bytesTransferred: recvState.receivedBytes,
        speedBytesPerSec: recvState.receivedBytes / secs,
      });
      recvState.lastReportAt = now;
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

async function maybeFinalizeReceiver(): Promise<void> {
  if (!recvState || recvState.finished || canceled) return;
  const complete =
    recvState.totalBytes === 0
      ? recvState.eofSeen
      : recvState.receivedBytes >= recvState.totalBytes;
  if (!complete) return;

  if (recvState.storageMode === "fsa") {
    if (recvState.inFlightFsa > 0) return;
    recvState.finished = true;
    self.postMessage({ type: "recv-done-fsa", totalBytes: recvState.receivedBytes });
    return;
  }

  recvState.finished = true;
  if (recvState.access) {
    recvState.access.flush();
    recvState.access.close();
    recvState.access = null;
  }
  self.postMessage({
    type: "recv-done-opfs",
    opfsFileName: recvState.opfsFileName,
    totalBytes: recvState.receivedBytes,
  });
}

async function cleanupReceiverOnCancel(): Promise<void> {
  if (!recvState) return;
  const { access, opfsRoot, opfsFileName } = recvState;
  recvState = null;
  try {
    access?.close();
    await opfsRoot?.removeEntry(opfsFileName);
  } catch {
    // ignore cleanup errors
  }
}

