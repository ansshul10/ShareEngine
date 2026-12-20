import type { PeerInfo, PeerSignalPayload, TransferFileMeta } from "$lib/proto/index.js";
import { DEFAULT_CHUNK_SIZE, FRAME_HEADER_LEN, MAX_CHUNK_SIZE } from "./frame.js";
import { extractSdpFingerprints, signText, verifyText, type DeviceIdentity } from "./identity.js";
import type { SignalingClient } from "./signaling.js";
import { diagnoseSpeed } from "$lib/state/speed-doctor.js";
import { formatBytes, formatMeasuredSpeed } from "$lib/state/format.js";
import {
  appendHistory,
  INITIAL_TRANSFER_VIEW,
  settingsStore,
  transferStore,
} from "$lib/state/stores.js";
import { isTransferActive, transitionTransfer } from "$lib/state/transfer-machine.js";

const DEFAULT_PEER_CONNECTIONS = 2;
const CONNECT_TIMEOUT_MS = 3000;

export interface SaveFilePickerWindow extends Window {
  showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>;
}

interface IncomingOfferContext {
  transferId: number;
  fromPeer: PeerInfo;
  file: TransferFileMeta;
  peerConnections: number;
  chunkBytes: number;
}

export class WebRtcTransferManager {
  private identity: DeviceIdentity;
  private signal: SignalingClient;
  private pcs: RTCPeerConnection[] = [];
  private ctrlChannel: RTCDataChannel | null = null;
  private worker: Worker | null = null;
  private fsaWritable: FileSystemWritableFileStream | null = null;
  private pendingOffer: IncomingOfferContext | null = null;
  private pendingSendFile: File | null = null;
  private activePeer: PeerInfo | null = null;
  private activeTransferId: number | null = null;
  private wakeLock: WakeLockSentinel | null = null;
  private lastUiEmitAt = 0;
  private lastAnnounceAt = 0;
  private remoteDescSet: boolean[] = [];
  private pendingIce: Array<RTCIceCandidateInit[]> = [];
  private connectTimer: number | null = null;
  private unsubSignal: (() => void) | null = null;
  private unsubBeforeUnload: (() => void) | null = null;

  constructor(identity: DeviceIdentity, signal: SignalingClient) {
    this.identity = identity;
    this.signal = signal;
    this.unsubSignal = this.signal.onSignal((fromId, rawPayload) => {
      void this.handlePeerSignal(fromId, rawPayload);
    });
    this.attachGuards();
  }

  private attachGuards(): void {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isTransferActive(transferStore.get().status)) {
        e.preventDefault();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    this.unsubBeforeUnload = () => window.removeEventListener("beforeunload", onBeforeUnload);
  }

  async sendFile(peer: PeerInfo, file: File): Promise<void> {
    if (isTransferActive(transferStore.get().status)) {
      throw new Error("A transfer is already active.");
    }

    const transferId = (crypto.getRandomValues(new Uint32Array(1))[0] ?? 1) || 1;
    const fileMeta: TransferFileMeta = {
      name: sanitizeFileName(file.name),
      size: file.size,
      mime: file.type || "application/octet-stream",
    };

    this.pendingSendFile = file;
    this.activePeer = peer;
    this.activeTransferId = transferId;

    transferStore.set({
      ...INITIAL_TRANSFER_VIEW,
      transferId,
      status: transitionTransfer({ status: "idle" }, { type: "OFFER" }).status,
      direction: "send",
      peer,
      file: fileMeta,
      totalBytes: file.size,
      peerConnections: DEFAULT_PEER_CONNECTIONS,
      liveAnnouncement: `Waiting for ${peer.name} to accept ${fileMeta.name}`,
    });

    const offerMsg: PeerSignalPayload = {
      kind: "transferOffer",
      transferId,
      file: fileMeta,
      peerConnections: DEFAULT_PEER_CONNECTIONS,
      chunkBytes: DEFAULT_CHUNK_SIZE,
    };
    this.signal.sendSignal(peer.deviceId, offerMsg);
  }

