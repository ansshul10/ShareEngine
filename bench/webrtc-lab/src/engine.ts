import { encodeFrameHeaderInto, FRAME_HEADER_LEN, FrameType } from "./frame.js";
import type { MatrixCell } from "./matrix.js";

export interface WebRtcRunResult {
  id: string;
  stage: MatrixCell["stage"] | "stage_b_sustained";
  peerConnections: number;
  channelsPerPc: number;
  targetChunkBytes: number;
  effectivePayloadBytes: number;
  ordered: boolean;
  lowThresholdBytes: number;
  highWaterBytes: number;
  useWorker: boolean;
  transferableDcSupported: boolean;
  connectMs: number;
  hostPairVerified: boolean;
  candidateSummary: string;
  maxMessageSize: number;
  bytesTransferred: number;
  elapsedMs: number;
  goodputMbPerS: number;
  goodputMibPerS: number;
  goodputMbps: number;
  userAgent: string;
}

type SignalMessage =
  | { t: "join"; room: string; role: "sender" | "receiver" }
  | { t: "joined"; peerCount: number }
  | { t: "peerReady" }
  | { t: "startCell"; cell: MatrixCell }
  | { t: "cellReady"; cellId: string }
  | { t: "offer"; pcIndex: number; sdp: RTCSessionDescriptionInit }
  | { t: "answer"; pcIndex: number; sdp: RTCSessionDescriptionInit }
  | { t: "ice"; pcIndex: number; candidate: RTCIceCandidateInit | null }
  | { t: "finish" };

interface CtrlMessage {
  t: "ready" | "done" | "ack";
  bytesSent?: number;
  bytesReceived?: number;
  elapsedMs?: number;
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

export function detectTransferableDataChannel(): boolean {
  try {
    const pc = new RTCPeerConnection({ iceServers: [] });
    const dc = pc.createDataChannel("probe");
    const blob = new Blob(["self.onmessage = () => {};"], { type: "text/javascript" });
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url);
    try {
      worker.postMessage(dc, [dc as unknown as Transferable]);
      return true;
    } catch {
      return false;
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
      pc.close();
    }
  } catch {
    return false;
  }
}

async function inspectHostCandidatePair(
  pcs: RTCPeerConnection[],
): Promise<{ verified: boolean; summary: string; minMaxMsgSize: number }> {
  const deadline = performance.now() + 500;
  let lastResult = { verified: false, summary: "none", minMaxMsgSize: 65536 };

  while (performance.now() <= deadline) {
    let allHost = true;
    const pairs: string[] = [];
    let minMaxMsg = Number.POSITIVE_INFINITY;
    let sawNone = false;

    for (const pc of pcs) {
      const maxMsg = pc.sctp?.maxMessageSize;
      if (typeof maxMsg === "number" && Number.isFinite(maxMsg) && maxMsg > 0) {
        minMaxMsg = Math.min(minMaxMsg, maxMsg);
      }

      const stats = await pc.getStats();
      let selectedPairId: string | undefined;
      const candidates = new Map<string, { candidateType?: string }>();
      const candidatePairs: Array<{
        id: string;
        state?: string;
        nominated?: boolean;
        localCandidateId?: string;
        remoteCandidateId?: string;
      }> = [];

      stats.forEach((report) => {
        if (report.type === "transport") {
          const t = report as unknown as { selectedCandidatePairId?: string };
          if (t.selectedCandidatePairId) {
            selectedPairId = t.selectedCandidatePairId;
          }
        } else if (report.type === "local-candidate" || report.type === "remote-candidate") {
          const c = report as unknown as { id: string; candidateType?: string };
          candidates.set(c.id, c);
        } else if (report.type === "candidate-pair") {
          candidatePairs.push(
            report as unknown as {
              id: string;
              state?: string;
              nominated?: boolean;
              localCandidateId?: string;
              remoteCandidateId?: string;
            },
          );
        }
      });

      const pair =
        candidatePairs.find((p) => p.id === selectedPairId) ??
        candidatePairs.find((p) => p.nominated && p.state === "succeeded") ??
        candidatePairs.find((p) => p.state === "succeeded");

      if (!pair || !pair.localCandidateId || !pair.remoteCandidateId) {
        allHost = false;
        sawNone = true;
        pairs.push("none");
        continue;
      }

      const localType = candidates.get(pair.localCandidateId)?.candidateType ?? "unknown";
      const remoteType = candidates.get(pair.remoteCandidateId)?.candidateType ?? "unknown";
      pairs.push(`${localType}/${remoteType}`);
      if (localType !== "host" || remoteType !== "host") {
        allHost = false;
      }
    }

    lastResult = {
      verified: allHost && pairs.length === pcs.length,
      summary: pairs[0] ?? "unknown",
      minMaxMsgSize: Number.isFinite(minMaxMsg) ? minMaxMsg : 65536,
    };

    if (lastResult.verified || !sawNone) {
      return lastResult;
    }
    await new Promise((r) => setTimeout(r, 25));
  }

  return lastResult;
}

function connectWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error(`WebSocket connection failed: ${url}`));
  });
}

export async function runSenderMatrix(opts: {
  wsUrl: string;
  room: string;
  stageACells: MatrixCell[];
  buildStageBCells?:
    | ((stageAResults: WebRtcRunResult[], transferableDcSupported: boolean) => MatrixCell[])
    | undefined;
  durationMs: number;
  minBytes: number;
  onLog: (line: string) => void;
  onResult: (res: WebRtcRunResult) => void;
}): Promise<WebRtcRunResult[]> {
  const transferableDcSupported = detectTransferableDataChannel();
  opts.onLog(`Transferable RTCDataChannel supported: ${String(transferableDcSupported)}`);

  const ws = await connectWs(opts.wsUrl);
  const listeners = new Set<(msg: SignalMessage) => void>();
  ws.onmessage = (ev) => {
    const parsed = JSON.parse(String(ev.data)) as SignalMessage;
    for (const fn of listeners) fn(parsed);
  };

  const waitMsg = <T extends SignalMessage["t"]>(
    type: T,
    pred?: (m: Extract<SignalMessage, { t: T }>) => boolean,
  ): Promise<Extract<SignalMessage, { t: T }>> =>
    new Promise((resolve) => {
      const handler = (m: SignalMessage) => {
        if (m.t === type) {
          const typed = m as Extract<SignalMessage, { t: T }>;
          if (!pred || pred(typed)) {
            listeners.delete(handler);
            resolve(typed);
          }
        }
      };
      listeners.add(handler);
    });

  ws.send(JSON.stringify({ t: "join", room: opts.room, role: "sender" } satisfies SignalMessage));
  const joined = await waitMsg("joined");
  if (joined.peerCount < 2) {
    opts.onLog("Waiting for Receiver tab/device to join room...");
    await waitMsg("peerReady");
  }

  const results: WebRtcRunResult[] = [];
  for (let i = 0; i < opts.stageACells.length; i++) {
    const cell = opts.stageACells[i]!;
    opts.onLog(`[Stage A ${i + 1}/${opts.stageACells.length}] ${cell.id}...`);
    const res = await runSingleCellSender(
      ws,
      listeners,
      waitMsg,
      cell,
      opts.durationMs,
      opts.minBytes,
      transferableDcSupported,
    );
    results.push(res);
    opts.onResult(res);
    opts.onLog(
      `  -> ${res.goodputMbPerS.toFixed(1)} MB/s (${res.goodputMbps.toFixed(0)} Mbps), connect=${res.connectMs.toFixed(0)}ms, host/host=${String(res.hostPairVerified)}`,
    );
  }

  if (opts.buildStageBCells) {
    const stageBCells = opts.buildStageBCells(results, transferableDcSupported);
    for (let i = 0; i < stageBCells.length; i++) {
      const cell = stageBCells[i]!;
      opts.onLog(`[Stage B ${i + 1}/${stageBCells.length}] ${cell.id}...`);
      const res = await runSingleCellSender(
        ws,
        listeners,
        waitMsg,
        cell,
        opts.durationMs,
        opts.minBytes,
        transferableDcSupported,
      );
      results.push(res);
      opts.onResult(res);
      opts.onLog(
        `  -> ${res.goodputMbPerS.toFixed(1)} MB/s (${res.goodputMbps.toFixed(0)} Mbps), worker=${String(cell.useWorker)}`,
      );
    }

    const best = [...results].sort((a, b) => b.goodputMbPerS - a.goodputMbPerS)[0];
    if (best) {
      const sustainedCell: MatrixCell = {
        id: `sustained-${best.id}`,
        stage: "stage_b_thresholds",
        peerConnections: best.peerConnections,
        channelsPerPc: best.channelsPerPc,
        targetChunkBytes: best.targetChunkBytes,
        ordered: best.ordered,
        lowThresholdBytes: best.lowThresholdBytes,
        highWaterBytes: best.highWaterBytes,
        useWorker: best.useWorker,
      };
      opts.onLog(`[Sustained 5s check] ${sustainedCell.id}...`);
      const sustained = await runSingleCellSender(
        ws,
        listeners,
        waitMsg,
        sustainedCell,
        5000,
        opts.minBytes,
        transferableDcSupported,
      );
      sustained.stage = "stage_b_sustained";
      results.push(sustained);
      opts.onResult(sustained);
      opts.onLog(
        `  -> Sustained 5s: ${sustained.goodputMbPerS.toFixed(1)} MB/s (${sustained.goodputMbps.toFixed(0)} Mbps)`,
      );
    }
  }

  ws.send(JSON.stringify({ t: "finish" } satisfies SignalMessage));
  ws.close();
  return results;
}

