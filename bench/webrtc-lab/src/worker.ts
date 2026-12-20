import { encodeFrameHeaderInto, FRAME_HEADER_LEN, FrameType } from "./frame.js";

interface AttachSenderMsg {
  type: "attach-sender";
  channels: RTCDataChannel[];
  lowThresholdBytes: number;
}

interface StartSenderMsg {
  type: "start-sender";
  payloadBytes: number;
  lowThresholdBytes: number;
  highWaterBytes: number;
  durationMs: number;
  minBytes: number;
}

interface AttachReceiverMsg {
  type: "attach-receiver";
  channels: RTCDataChannel[];
}

function waitBufferedLow(dc: RTCDataChannel): Promise<void> {
  return new Promise((resolve) => {
    const onLow = () => {
      dc.removeEventListener("bufferedamountlow", onLow);
      resolve();
    };
    dc.addEventListener("bufferedamountlow", onLow);
  });
}

let senderChannels: RTCDataChannel[] = [];
let recvBytes = 0;
let recvStartMs: number | null = null;
let expectedRecvTotal: number | null = null;
let recvDoneReported = false;

function maybeReportRecvDone(): void {
  if (!recvDoneReported && expectedRecvTotal !== null && recvBytes >= expectedRecvTotal) {
    recvDoneReported = true;
    const elapsedMs =
      recvStartMs === null ? 0.001 : Math.max(performance.now() - recvStartMs, 0.001);
    self.postMessage({ type: "recv-done", bytesReceived: recvBytes, elapsedMs });
  }
}

self.onmessage = (
  ev: MessageEvent<
    | AttachSenderMsg
    | StartSenderMsg
    | AttachReceiverMsg
    | { type: "set-expected-total"; total: number }
  >,
) => {
  const msg = ev.data;
  if (msg.type === "attach-sender") {
    senderChannels = msg.channels;
    let openCount = 0;
    const checkAllOpen = () => {
      openCount += 1;
      if (openCount >= senderChannels.length) {
        self.postMessage({ type: "sender-channels-open" });
      }
    };
    for (const dc of senderChannels) {
      dc.binaryType = "arraybuffer";
      dc.bufferedAmountLowThreshold = msg.lowThresholdBytes;
      if (dc.readyState === "open") {
        checkAllOpen();
      } else {
        dc.onopen = checkAllOpen;
      }
    }
    return;
  }

  if (msg.type === "start-sender") {
    void runWorkerSender(msg);
    return;
  }

  if (msg.type === "attach-receiver") {
    for (const dc of msg.channels) {
      dc.binaryType = "arraybuffer";
      dc.onmessage = (e: MessageEvent<ArrayBuffer>) => {
        if (recvStartMs === null) {
          recvStartMs = performance.now();
        }
        recvBytes += e.data.byteLength;
        maybeReportRecvDone();
      };
      if (dc.readyState === "open") {
        self.postMessage({ type: "recv-channel-open" });
      } else {
        dc.onopen = () => {
          self.postMessage({ type: "recv-channel-open" });
        };
      }
    }
    return;
  }

  if (msg.type === "set-expected-total") {
    expectedRecvTotal = msg.total;
    maybeReportRecvDone();
  }
};

async function runWorkerSender(msg: StartSenderMsg): Promise<void> {
  const frameLen = FRAME_HEADER_LEN + msg.payloadBytes;
  const startMs = performance.now();
  let totalBytesSent = 0;
  let stopping = false;
  let resolveStop!: () => void;
  const stopPromise = new Promise<void>((r) => {
    resolveStop = r;
  });

  const pumpChannel = async (dc: RTCDataChannel, idx: number): Promise<void> => {
    dc.bufferedAmountLowThreshold = msg.lowThresholdBytes;
    const frame = new Uint8Array(frameLen);
    frame.fill(0x5a, FRAME_HEADER_LEN);
    let offset = BigInt(idx) * 1_000_000_000n;

    while (!stopping) {
      if (dc.bufferedAmount + frameLen > msg.highWaterBytes) {
        await Promise.race([waitBufferedLow(dc), stopPromise]);
        if (stopping) break;
      }
      encodeFrameHeaderInto(frame, {
        frameType: FrameType.Data,
        flags: 0,
        transferId: 1,
        fileIndex: idx,
        offset,
        payloadLen: msg.payloadBytes,
      });
      dc.send(frame);
      totalBytesSent += frameLen;
      offset += BigInt(msg.payloadBytes);

      if (performance.now() - startMs >= msg.durationMs && totalBytesSent >= msg.minBytes) {
        stopping = true;
        resolveStop();
      }
    }
  };

  await Promise.all(senderChannels.map((dc, idx) => pumpChannel(dc, idx)));
  self.postMessage({ type: "sender-done", bytesSent: totalBytesSent });
}