  /**
   * Section 15.2: `pickerPromise` MUST be created synchronously inside the Accept click
   * handler before any `await` when `showSaveFilePicker` is available.
   */
  async acceptIncoming(
    pickerPromise: Promise<FileSystemFileHandle> | null,
  ): Promise<void> {
    const offer = this.pendingOffer;
    if (!offer) return;

    let fileHandle: FileSystemFileHandle | null = null;
    if (pickerPromise !== null) {
      try {
        fileHandle = await pickerPromise;
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        fileHandle = null;
      }
    }

    let storageMode: "fsa" | "opfs" = "opfs";
    if (fileHandle !== null) {
      this.fsaWritable = await fileHandle.createWritable({ keepExistingData: false });
      storageMode = "fsa";
    }

    const cur = transferStore.get();
    const accepted = transitionTransfer({ status: cur.status }, { type: "ACCEPT" });
    transferStore.update((s) => ({
      ...s,
      status: accepted.status,
      savedViaFsa: storageMode === "fsa",
      liveAnnouncement: `Connecting to ${offer.fromPeer.name} to receive ${offer.file.name}`,
    }));

    this.setupReceiverWorkerAndPeerConnections(offer, storageMode);
  }

  declineIncoming(): void {
    const offer = this.pendingOffer;
    if (!offer) return;
    this.signal.sendSignal(offer.fromPeer.deviceId, {
      kind: "transferDecline",
      transferId: offer.transferId,
    } satisfies PeerSignalPayload);

    this.cleanupSession("canceled", null);
  }

  pauseActive(): void {
    const cur = transferStore.get();
    if (cur.status !== "transferring") return;
    const next = transitionTransfer({ status: cur.status }, { type: "PAUSE" });
    this.worker?.postMessage({ type: "pause" });
    this.sendCtrl({ t: "pause" });
    transferStore.update((s) => ({ ...s, status: next.status }));
  }

  resumeActive(): void {
    const cur = transferStore.get();
    if (cur.status !== "paused") return;
    const next = transitionTransfer({ status: cur.status }, { type: "RESUME" });
    this.worker?.postMessage({ type: "resume" });
    this.sendCtrl({ t: "resume" });
    transferStore.update((s) => ({ ...s, status: next.status }));
  }

  cancelActive(): void {
    const cur = transferStore.get();
    if (!isTransferActive(cur.status)) return;
    if (this.activePeer && this.activeTransferId !== null) {
      this.signal.sendSignal(this.activePeer.deviceId, {
        kind: "transferCancel",
        transferId: this.activeTransferId,
      } satisfies PeerSignalPayload);
    }
    this.worker?.postMessage({ type: "cancel" });
    this.recordHistory("canceled");
    this.cleanupSession("canceled", null);
  }

  resetToIdle(): void {
    const url = transferStore.get().downloadUrl;
    if (url) URL.revokeObjectURL(url);
    transferStore.set(INITIAL_TRANSFER_VIEW);
  }