async function runSingleCellSender(
  ws: WebSocket,
  listeners: Set<(msg: SignalMessage) => void>,
  waitMsg: <T extends SignalMessage["t"]>(
    type: T,
    pred?: (m: Extract<SignalMessage, { t: T }>) => boolean,
  ) => Promise<Extract<SignalMessage, { t: T }>>,
  cell: MatrixCell,
  durationMs: number,
  minBytes: number,
  transferableDcSupported: boolean,
): Promise<WebRtcRunResult> {
  ws.send(JSON.stringify({ t: "startCell", cell } satisfies SignalMessage));
  await waitMsg("cellReady", (m) => m.cellId === cell.id);
  const connectStart = performance.now();

  const pcs: RTCPeerConnection[] = [];
  const dataChannels: RTCDataChannel[] = [];
  let ctrlChannel!: RTCDataChannel;
  const openPromises: Promise<void>[] = [];
  const remoteDescSet: boolean[] = [];
  const pendingIce: Array<RTCIceCandidateInit[]> = [];
  const useWorker = cell.useWorker && transferableDcSupported;
  let senderWorker: Worker | null = null;

  for (let p = 0; p < cell.peerConnections; p++) {
    const pc = new RTCPeerConnection({ iceServers: [], iceCandidatePoolSize: 0 });
    pcs.push(pc);
    remoteDescSet.push(false);
    pendingIce.push([]);

    pc.onicecandidate = (ev) => {
      ws.send(
        JSON.stringify({
          t: "ice",
          pcIndex: p,
          candidate: ev.candidate ? ev.candidate.toJSON() : null,
        } satisfies SignalMessage),
      );
    };

    if (p === 0) {
      ctrlChannel = pc.createDataChannel("ctrl", { ordered: true });
      openPromises.push(
        new Promise((resolve) => {
          ctrlChannel.onopen = () => resolve();
        }),
      );
    }

    for (let c = 0; c < cell.channelsPerPc; c++) {
      const dc = pc.createDataChannel(`data-${p}-${c}`, { ordered: cell.ordered });
      dataChannels.push(dc);
      if (!useWorker) {
        dc.binaryType = "arraybuffer";
        dc.bufferedAmountLowThreshold = cell.lowThresholdBytes;
        openPromises.push(
          new Promise((resolve) => {
            dc.onopen = () => resolve();
          }),
        );
      }
    }
  }

  if (useWorker) {
    senderWorker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const workerRef = senderWorker;
    openPromises.push(
      new Promise((resolve, reject) => {
        const onMsg = (ev: MessageEvent<{ type: string }>) => {
          if (ev.data.type === "sender-channels-open") {
            workerRef.removeEventListener("message", onMsg);
            resolve();
          }
        };
        workerRef.addEventListener("message", onMsg);
        workerRef.onerror = (e) => reject(new Error(e.message));
      }),
    );
    // Transfer immediately upon creation before onopen or send() per WebRTC spec.
    senderWorker.postMessage(
      {
        type: "attach-sender",
        channels: dataChannels,
        lowThresholdBytes: cell.lowThresholdBytes,
      },
      dataChannels as unknown as Transferable[],
    );
  }

  const iceHandler = (m: SignalMessage) => {
    if (m.t === "ice" && m.candidate) {
      const pc = pcs[m.pcIndex];
      if (!pc) return;
      if (remoteDescSet[m.pcIndex]) {
        void pc.addIceCandidate(m.candidate);
      } else {
        pendingIce[m.pcIndex]?.push(m.candidate);
      }
    }
  };
  listeners.add(iceHandler);

  try {
    await Promise.all(
      pcs.map(async (pc, p) => {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        ws.send(JSON.stringify({ t: "offer", pcIndex: p, sdp: offer } satisfies SignalMessage));

        const ans = await waitMsg("answer", (m) => m.pcIndex === p);
        await pc.setRemoteDescription(ans.sdp);
        remoteDescSet[p] = true;
        for (const cand of pendingIce[p] ?? []) {
          await pc.addIceCandidate(cand);
        }
        pendingIce[p] = [];
      }),
    );

    await Promise.all(openPromises);
    const connectMs = performance.now() - connectStart;

    const { verified, summary, minMaxMsgSize } = await inspectHostCandidatePair(pcs);
    const clampedChunk = Math.min(minMaxMsgSize, cell.targetChunkBytes);
    const payloadBytes = Math.max(1024, clampedChunk - FRAME_HEADER_LEN);

    const receiverReady = new Promise<void>((resolve) => {
      const onMsg = (ev: MessageEvent<string>) => {
        const m = JSON.parse(ev.data) as CtrlMessage;
        if (m.t === "ready") {
          ctrlChannel.removeEventListener("message", onMsg);
          resolve();
        }
      };
      ctrlChannel.addEventListener("message", onMsg);
    });
    ctrlChannel.send(JSON.stringify({ t: "ready" } satisfies CtrlMessage));
    await receiverReady;

    const ackPromise = new Promise<CtrlMessage>((resolve) => {
      const onMsg = (ev: MessageEvent<string>) => {
        const m = JSON.parse(ev.data) as CtrlMessage;
        if (m.t === "ack") {
          ctrlChannel.removeEventListener("message", onMsg);
          resolve(m);
        }
      };
      ctrlChannel.addEventListener("message", onMsg);
    });

    const bytesSent =
      senderWorker !== null
        ? await startAttachedWorkerSender(senderWorker, payloadBytes, cell, durationMs, minBytes)
        : await sendOnMainThread(dataChannels, payloadBytes, cell, durationMs, minBytes);

    ctrlChannel.send(JSON.stringify({ t: "done", bytesSent } satisfies CtrlMessage));
    const ack = await ackPromise;

    const bytesTransferred = ack.bytesReceived ?? bytesSent;
    const elapsedMs = Math.max(ack.elapsedMs ?? durationMs, 0.001);
    const secs = elapsedMs / 1000;
    const mbPerS = bytesTransferred / 1_000_000 / secs;
    const mibPerS = bytesTransferred / (1024 * 1024) / secs;

    return {
      id: cell.id,
      stage: cell.stage,
      peerConnections: cell.peerConnections,
      channelsPerPc: cell.channelsPerPc,
      targetChunkBytes: cell.targetChunkBytes,
      effectivePayloadBytes: payloadBytes,
      ordered: cell.ordered,
      lowThresholdBytes: cell.lowThresholdBytes,
      highWaterBytes: cell.highWaterBytes,
      useWorker: cell.useWorker,
      transferableDcSupported,
      connectMs,
      hostPairVerified: verified,
      candidateSummary: summary,
      maxMessageSize: minMaxMsgSize,
      bytesTransferred,
      elapsedMs,
      goodputMbPerS: mbPerS,
      goodputMibPerS: mibPerS,
      goodputMbps: mbPerS * 8,
      userAgent: navigator.userAgent,
    };
  } finally {
    listeners.delete(iceHandler);
    senderWorker?.terminate();
    for (const pc of pcs) pc.close();
  }
}