  private async handlePeerSignal(fromId: string, rawPayload: unknown): Promise<void> {
    if (!rawPayload || typeof rawPayload !== "object") return;
    const msg = rawPayload as PeerSignalPayload;

    switch (msg.kind) {
      case "transferOffer": {
        if (isTransferActive(transferStore.get().status)) {
          this.signal.sendSignal(fromId, {
            kind: "transferDecline",
            transferId: msg.transferId,
          } satisfies PeerSignalPayload);
          return;
        }
        const fromPeer: PeerInfo = {
          deviceId: fromId,
          name: "Nearby Device",
          kind: "unknown",
          browser: "Browser",
          caps: { web: true },
          pubKey: "",
        };
        const knownPeer = findKnownPeer(fromId) ?? fromPeer;

        // Section 15.2: Run navigator.storage.estimate() when incoming modal renders (NOT after Accept)
        let availableBytes: number | null = null;
        let insufficient = false;
        if (navigator.storage?.estimate) {
          try {
            const est = await navigator.storage.estimate();
            if (typeof est.quota === "number" && typeof est.usage === "number") {
              availableBytes = Math.max(0, est.quota - est.usage);
              insufficient = availableBytes < msg.file.size;
            }
          } catch {
            // ignore estimate restriction
          }
        }

        const safeName = sanitizeFileName(msg.file.name);
        const safeFile: TransferFileMeta = { ...msg.file, name: safeName };

        this.pendingOffer = {
          transferId: msg.transferId,
          fromPeer: knownPeer,
          file: safeFile,
          peerConnections: Math.max(1, Math.min(8, msg.peerConnections)),
          chunkBytes: msg.chunkBytes,
        };
        this.activePeer = knownPeer;
        this.activeTransferId = msg.transferId;

        transferStore.set({
          ...INITIAL_TRANSFER_VIEW,
          transferId: msg.transferId,
          status: transitionTransfer({ status: "idle" }, { type: "OFFER" }).status,
          direction: "receive",
          peer: knownPeer,
          file: safeFile,
          totalBytes: safeFile.size,
          peerConnections: this.pendingOffer.peerConnections,
          storageAvailableBytes: availableBytes,
          storageInsufficient: insufficient,
          liveAnnouncement: `Incoming file ${safeFile.name} (${formatBytes(safeFile.size)}) from ${knownPeer.name}`,
        });
        break;
      }

      case "transferAccept": {
        if (msg.transferId !== this.activeTransferId || !this.pendingSendFile || !this.activePeer) {
          return;
        }
        const cur = transferStore.get();
        if (cur.status !== "offered") return;
        const accepted = transitionTransfer({ status: cur.status }, { type: "ACCEPT" });
        transferStore.update((s) => ({ ...s, status: accepted.status }));
        await this.startSenderWebRtc(this.activePeer, this.pendingSendFile, msg.transferId);
        break;
      }

      case "transferDecline": {
        if (msg.transferId !== this.activeTransferId) return;
        this.recordHistory("canceled");
        this.cleanupSession("canceled", "Recipient declined the transfer.");
        break;
      }

      case "transferCancel": {
        if (msg.transferId !== this.activeTransferId) return;
        this.worker?.postMessage({ type: "cancel" });
        this.recordHistory("canceled");
        this.cleanupSession("canceled", "Transfer was canceled by peer.");
        break;
      }

      case "rtcOffer": {
        if (msg.transferId !== this.activeTransferId) return;
        const pc = this.pcs[msg.pcIndex];
        if (!pc) return;
        const sigMatch = msg.sdp.match(/^a=x-se-sig:([^\r\n]+)/m);
        const cleanOfferSdp = msg.sdp.replace(/^a=x-se-sig:[^\r\n]+\r?\n/gm, "");
        const peer = findKnownPeer(fromId);
        if (peer?.pubKey && sigMatch?.[1]) {
          const valid = await verifyText(
            peer.pubKey,
            extractSdpFingerprints(cleanOfferSdp),
            sigMatch[1],
          );
          if (!valid) {
            this.recordHistory("failed");
            this.cleanupSession("failed", "Peer DTLS fingerprint signature failed verification.");
            return;
          }
        }
        await pc.setRemoteDescription({ type: "offer", sdp: cleanOfferSdp });
        this.remoteDescSet[msg.pcIndex] = true;
        for (const cand of this.pendingIce[msg.pcIndex] ?? []) {
          await pc.addIceCandidate(cand);
        }
        this.pendingIce[msg.pcIndex] = [];

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (answer.sdp) {
          const fpSig = await signText(this.identity, extractSdpFingerprints(answer.sdp));
          this.signal.sendSignal(fromId, {
            kind: "rtcAnswer",
            transferId: msg.transferId,
            pcIndex: msg.pcIndex,
            sdp: `${answer.sdp}a=x-se-sig:${fpSig}\r\n`,
          } satisfies PeerSignalPayload);
        }
        break;
      }

      case "rtcAnswer": {
        if (msg.transferId !== this.activeTransferId) return;
        const pc = this.pcs[msg.pcIndex];
        if (!pc) return;
        const sigMatch = msg.sdp.match(/^a=x-se-sig:([^\r\n]+)/m);
        const cleanSdp = msg.sdp.replace(/^a=x-se-sig:[^\r\n]+\r?\n/gm, "");
        const peer = findKnownPeer(fromId);
        if (peer?.pubKey && sigMatch?.[1]) {
          const valid = await verifyText(
            peer.pubKey,
            extractSdpFingerprints(cleanSdp),
            sigMatch[1],
          );
          if (!valid) {
            this.recordHistory("failed");
            this.cleanupSession("failed", "Peer DTLS fingerprint signature failed verification.");
            return;
          }
        }
        await pc.setRemoteDescription({ type: "answer", sdp: cleanSdp });
        this.remoteDescSet[msg.pcIndex] = true;
        for (const cand of this.pendingIce[msg.pcIndex] ?? []) {
          await pc.addIceCandidate(cand);
        }
        this.pendingIce[msg.pcIndex] = [];
        break;
      }

      case "rtcIce": {
        if (msg.transferId !== this.activeTransferId || !msg.candidate) return;
        const pc = this.pcs[msg.pcIndex];
        if (!pc) return;
        const cand = msg.candidate as unknown as RTCIceCandidateInit;
        if (this.remoteDescSet[msg.pcIndex]) {
          await pc.addIceCandidate(cand);
        } else {
          this.pendingIce[msg.pcIndex]?.push(cand);
        }
        break;
      }
    }
  }

  private buildRtcConfig(): RTCConfiguration {
    const allowStun = settingsStore.get().allowStun;
    if (allowStun) {
      return {
        iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
        iceCandidatePoolSize: 0,
      };
    }
    return {
      iceServers: [],
      iceCandidatePoolSize: 0,
    };
  }

  private setupReceiverWorkerAndPeerConnections(
    offer: IncomingOfferContext,
    storageMode: "fsa" | "opfs",
  ): void {
    const count = offer.peerConnections;
    const rtcCfg = this.buildRtcConfig();
    this.pcs = [];
    this.remoteDescSet = Array.from({ length: count }, () => false);
    this.pendingIce = Array.from({ length: count }, () => []);

    const worker = new Worker(new URL("./io-worker.ts", import.meta.url), { type: "module" });
    this.worker = worker;

    let ctrlOpen = false;
    let workerOpen = false;
    let recvInitSent = false;
    let recvReady = false;
    let iceVerified = false;
    let verifiedBadge: "Verified on your network" | "Router NAT path" | null = null;

    const maybeStartReceiving = async () => {
      if (!ctrlOpen || !workerOpen) return;
      this.clearConnectTimer();

      if (!recvInitSent) {
        recvInitSent = true;
        const check = await verifyCandidatePairs(this.pcs, settingsStore.get().allowStun);
        if (!check.ok) {
          const diag = diagnoseSpeed({ nonHostCandidatePair: true });
          this.recordHistory("failed");
          this.cleanupSession("failed", diag?.message ?? "Non-local network path rejected.", diag);
          return;
        }
        verifiedBadge = check.badge;
        worker.postMessage({
          type: "start-recv",
          transferId: offer.transferId,
          totalBytes: offer.file.size,
          fileName: offer.file.name,
          storageMode,
        });
      }

      if (!recvReady || iceVerified) return;
      iceVerified = true;

      await this.acquireWakeLock();
      transferStore.update((s) => ({
        ...s,
        status: transitionTransfer({ status: s.status }, { type: "START" }).status,
        pathBadge: verifiedBadge,
      }));
      this.sendCtrl({ t: "recv-ready" });
    };

    this.startConnectTimer(() =>
      `recv(ctrl=${ctrlOpen},worker=${workerOpen},ready=${recvReady},pcs=${this.pcs.map((p) => p.iceConnectionState).join(",")})`,
    );

    worker.onmessage = (ev: MessageEvent<{ type: string; [key: string]: unknown }>) => {
      const m = ev.data;
      if (m.type === "channels-open") {
        workerOpen = true;
        void maybeStartReceiving();
      } else if (m.type === "recv-ready") {
        recvReady = true;
        void maybeStartReceiving();
      } else if (m.type === "fsa-write-block") {
        const offset = Number(m.offset);
        const buf = m.buffer as ArrayBuffer;
        void (async () => {
          try {
            await this.fsaWritable?.write({
              type: "write",
              position: offset,
              data: new Uint8Array(buf),
            });
            worker.postMessage({ type: "fsa-write-ack" });
          } catch (err) {
            this.recordHistory("failed");
            this.cleanupSession("failed", err instanceof Error ? err.message : String(err));
          }
        })();
      } else if (m.type === "progress") {
        this.handleProgress(Number(m.bytesTransferred), Number(m.speedBytesPerSec));
      } else if (m.type === "recv-done-fsa") {
        void (async () => {
          await this.fsaWritable?.close();
          this.fsaWritable = null;
          this.finishTransfer(Number(m.totalBytes));
        })();
      } else if (m.type === "recv-done-opfs") {
        void this.finalizeOpfsDownload(String(m.opfsFileName), offer.file.name, Number(m.totalBytes));
      } else if (m.type === "worker-error") {
        const msg = String(m.message);
        this.sendCtrl({ t: "error", message: msg });
        this.recordHistory("failed");
        this.cleanupSession("failed", msg);
      }
    };

    for (let p = 0; p < count; p++) {
      const pc = new RTCPeerConnection(rtcCfg);
      this.pcs.push(pc);
      pc.onicecandidate = (ev) => {
        this.signal.sendSignal(offer.fromPeer.deviceId, {
          kind: "rtcIce",
          transferId: offer.transferId,
          pcIndex: p,
          candidate: ev.candidate ? (ev.candidate.toJSON() as Record<string, unknown>) : null,
        } satisfies PeerSignalPayload);
      };
      pc.ondatachannel = (ev) => {
        const dc = ev.channel;
        if (dc.label === "ctrl") {
          this.ctrlChannel = dc;
          dc.onopen = () => {
            ctrlOpen = true;
            void maybeStartReceiving();
          };
          dc.onmessage = (ctrlEv) => this.handleCtrlMessage(String(ctrlEv.data));
        } else {
          // Transfer each data channel immediately in its own ondatachannel tick before open/messages.
          worker.postMessage(
            {
              type: "attach-channel",
              role: "receiver",
              channel: dc,
              expectedCount: count,
            },
            [dc as unknown as Transferable],
          );
        }
      };
    }

    this.signal.sendSignal(offer.fromPeer.deviceId, {
      kind: "transferAccept",
      transferId: offer.transferId,
    } satisfies PeerSignalPayload);
  }