async function sendOnMainThread(
  channels: RTCDataChannel[],
  payloadBytes: number,
  cell: MatrixCell,
  durationMs: number,
  minBytes: number,
): Promise<number> {
  const frameLen = FRAME_HEADER_LEN + payloadBytes;
  const startMs = performance.now();
  let totalBytesSent = 0;
  let stopping = false;
  let resolveStop!: () => void;
  const stopPromise = new Promise<void>((r) => {
    resolveStop = r;
  });

  const pump = async (dc: RTCDataChannel, idx: number): Promise<void> => {
    dc.bufferedAmountLowThreshold = cell.lowThresholdBytes;
    const frame = new Uint8Array(frameLen);
    frame.fill(0x5a, FRAME_HEADER_LEN);
    let offset = BigInt(idx) * 1_000_000_000n;

    while (!stopping) {
      if (dc.bufferedAmount + frameLen > cell.highWaterBytes) {
        await Promise.race([waitBufferedLow(dc), stopPromise]);
        if (stopping) break;
      }
      encodeFrameHeaderInto(frame, {
        frameType: FrameType.Data,
        flags: 0,
        transferId: 1,
        fileIndex: idx,
        offset,
        payloadLen: payloadBytes,
      });
      dc.send(frame);
      totalBytesSent += frameLen;
      offset += BigInt(payloadBytes);

      if (performance.now() - startMs >= durationMs && totalBytesSent >= minBytes) {
        stopping = true;
        resolveStop();
      }
    }
  };

  await Promise.all(channels.map((dc, idx) => pump(dc, idx)));
  return totalBytesSent;
}