  private async startSenderWebRtc(
    peer: PeerInfo,
    file: File,
    transferId: number,
  ): Promise<void> {
    const count = DEFAULT_PEER_CONNECTIONS;
    const rtcCfg = this.buildRtcConfig();
    const dataChannels: RTCDataChannel[] = [];
    this.pcs = [];
    this.remoteDescSet = Array.from({ length: count }, () => false);
    this.pendingIce = Array.from({ length: count }, () => []);

    const worker = new Worker(new URL("./io-worker.ts", import.meta.url), { type: "module" });
    this.worker = worker;

    let ctrlOpen = false;
    let workerOpen = false;
    let receiverReady = false;
    let startedSend = false;

    const maybeStartSending = async () => {
      if (ctrlOpen && workerOpen) {
        this.clearConnectTimer();
      }
      if (!ctrlOpen || !workerOpen || !receiverReady || startedSend) return;
      startedSend = true;

      const check = await verifyCandidatePairs(this.pcs, settingsStore.get().allowStun);
      if (!check.ok) {
        const diag = diagnoseSpeed({ nonHostCandidatePair: true });
        this.recordHistory("failed");
        this.cleanupSession("failed", diag?.message ?? "Non-local network path rejected.", diag);
        return;
      }

      const maxMsg = Math.min(
        ...this.pcs.map((pc) => pc.sctp?.maxMessageSize ?? 65536),
        MAX_CHUNK_SIZE,
      );
      const targetChunk = Math.min(maxMsg, DEFAULT_CHUNK_SIZE);
      const payloadBytes = Math.max(1024, targetChunk - FRAME_HEADER_LEN);

      await this.acquireWakeLock();
      transferStore.update((s) => ({
        ...s,
        status: transitionTransfer({ status: s.status }, { type: "START" }).status,
        pathBadge: check.badge,
      }));
      worker.postMessage({
        type: "start-send",
        file,
        transferId,
        payloadBytes,
      });
    };

    worker.onmessage = (ev: MessageEvent<{ type: string; [key: string]: unknown }>) => {
      const m = ev.data;
      if (m.type === "channels-open") {
        workerOpen = true;
        void maybeStartSending();
      } else if (m.type === "progress") {
        this.handleProgress(Number(m.bytesTransferred), Number(m.speedBytesPerSec));
      } else if (m.type === "send-finished") {
        this.sendCtrl({ t: "send-finished" });
      } else if (m.type === "worker-error") {
        const msg = String(m.message);
        this.sendCtrl({ t: "error", message: msg });
        this.recordHistory("failed");
        this.cleanupSession("failed", msg);
      }
    };

    for (let p = 0; p < count; p++) {
      const pc = new RTCPeerConnection(rtcCfg);
      this.pcs.push(pc);
      pc.onicecandidate = (ev) => {
        this.signal.sendSignal(peer.deviceId, {
          kind: "rtcIce",
          transferId,
          pcIndex: p,
          candidate: ev.candidate ? (ev.candidate.toJSON() as Record<string, unknown>) : null,
        } satisfies PeerSignalPayload);
      };

      if (p === 0) {
        const ctrl = pc.createDataChannel("ctrl", { ordered: true });
        this.ctrlChannel = ctrl;
        ctrl.onopen = () => {
          ctrlOpen = true;
          void maybeStartSending();
        };
        ctrl.onmessage = (ctrlEv) => {
          const parsed = JSON.parse(String(ctrlEv.data)) as { t: string };
          if (parsed.t === "recv-ready") {
            receiverReady = true;
            void maybeStartSending();
          } else {
            this.handleCtrlMessage(String(ctrlEv.data));
          }
        };
      }

      // Phase 0 baseline: ordered:false, binaryType=arraybuffer, transferred immediately at creation
      const dc = pc.createDataChannel(`data-${p}`, { ordered: false });
      dataChannels.push(dc);
    }

    worker.postMessage(
      { type: "attach-channels", role: "sender", channels: dataChannels },
      dataChannels as unknown as Transferable[],
    );

    this.startConnectTimer(() =>
      `send(ctrl=${ctrlOpen},worker=${workerOpen},recvReady=${receiverReady},pcs=${this.pcs.map((p) => p.iceConnectionState).join(",")})`,
    );

    await Promise.all(
      this.pcs.map(async (pc, p) => {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (offer.sdp) {
          const fpSig = await signText(this.identity, extractSdpFingerprints(offer.sdp));
          this.signal.sendSignal(peer.deviceId, {
            kind: "rtcOffer",
            transferId,
            pcIndex: p,
            sdp: `${offer.sdp}a=x-se-sig:${fpSig}\r\n`,
          } satisfies PeerSignalPayload);
        }
      }),
    );
  }

  private handleCtrlMessage(raw: string): void {
    try {
      const m = JSON.parse(raw) as { t: string; totalBytes?: number; message?: string };
      if (m.t === "pause") {
        const cur = transferStore.get();
        if (cur.status === "transferring") {
          this.worker?.postMessage({ type: "pause" });
          transferStore.update((s) => ({
            ...s,
            status: transitionTransfer({ status: s.status }, { type: "PAUSE" }).status,
          }));
        }
      } else if (m.t === "resume") {
        const cur = transferStore.get();
        if (cur.status === "paused") {
          this.worker?.postMessage({ type: "resume" });
          transferStore.update((s) => ({
            ...s,
            status: transitionTransfer({ status: s.status }, { type: "RESUME" }).status,
          }));
        }
      } else if (m.t === "recv-ack" && typeof m.totalBytes === "number") {
        this.finishTransfer(m.totalBytes);
      } else if (m.t === "error") {
        this.recordHistory("failed");
        this.cleanupSession("failed", m.message ?? "Peer transfer failed.");
      }
    } catch {
      // ignore invalid control frames
    }
  }

  private sendCtrl(msg: Record<string, unknown>): void {
    if (this.ctrlChannel && this.ctrlChannel.readyState === "open") {
      this.ctrlChannel.send(JSON.stringify(msg));
    }
  }