function startAttachedWorkerSender(
  worker: Worker,
  payloadBytes: number,
  cell: MatrixCell,
  durationMs: number,
  minBytes: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const onMsg = (ev: MessageEvent<{ type: string; bytesSent?: number }>) => {
      if (ev.data.type === "sender-done") {
        worker.removeEventListener("message", onMsg);
        resolve(ev.data.bytesSent ?? 0);
      }
    };
    worker.addEventListener("message", onMsg);
    worker.onerror = (err) => reject(new Error(err.message));
    worker.postMessage({
      type: "start-sender",
      payloadBytes,
      lowThresholdBytes: cell.lowThresholdBytes,
      highWaterBytes: cell.highWaterBytes,
      durationMs,
      minBytes,
    });
  });
}

export async function runReceiverLoop(opts: {
  wsUrl: string;
  room: string;
  onLog: (line: string) => void;
}): Promise<void> {
  const ws = await connectWs(opts.wsUrl);
  const listeners = new Set<(msg: SignalMessage) => void>();
  ws.onmessage = (ev) => {
    const parsed = JSON.parse(String(ev.data)) as SignalMessage;
    for (const fn of listeners) fn(parsed);
  };

  ws.send(JSON.stringify({ t: "join", room: opts.room, role: "receiver" } satisfies SignalMessage));
  opts.onLog(`Receiver joined room "${opts.room}". Waiting for Sender matrix cells...`);

  const queue: MatrixCell[] = [];
  let active = false;

  const processNext = async () => {
    if (active) return;
    const cell = queue.shift();
    if (!cell) return;
    active = true;
    try {
      await runSingleCellReceiver(ws, listeners, cell);
      opts.onLog(`Completed receiver cell ${cell.id}`);
    } catch (err) {
      opts.onLog(`Receiver cell ${cell.id} failed: ${String(err)}`);
    } finally {
      active = false;
      void processNext();
    }
  };

  listeners.add((msg) => {
    if (msg.t === "startCell") {
      queue.push(msg.cell);
      void processNext();
    } else if (msg.t === "finish") {
      opts.onLog("Sender signaled matrix completion.");
    }
  });
}