  private handleProgress(bytesTransferred: number, speedBytesPerSec: number): void {
    const now = performance.now();
    const cur = transferStore.get();
    const finished = bytesTransferred >= cur.totalBytes;
    if (!finished && now - this.lastUiEmitAt < 250) return;
    this.lastUiEmitAt = now;

    const remaining = Math.max(0, cur.totalBytes - bytesTransferred);
    const etaSeconds = speedBytesPerSec > 0 ? remaining / speedBytesPerSec : null;
    const mbPerSec = speedBytesPerSec / 1_000_000;
    const diag = diagnoseSpeed({
      measuredMbPerS: mbPerSec,
      pageHidden: document.hidden,
    });

    let announcement = cur.liveAnnouncement;
    if (now - this.lastAnnounceAt >= 10_000) {
      this.lastAnnounceAt = now;
      const pct = cur.totalBytes > 0 ? Math.round((bytesTransferred / cur.totalBytes) * 100) : 100;
      const speedText = formatMeasuredSpeed(speedBytesPerSec, settingsStore.get().unit);
      announcement = `${pct}% transferred${speedText ? ` at ${speedText}` : ""}`;
    }

    transferStore.update((s) => ({
      ...s,
      bytesTransferred,
      speedBytesPerSec,
      etaSeconds,
      diagnosis: diag,
      liveAnnouncement: announcement,
    }));
  }

  private async finalizeOpfsDownload(
    opfsFileName: string,
    downloadName: string,
    totalBytes: number,
  ): Promise<void> {
    try {
      const root = await navigator.storage.getDirectory();
      const fh = await root.getFileHandle(opfsFileName);
      const file = await fh.getFile();
      const blobUrl = URL.createObjectURL(file);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = downloadName;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();

      transferStore.update((s) => ({
        ...s,
        downloadUrl: blobUrl,
        downloadName,
      }));
      // Schedule OPFS temp entry cleanup after download handoff while keeping blob URL until reset
      window.setTimeout(() => {
        void root.removeEntry(opfsFileName).catch(() => {});
      }, 60_000);
      this.finishTransfer(totalBytes);
    } catch (err) {
      this.recordHistory("failed");
      this.cleanupSession("failed", err instanceof Error ? err.message : String(err));
    }
  }

  private finishTransfer(totalBytes: number): void {
    const cur = transferStore.get();
    if (cur.status === "done") return;
    if (cur.direction === "receive") {
      this.sendCtrl({ t: "recv-ack", totalBytes });
    }
    this.recordHistory("done");
    const baseStatus =
      cur.status === "paused"
        ? transitionTransfer({ status: "paused" }, { type: "RESUME" }).status
        : cur.status;
    const doneState = transitionTransfer({ status: baseStatus }, { type: "COMPLETE" });
    this.clearConnectTimer();
    void this.releaseWakeLock();
    for (const pc of this.pcs) pc.close();
    this.pcs = [];
    this.ctrlChannel = null;
    this.worker?.terminate();
    this.worker = null;
    this.pendingOffer = null;
    this.pendingSendFile = null;

    transferStore.update((s) => ({
      ...s,
      status: doneState.status,
      bytesTransferred: totalBytes,
      etaSeconds: 0,
      liveAnnouncement: `Transfer complete: ${s.file?.name ?? "file"}`,
    }));
  }

  private startConnectTimer(_diagDetail?: () => string): void {
    this.clearConnectTimer();
    this.connectTimer = window.setTimeout(() => {
      const status = transferStore.get().status;
      if (status === "accepted") {
        const diag = diagnoseSpeed({ connectionTimedOut: true });
        this.recordHistory("failed");
        this.cleanupSession("failed", diag?.message ?? "Connection timed out after 3 seconds.", diag);
      }
    }, CONNECT_TIMEOUT_MS);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private recordHistory(finalStatus: "done" | "failed" | "canceled"): void {
    const cur = transferStore.get();
    if (!cur.file || !cur.direction) return;
    appendHistory({
      id: `${Date.now()}-${cur.transferId ?? 0}`,
      timestamp: Date.now(),
      direction: cur.direction,
      peerName: cur.peer?.name ?? "Nearby Device",
      fileName: cur.file.name,
      fileSize: cur.file.size,
      status: finalStatus,
      avgBytesPerSec: cur.speedBytesPerSec,
    });
  }

  private cleanupSession(
    finalStatus: "failed" | "canceled",
    errorMsg: string | null,
    diag = transferStore.get().diagnosis,
  ): void {
    this.clearConnectTimer();
    void this.releaseWakeLock();
    void this.fsaWritable?.abort().catch(() => {});
    this.fsaWritable = null;
    for (const pc of this.pcs) pc.close();
    this.pcs = [];
    this.ctrlChannel = null;
    this.worker?.terminate();
    this.worker = null;
    this.pendingOffer = null;
    this.pendingSendFile = null;

    transferStore.update((s) => ({
      ...s,
      status: finalStatus,
      error: errorMsg,
      diagnosis: diag,
      liveAnnouncement: errorMsg ?? `Transfer ${finalStatus}`,
    }));
  }

  private async acquireWakeLock(): Promise<void> {
    try {
      if ("wakeLock" in navigator) {
        this.wakeLock = await navigator.wakeLock.request("screen");
      }
    } catch {
      // ignore if battery-saver blocks wake lock
    }
  }

  private async releaseWakeLock(): Promise<void> {
    try {
      await this.wakeLock?.release();
    } catch {
      // ignore
    } finally {
      this.wakeLock = null;
    }
  }

  destroy(): void {
    this.clearConnectTimer();
    this.unsubSignal?.();
    this.unsubBeforeUnload?.();
    this.cleanupSession("canceled", null);
  }
}

async function verifyCandidatePairs(
  pcs: RTCPeerConnection[],
  allowStun: boolean,
): Promise<{ ok: boolean; badge: "Verified on your network" | "Router NAT path" | null }> {
  const deadline = performance.now() + 500;
  while (performance.now() <= deadline) {
    let sawNone = false;
    let allHost = true;
    let anySrflx = false;
    let anyRelay = false;

    for (const pc of pcs) {
      const stats = await pc.getStats();
      let selectedPairId: string | undefined;
      const candidates = new Map<string, { candidateType?: string }>();
      const pairs: Array<{
        id: string;
        state?: string;
        nominated?: boolean;
        localCandidateId?: string;
        remoteCandidateId?: string;
      }> = [];

      stats.forEach((rep) => {
        if (rep.type === "transport") {
          const t = rep as unknown as { selectedCandidatePairId?: string };
          if (t.selectedCandidatePairId) selectedPairId = t.selectedCandidatePairId;
        } else if (rep.type === "local-candidate" || rep.type === "remote-candidate") {
          const c = rep as unknown as { id: string; candidateType?: string };
          candidates.set(c.id, c);
        } else if (rep.type === "candidate-pair") {
          pairs.push(
            rep as unknown as {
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
        pairs.find((p) => p.id === selectedPairId) ??
        pairs.find((p) => p.nominated && p.state === "succeeded") ??
        pairs.find((p) => p.state === "succeeded");

      if (!pair || !pair.localCandidateId || !pair.remoteCandidateId) {
        sawNone = true;
        allHost = false;
        continue;
      }

      const lType = candidates.get(pair.localCandidateId)?.candidateType ?? "unknown";
      const rType = candidates.get(pair.remoteCandidateId)?.candidateType ?? "unknown";
      if (lType === "relay" || rType === "relay") anyRelay = true;
      if (lType === "srflx" || rType === "srflx") anySrflx = true;
      if (lType !== "host" || rType !== "host") allHost = false;
    }

    if (anyRelay) return { ok: false, badge: null };
    if (allHost) return { ok: true, badge: "Verified on your network" };
    if (!sawNone) {
      if (allowStun && anySrflx) return { ok: true, badge: "Router NAT path" };
      return { ok: false, badge: null };
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return { ok: false, badge: null };
}

export function sanitizeFileName(raw: string): string {
  // Strip drive prefixes, directory traversal, control chars, and Windows reserved names
  let clean = raw.replace(/^[a-zA-Z]:/, "").replace(/\\/g, "/");
  const parts = clean.split("/").filter((s) => s !== "" && s !== "." && s !== "..");
  clean = parts.at(-1) ?? "received-file";
  clean = [...clean].filter((ch) => ch.charCodeAt(0) >= 32).join("");
  clean = clean.replace(/[<>:"/|?*]/g, "_").trim();
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i.test(clean)) {
    clean = `_${clean}`;
  }
  if (!clean) return "received-file";
  return clean.slice(0, 200);
}

import { peersStore } from "$lib/state/stores.js";

function findKnownPeer(deviceId: string): PeerInfo | undefined {
  return peersStore.get().find((p) => p.deviceId === deviceId);
}