async function runSingleCellReceiver(
  ws: WebSocket,
  listeners: Set<(msg: SignalMessage) => void>,
  cell: MatrixCell,
): Promise<void> {
  const pcs: RTCPeerConnection[] = [];
  const remoteDescSet: boolean[] = [];
  const pendingIce: Array<RTCIceCandidateInit[]> = [];
  let ctrlChannel: RTCDataChannel | null = null;
  let bytesReceived = 0;
  let firstByteAt: number | null = null;
  let expectedTotal: number | null = null;
  let acked = false;

  let resolveDone!: () => void;
  const donePromise = new Promise<void>((r) => {
    resolveDone = r;
  });

  const maybeFinish = () => {
    if (!acked && expectedTotal !== null && bytesReceived >= expectedTotal && ctrlChannel !== null) {
      acked = true;
      const elapsedMs = firstByteAt === null ? 0.001 : Math.max(performance.now() - firstByteAt, 0.001);
      ctrlChannel.send(
        JSON.stringify({
          t: "ack",
          bytesReceived,
          elapsedMs,
        } satisfies CtrlMessage),
      );
      resolveDone();
    }
  };

  let channelsOpened = 0;
  const expectedChannels = 1 + cell.peerConnections * cell.channelsPerPc;
  let resolveAllOpen!: () => void;
  const allOpenPromise = new Promise<void>((r) => {
    resolveAllOpen = r;
  });

  for (let p = 0; p < cell.peerConnections; p++) {
    const pc = new RTCPeerConnection({ iceServers: [], iceCandidatePoolSize: 0 });
    pcs.push(pc);
    remoteDescSet.push(false);
    pendingIce.push([]);

    pc.onicecandidate = (ev) => {
      ws.send(
        JSON.stringify({
          t: "ice",
          pcIndex: p,
          candidate: ev.candidate ? ev.candidate.toJSON() : null,
        } satisfies SignalMessage),
      );
    };

    pc.ondatachannel = (ev) => {
      const dc = ev.channel;
      dc.binaryType = "arraybuffer";
      if (dc.label === "ctrl") {
        ctrlChannel = dc;
        dc.onmessage = (msgEv: MessageEvent<string>) => {
          const m = JSON.parse(msgEv.data) as CtrlMessage;
          if (m.t === "ready") {
            dc.send(JSON.stringify({ t: "ready" } satisfies CtrlMessage));
          } else if (m.t === "done" && typeof m.bytesSent === "number") {
            expectedTotal = m.bytesSent;
            maybeFinish();
          }
        };
      } else {
        dc.onmessage = (msgEv: MessageEvent<ArrayBuffer>) => {
          if (firstByteAt === null) {
            firstByteAt = performance.now();
          }
          bytesReceived += msgEv.data.byteLength;
          maybeFinish();
        };
      }

      const markOpen = () => {
        channelsOpened += 1;
        if (channelsOpened >= expectedChannels) {
          resolveAllOpen();
        }
      };
      if (dc.readyState === "open") {
        markOpen();
      } else {
        dc.onopen = markOpen;
      }
    };
  }

  const handler = (m: SignalMessage) => {
    if (m.t === "offer") {
      const pc = pcs[m.pcIndex];
      if (!pc) return;
      void (async () => {
        await pc.setRemoteDescription(m.sdp);
        remoteDescSet[m.pcIndex] = true;
        for (const cand of pendingIce[m.pcIndex] ?? []) {
          await pc.addIceCandidate(cand);
        }
        pendingIce[m.pcIndex] = [];

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        ws.send(
          JSON.stringify({
            t: "answer",
            pcIndex: m.pcIndex,
            sdp: answer,
          } satisfies SignalMessage),
        );
      })();
    } else if (m.t === "ice" && m.candidate) {
      const pc = pcs[m.pcIndex];
      if (!pc) return;
      if (remoteDescSet[m.pcIndex]) {
        void pc.addIceCandidate(m.candidate);
      } else {
        pendingIce[m.pcIndex]?.push(m.candidate);
      }
    }
  };
  listeners.add(handler);
  ws.send(JSON.stringify({ t: "cellReady", cellId: cell.id } satisfies SignalMessage));

  try {
    await allOpenPromise;
    await donePromise;
  } finally {
    listeners.delete(handler);
    await new Promise((r) => setTimeout(r, 30));
    for (const pc of pcs) pc.close();
  }
}
