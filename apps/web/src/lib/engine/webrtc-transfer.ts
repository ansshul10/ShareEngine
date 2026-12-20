import type {
  PeerInfo,
  PeerSignalPayload,
  TransferFileMeta,
  TransferFingerprint,
  TransferManifestSummary,
} from "$lib/proto/index.js";
import { getZstdCodec } from "./compression.js";
import { parseCtrlMessage, type CtrlChannelMessage, type ManifestEntryWire } from "./control.js";
import { BlockBitmap } from "./block-bitmap.js";
import { DEFAULT_CREDIT_WINDOW_BLOCKS } from "./credit-window.js";
import { DirectoryTreeWriter } from "./disk-writer.js";
import { collectFromFileList, type CollectedBundle } from "./file-collector.js";
import {
  DEFAULT_BLOCK_SIZE,
  DEFAULT_CHUNK_SIZE,
  FRAME_HEADER_LEN,
  MAX_CHUNK_SIZE,
} from "./frame.js";
import { LazyBlake3Pool } from "./hash-pool.js";
import { extractSdpFingerprints, signText, verifyText, type DeviceIdentity } from "./identity.js";
import { buildSendPlan, readPackSlice, type SendPlan } from "./pack.js";
import {
  PROBE_STEPS,
  selectOptimalPeerConnections,
  type ProbeStepMeasurement,
} from "./probe.js";
import {
  buildFingerprintKey,
  deleteResumeRecord,
  findResumeRecord,
  listResumableTransfers,
  saveResumeRecord,
  updateResumeBitmap,
  type ResumeStorageMode,
  type ResumeTransferRecord,
} from "./resume-store.js";
import { sanitizeFileName, sanitizeRelativePath } from "./sanitize.js";
import type { SignalingClient } from "./signaling.js";
import { formatMeasuredSpeed } from "$lib/state/format.js";
import { computeLinkEfficiencyPct, diagnoseSpeed } from "$lib/state/speed-doctor.js";
import {
  appendHistory,
  INITIAL_TRANSFER_VIEW,
  peersStore,
  resumableStore,
  settingsStore,
  transferStore,
} from "$lib/state/stores.js";
import { isTransferActive, transitionTransfer } from "$lib/state/transfer-machine.js";

export { sanitizeFileName };

const CONNECT_TIMEOUT_MS = 3000;
const PROBE_THRESHOLD_BYTES = 4 * 1024 * 1024;
const PROBE_STEP_DURATION_MS = 250;
const MANIFEST_CHUNK_SIZE = 64;

export interface PickerWindow extends Window {
  showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>;
  showDirectoryPicker?: (options?: { mode?: "read" | "readwrite" }) => Promise<FileSystemDirectoryHandle>;
}

interface IncomingOfferContext {
  transferId: number;
  fromPeer: PeerInfo;
  file: TransferFileMeta;
  manifest: TransferManifestSummary;
  peerConnections: number;
  chunkBytes: number;
  resumeOfTransferId?: number | undefined;
  existingResume: ResumeTransferRecord | null;
}

interface PendingProbeSession {
  probeId: number;
  role: "sender" | "receiver";
  peer: PeerInfo;
  maxPeerConnections: number;
  durationMs: number;
  onStep?: ((measurement: ProbeStepMeasurement) => void) | undefined;
  resolve: (res: { chosenN: number; probeCapacityBps: number; measurements: ProbeStepMeasurement[] }) => void;
  reject: (err: Error) => void;
}

export class WebRtcTransferManager {
  private identity: DeviceIdentity;
  private signal: SignalingClient;
  private pcs: RTCPeerConnection[] = [];
  private ctrlChannel: RTCDataChannel | null = null;
  private worker: Worker | null = null;
  private fsaWritable: FileSystemWritableFileStream | null = null;
  private dirWriter: DirectoryTreeWriter | null = null;
  private pendingOffer: IncomingOfferContext | null = null;
  private pendingBundle: CollectedBundle | null = null;
  private pendingSendPlan: SendPlan | null = null;
  private pendingSummary: TransferManifestSummary | null = null;
  private activePeer: PeerInfo | null = null;
  private activeTransferId: number | null = null;
  private activeResumeKey: string | null = null;
  private senderPrecomputedHashes: Record<number, string> = {};
  private activeBitmapSaveTimer: number | null = null;
  private latestBitmapSnapshot: { key: string; b64: string; count: number; hashes: Record<number, string> } | null = null;
  private pendingVerifiedHashes: Record<number, string> = {};
  private lastCpuBusyRatio = 0;
  private lastWriteBacklog = 0;
  private wakeLock: WakeLockSentinel | null = null;
  private lastUiEmitAt = 0;
  private lastAnnounceAt = 0;
  private lastReprobeAt = 0;
  private remoteDescSet: boolean[] = [];
  private localSdpSent: boolean[] = [];
  private pendingIce: Array<RTCIceCandidateInit[]> = [];
  private connectTimer: number | null = null;
  private unsubSignal: (() => void) | null = null;
  private unsubGuards: (() => void) | null = null;
  private probeResolveStep: ((ack: { stepN: number; bytesReceived: number; elapsedMs: number }) => void) | null =
    null;
  private labProbe: PendingProbeSession | null = null;

  constructor(identity: DeviceIdentity, signal: SignalingClient) {
    this.identity = identity;
    this.signal = signal;
    this.unsubSignal = this.signal.onSignal((fromId, rawPayload) => {
      void this.handlePeerSignal(fromId, rawPayload);
    });
    this.attachGuards();
    void this.refreshResumableList();
  }

  async refreshResumableList(): Promise<void> {
    const list = await listResumableTransfers();
    resumableStore.set(list);
  }

  private attachGuards(): void {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isTransferActive(transferStore.get().status)) {
        e.preventDefault();
      }
    };
    const onVisibility = () => {
      const cur = transferStore.get();
      if (!isTransferActive(cur.status)) return;
      const diag = diagnoseSpeed({
        measuredMbPerS: cur.speedBytesPerSec ? cur.speedBytesPerSec / 1_000_000 : null,
        probeCapacityMbPerS: cur.probeCapacityBps ? cur.probeCapacityBps / 1_000_000 : null,
        best1sMbPerS: cur.best1sBps ? cur.best1sBps / 1_000_000 : null,
        efficiencyPct: cur.linkEfficiencyPct,
        cpuBound: this.lastCpuBusyRatio > 0.85,
        writeBacklog: this.lastWriteBacklog >= 8,
        pageHidden: document.hidden,
      });
      transferStore.update((s) => ({ ...s, diagnosis: diag }));
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("visibilitychange", onVisibility);
    this.unsubGuards = () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }

  async sendFile(peer: PeerInfo, file: File): Promise<void> {
    const bundle = collectFromFileList([file], false);
    await this.sendBundle(peer, bundle);
  }

  async sendBundle(
    peer: PeerInfo,
    bundle: CollectedBundle,
    resumeRecord?: ResumeTransferRecord,
  ): Promise<void> {
    if (isTransferActive(transferStore.get().status)) {
      throw new Error("A transfer is already active.");
    }
    if (bundle.entries.length === 0) {
      throw new Error("Select at least one file to send.");
    }

    const plan = buildSendPlan(bundle.entries);
    const fingerprint = await this.computeBundleFingerprint(bundle, plan);
    const totalBlocks = this.countTotalBlocks(plan);
    const useProbeCount = bundle.totalBytes >= PROBE_THRESHOLD_BYTES ? 8 : 2;
    const transferId = (crypto.getRandomValues(new Uint32Array(1))[0] ?? 1) || 1;

    const previewNames = bundle.entries.slice(0, 5).map((e) => e.relativePath);
    const summary: TransferManifestSummary = {
      isFolder: bundle.isFolder,
      rootName: bundle.rootName,
      entryCount: bundle.entries.length,
      totalBytes: bundle.totalBytes,
      blockSize: DEFAULT_BLOCK_SIZE,
      totalBlocks,
      packCount: plan.packs.length,
      smallFileCount: plan.smallFileCount,
      previewNames,
      fingerprint,
    };

    const fileMeta: TransferFileMeta = {
      name: bundle.rootName,
      size: bundle.totalBytes,
      mime: bundle.isFolder ? "application/x-directory" : (bundle.entries[0]?.mime || "application/octet-stream"),
    };

    this.pendingBundle = bundle;
    this.pendingSendPlan = plan;
    this.pendingSummary = summary;
    this.activePeer = peer;
    this.activeTransferId = transferId;
    this.activeResumeKey = buildFingerprintKey(fingerprint);
    this.senderPrecomputedHashes = {
      0: fingerprint.firstBlockHash,
      ...(totalBlocks > 1 ? { [totalBlocks - 1]: fingerprint.lastBlockHash } : {}),
    };

    transferStore.set({
      ...INITIAL_TRANSFER_VIEW,
      transferId,
      status: transitionTransfer({ status: "idle" }, { type: "OFFER" }).status,
      direction: "send",
      peer,
      file: fileMeta,
      manifest: summary,
      totalBytes: bundle.totalBytes,
      totalBlocks,
      peerConnections: useProbeCount,
      liveAnnouncement: `Waiting for ${peer.name} to accept ${bundle.rootName}`,
    });

    this.signal.sendSignal(peer.deviceId, {
      kind: "transferOffer",
      transferId,
      file: fileMeta,
      peerConnections: useProbeCount,
      chunkBytes: DEFAULT_CHUNK_SIZE,
      manifest: summary,
      ...(resumeRecord ? { resumeOfTransferId: resumeRecord.transferId } : {}),
    } satisfies PeerSignalPayload);
  }

  /**
   * Section 15.2: `pickerPromise` MUST already be invoked synchronously inside the user
   * click handler before calling this async method.
   */
  async acceptIncoming(
    pickerPromise: Promise<FileSystemFileHandle | FileSystemDirectoryHandle> | null,
    existingResume: ResumeTransferRecord | null = null,
  ): Promise<void> {
    const offer = this.pendingOffer;
    if (!offer) return;

    let pickedHandle: FileSystemFileHandle | FileSystemDirectoryHandle | null = null;
    if (pickerPromise !== null) {
      try {
        pickedHandle = await pickerPromise;
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        pickedHandle = null;
      }
    }

    const useResume = existingResume ?? offer.existingResume;
    let fileHandle: FileSystemFileHandle | null = null;
    let dirHandle: FileSystemDirectoryHandle | null = null;
    let storageMode: "opfs-file" | "opfs-zip64" | "fsa-file" | "fsa-dir" =
      offer.manifest.isFolder ? "opfs-zip64" : "opfs-file";

    if (pickedHandle && "getDirectoryHandle" in pickedHandle) {
      dirHandle = pickedHandle;
      storageMode = "fsa-dir";
    } else if (pickedHandle && "createWritable" in pickedHandle) {
      fileHandle = pickedHandle;
      storageMode = "fsa-file";
    } else if (useResume?.fileHandle && !offer.manifest.isFolder) {
      fileHandle = useResume.fileHandle;
      storageMode = "fsa-file";
    } else if (useResume?.dirHandle && offer.manifest.isFolder) {
      dirHandle = useResume.dirHandle;
      storageMode = "fsa-dir";
    }

    if (fileHandle) {
      const hasPartial = Boolean(useResume && useResume.completedBlocks > 0);
      this.fsaWritable = await fileHandle.createWritable({ keepExistingData: hasPartial });
    }

    const cur = transferStore.get();
    const nextStatus =
      cur.status === "resumable"
        ? transitionTransfer({ status: "resumable" }, { type: "ACCEPT" }).status
        : transitionTransfer({ status: cur.status }, { type: "ACCEPT" }).status;

    transferStore.update((s) => ({
      ...s,
      status: nextStatus,
      savedViaFsa: storageMode === "fsa-file",
      savedViaDirectory: storageMode === "fsa-dir",
      liveAnnouncement: `Connecting to ${offer.fromPeer.name} to receive ${offer.manifest.rootName}`,
    }));

    this.setupReceiverSession(offer, storageMode, fileHandle, dirHandle, useResume);
  }

  /**
   * Resumes a persisted receiver transfer using stored File/Directory handle permission
   * or OPFS staging handle inside a user click gesture.
   */
  async prepareResumeIncoming(record: ResumeTransferRecord): Promise<void> {
    if (record.fileHandle) {
      const perm = await (
        record.fileHandle as FileSystemFileHandle & {
          requestPermission?: (opts: { mode: "readwrite" }) => Promise<PermissionState>;
        }
      ).requestPermission?.({ mode: "readwrite" });
      if (perm && perm !== "granted") {
        throw new Error("File write permission is required to resume.");
      }
    } else if (record.dirHandle) {
      const perm = await (
        record.dirHandle as FileSystemDirectoryHandle & {
          requestPermission?: (opts: { mode: "readwrite" }) => Promise<PermissionState>;
        }
      ).requestPermission?.({ mode: "readwrite" });
      if (perm && perm !== "granted") {
        throw new Error("Directory write permission is required to resume.");
      }
    }
    const peer = findKnownPeer(record.peerDeviceId);
    if (!peer) {
      throw new Error(`${record.peerName} is not currently visible on your network.`);
    }
    // Wait until sender re-offers matching fingerprint, OR mark UI guidance clearly
    transferStore.update((s) => ({
      ...s,
      liveAnnouncement: `Ready to resume ${record.rootName} (${record.completedBlocks}/${record.totalBlocks} blocks saved). Have ${peer.name} re-send to continue.`,
    }));
  }

  declineIncoming(): void {
    const offer = this.pendingOffer;
    if (!offer) return;
    this.signal.sendSignal(offer.fromPeer.deviceId, {
      kind: "transferDecline",
      transferId: offer.transferId,
    } satisfies PeerSignalPayload);

    this.cleanupSession("canceled", null, true);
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
    if (!isTransferActive(cur.status) && cur.status !== "resumable") return;
    if (this.activePeer && this.activeTransferId !== null) {
      this.signal.sendSignal(this.activePeer.deviceId, {
        kind: "transferCancel",
        transferId: this.activeTransferId,
      } satisfies PeerSignalPayload);
    }
    this.worker?.postMessage({ type: "cancel" });
    if (this.activeResumeKey) {
      void deleteResumeRecord(this.activeResumeKey).then(() => this.refreshResumableList());
    }
    this.recordHistory("canceled");
    this.cleanupSession("canceled", null, true);
  }

  resetToIdle(): void {
    const url = transferStore.get().downloadUrl;
    if (url) URL.revokeObjectURL(url);
    transferStore.set(INITIAL_TRANSFER_VIEW);
  }

  /**
   * Standalone Speed Lab probe used by `/lab` view (`N ∈ {1, 2, 4, 8}`).
   */
  async runSpeedLabProbe(
    peer: PeerInfo,
    onStep?: (measurement: ProbeStepMeasurement) => void,
  ): Promise<{ chosenN: number; probeCapacityBps: number; measurements: ProbeStepMeasurement[] }> {
    if (isTransferActive(transferStore.get().status) || this.labProbe) {
      throw new Error("Wait for active transfer or probe to finish.");
    }
    const probeId = (crypto.getRandomValues(new Uint32Array(1))[0] ?? 1) || 1;
    return await new Promise((resolve, reject) => {
      let timerId: number | null = null;
      const doneResolve = (res: { chosenN: number; probeCapacityBps: number; measurements: ProbeStepMeasurement[] }) => {
        if (timerId !== null) clearTimeout(timerId);
        resolve(res);
      };
      const doneReject = (err: Error) => {
        if (timerId !== null) clearTimeout(timerId);
        reject(err);
      };
      this.labProbe = {
        probeId,
        role: "sender",
        peer,
        maxPeerConnections: 8,
        durationMs: 350,
        onStep,
        resolve: doneResolve,
        reject: doneReject,
      };
      this.signal.sendSignal(peer.deviceId, {
        kind: "probeOffer",
        probeId,
        maxPeerConnections: 8,
        durationMs: 350,
      } satisfies PeerSignalPayload);
      timerId = window.setTimeout(() => {
        if (this.labProbe?.probeId === probeId) {
          this.labProbe = null;
          this.cleanupSession("idle", null, true);
          doneReject(new Error("Speed Lab probe timed out waiting for peer response."));
        }
      }, 15_000);
    });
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
        const knownPeer = findKnownPeer(fromId) ?? {
          deviceId: fromId,
          name: "Nearby Device",
          kind: "unknown",
          browser: "Browser",
          caps: { web: true },
          pubKey: "",
        };

        // Section 15.2: run storage estimate BEFORE user clicks Accept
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
            // ignore restriction
          }
        }

        const summary: TransferManifestSummary = msg.manifest ?? {
          isFolder: false,
          rootName: sanitizeFileName(msg.file.name),
          entryCount: 1,
          totalBytes: msg.file.size,
          blockSize: DEFAULT_BLOCK_SIZE,
          totalBlocks: msg.file.size === 0 ? 0 : Math.ceil(msg.file.size / DEFAULT_BLOCK_SIZE),
          packCount: 0,
          smallFileCount: 0,
          previewNames: [sanitizeFileName(msg.file.name)],
        };

        // Check if IndexedDB already has a matching resumable record!
        const resumeMatch = summary.fingerprint
          ? await findResumeRecord(summary.fingerprint)
          : null;

        const offerCtx: IncomingOfferContext = {
          transferId: msg.transferId,
          fromPeer: knownPeer,
          file: { ...msg.file, name: sanitizeFileName(msg.file.name) },
          manifest: summary,
          peerConnections: Math.max(1, Math.min(8, msg.peerConnections)),
          chunkBytes: Math.max(16 * 1024, Math.min(MAX_CHUNK_SIZE, msg.chunkBytes)),
          resumeOfTransferId: msg.resumeOfTransferId,
          existingResume: resumeMatch,
        };
        this.pendingOffer = offerCtx;
        this.activePeer = knownPeer;
        this.activeTransferId = msg.transferId;
        this.activeResumeKey = summary.fingerprint ? buildFingerprintKey(summary.fingerprint) : null;

        transferStore.set({
          ...INITIAL_TRANSFER_VIEW,
          transferId: msg.transferId,
          status: transitionTransfer({ status: "idle" }, { type: "OFFER" }).status,
          direction: "receive",
          peer: knownPeer,
          file: offerCtx.file,
          manifest: summary,
          totalBytes: summary.totalBytes,
          totalBlocks: summary.totalBlocks,
          verifiedBlocks: resumeMatch?.completedBlocks ?? 0,
          peerConnections: offerCtx.peerConnections,
          storageAvailableBytes: availableBytes,
          storageInsufficient: insufficient,
          liveAnnouncement: `${knownPeer.name} wants to send ${summary.rootName}`,
        });
        break;
      }

      case "transferAccept": {
        if (this.activeTransferId !== msg.transferId || !this.activePeer || !this.pendingBundle || !this.pendingSendPlan) {
          return;
        }
        const accepted = transitionTransfer({ status: transferStore.get().status }, { type: "ACCEPT" });
        const useCount = Math.max(1, Math.min(8, msg.maxPeerConnections ?? transferStore.get().peerConnections));
        transferStore.update((s) => ({
          ...s,
          status: accepted.status,
          peerConnections: useCount,
          liveAnnouncement: `${this.activePeer?.name ?? "Peer"} accepted. Establishing LAN connections…`,
        }));
        await this.startSenderSession(this.activePeer, msg.transferId, useCount);
        break;
      }

      case "transferDecline": {
        if (this.activeTransferId !== msg.transferId) return;
        this.recordHistory("canceled");
        this.cleanupSession("canceled", "Recipient declined the transfer.", true);
        break;
      }

      case "transferCancel": {
        if (this.activeTransferId !== msg.transferId) return;
        this.worker?.postMessage({ type: "cancel" });
        this.recordHistory("canceled");
        this.cleanupSession("canceled", "Transfer canceled by peer.", true);
        break;
      }

      case "probeOffer": {
        if (isTransferActive(transferStore.get().status) || this.labProbe) {
          this.signal.sendSignal(fromId, { kind: "probeDecline", probeId: msg.probeId });
          return;
        }
        const peer = findKnownPeer(fromId) ?? {
          deviceId: fromId,
          name: "Nearby Device",
          kind: "unknown",
          browser: "Browser",
          caps: { web: true },
          pubKey: "",
        };
        void this.startReceiverLabProbe(peer, msg.probeId, msg.maxPeerConnections);
        this.signal.sendSignal(fromId, { kind: "probeAccept", probeId: msg.probeId });
        break;
      }

      case "probeAccept": {
        if (!this.labProbe || this.labProbe.probeId !== msg.probeId) return;
        void this.startSenderLabProbe(this.labProbe);
        break;
      }

      case "probeDecline": {
        if (!this.labProbe || this.labProbe.probeId !== msg.probeId) return;
        const reject = this.labProbe.reject;
        this.labProbe = null;
        reject(new Error("Peer is busy with another transfer."));
        break;
      }

      case "rtcOffer": {
        if (this.activeTransferId !== msg.transferId && this.labProbe?.probeId !== msg.transferId) return;
        const pc = this.pcs[msg.pcIndex];
        if (!pc) return;
        const { cleanSdp, sig } = splitSdpSignature(msg.sdp);
        if (this.activePeer?.pubKey && sig) {
          const valid = await verifyText(
            this.activePeer.pubKey,
            extractSdpFingerprints(cleanSdp),
            sig,
          );
          if (!valid) {
            this.failTransfer("Signed WebRTC DTLS fingerprint verification failed.");
            return;
          }
        }
        await pc.setRemoteDescription({ type: "offer", sdp: cleanSdp });
        this.remoteDescSet[msg.pcIndex] = true;
        await this.flushPendingIce(msg.pcIndex);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await gatherHostIce(pc, 120);
        this.localSdpSent[msg.pcIndex] = true;
        const answerSdp = pc.localDescription?.sdp ?? answer.sdp;
        if (answerSdp) {
          const fpSig = await signText(this.identity, extractSdpFingerprints(answerSdp));
          this.signal.sendSignal(fromId, {
            kind: "rtcAnswer",
            transferId: msg.transferId,
            pcIndex: msg.pcIndex,
            sdp: `${answerSdp}a=x-se-sig:${fpSig}\r\n`,
          } satisfies PeerSignalPayload);
        }
        break;
      }

      case "rtcAnswer": {
        if (this.activeTransferId !== msg.transferId && this.labProbe?.probeId !== msg.transferId) return;
        const pc = this.pcs[msg.pcIndex];
        if (!pc) return;
        const { cleanSdp, sig } = splitSdpSignature(msg.sdp);
        if (this.activePeer?.pubKey && sig) {
          const valid = await verifyText(
            this.activePeer.pubKey,
            extractSdpFingerprints(cleanSdp),
            sig,
          );
          if (!valid) {
            this.failTransfer("Peer DTLS fingerprint signature invalid.");
            return;
          }
        }
        await pc.setRemoteDescription({ type: "answer", sdp: cleanSdp });
        this.remoteDescSet[msg.pcIndex] = true;
        await this.flushPendingIce(msg.pcIndex);
        break;
      }

      case "rtcIce": {
        if (this.activeTransferId !== msg.transferId && this.labProbe?.probeId !== msg.transferId) return;
        const pc = this.pcs[msg.pcIndex];
        if (!pc || !msg.candidate) return;
        const cand = msg.candidate as RTCIceCandidateInit;
        if (!this.remoteDescSet[msg.pcIndex]) {
          (this.pendingIce[msg.pcIndex] ??= []).push(cand);
        } else {
          await pc.addIceCandidate(cand);
        }
        break;
      }
    }
  }

  private async flushPendingIce(pcIndex: number): Promise<void> {
    const pc = this.pcs[pcIndex];
    const queue = this.pendingIce[pcIndex] ?? [];
    this.pendingIce[pcIndex] = [];
    if (!pc) return;
    for (const c of queue) {
      await pc.addIceCandidate(c);
    }
  }

  private setupReceiverSession(
    offer: IncomingOfferContext,
    storageMode: "opfs-file" | "opfs-zip64" | "fsa-file" | "fsa-dir",
    fileHandle: FileSystemFileHandle | null,
    dirHandle: FileSystemDirectoryHandle | null,
    existingResume: ResumeTransferRecord | null,
  ): void {
    const allowStun = settingsStore.get().allowStun;
    const rtcCfg: RTCConfiguration = allowStun
      ? { iceServers: [{ urls: "stun:stun.l.google.com:19302" }], iceCandidatePoolSize: 0 }
      : { iceServers: [], iceCandidatePoolSize: 0 };

    const count = offer.peerConnections;
    this.pcs = [];
    this.remoteDescSet = new Array<boolean>(count).fill(false);
    this.localSdpSent = new Array<boolean>(count).fill(false);
    this.pendingIce = Array.from({ length: count }, () => []);

    const worker = new Worker(new URL("./io-worker.ts", import.meta.url), { type: "module" });
    this.worker = worker;

    let ctrlOpen = false;
    let workerOpen = false;
    let handshakeStarted = false;
    let manifestReady = false;
    let recvInitialized = false;
    let manifestEntries: ManifestEntryWire[] = [];
    let expectedChunksTotal = 0;
    const receivedManifestChunks = new Map<number, ManifestEntryWire[]>();
    let packTotalBytes: number[] = [];
    const opfsFileName =
      existingResume?.opfsFileName ??
      (storageMode === "opfs-zip64" ? `se-zip-${offer.transferId}.zip` : `se-recv-${offer.transferId}.bin`);
    const resumeKey = offer.manifest.fingerprint
      ? buildFingerprintKey(offer.manifest.fingerprint)
      : null;

    const maybeCompleteHandshake = async () => {
      if (handshakeStarted || !ctrlOpen || !workerOpen) return;
      handshakeStarted = true;
      this.clearConnectTimer();
      const check = await verifyCandidatePairs(this.pcs, allowStun);
      if (!check.ok || !check.badge) {
        const diag = diagnoseSpeed(
          check.reason === "timeout" ? { connectionTimedOut: true } : { nonHostCandidatePair: true },
        );
        this.recordHistory("failed");
        this.cleanupSession("failed", diag?.message ?? "Non-local candidate pair rejected.", true, diag);
        return;
      }
      void this.acquireWakeLock();
      transferStore.update((s) => ({ ...s, pathBadge: check.badge }));
    };

    const startRecvPipeline = async () => {
      if (!manifestReady || recvInitialized || !this.worker) return;
      recvInitialized = true;

      const sanitized = manifestEntries.map((e) => ({
        ...e,
        relativePath: sanitizeRelativePath(e.relativePath, "received-file"),
      }));

      if (storageMode === "fsa-dir" && dirHandle) {
        this.dirWriter = new DirectoryTreeWriter(dirHandle, sanitized, (err) => {
          this.failTransfer(err.message);
        });
      }

      // Compute skip blocks from persisted resume bitmap (except non-random ZIP64 stream)
      const skipIndices: number[] = [];
      const existingHashes: Record<number, string> = { ...(existingResume?.verifiedHashes ?? {}) };
      let existingBmB64 = "";
      if (existingResume && storageMode !== "opfs-zip64" && offer.manifest.totalBlocks > 0) {
        const bm = BlockBitmap.fromBase64(existingResume.bitmapBase64, offer.manifest.totalBlocks);
        for (let i = 0; i < offer.manifest.totalBlocks; i++) {
          if (bm.has(i)) skipIndices.push(i);
        }
        existingBmB64 = existingResume.bitmapBase64;
      } else {
        existingBmB64 = new BlockBitmap(offer.manifest.totalBlocks).toBase64();
      }

      if (resumeKey && offer.manifest.fingerprint && storageMode !== "opfs-zip64") {
        await saveResumeRecord({
          fingerprintKey: resumeKey,
          fingerprint: offer.manifest.fingerprint,
          transferId: offer.transferId,
          direction: "receive",
          peerDeviceId: offer.fromPeer.deviceId,
          peerName: offer.fromPeer.name,
          isFolder: offer.manifest.isFolder,
          rootName: offer.manifest.rootName,
          totalBlocks: offer.manifest.totalBlocks,
          blockSize: DEFAULT_BLOCK_SIZE,
          bitmapBase64: existingBmB64,
          completedBlocks: skipIndices.length,
          verifiedHashes: existingHashes,
          storageMode: storageMode as ResumeStorageMode,
          opfsFileName,
          entries: sanitized,
          packTotalBytes,
          ...(fileHandle ? { fileHandle } : {}),
          ...(dirHandle ? { dirHandle } : {}),
          updatedAt: Date.now(),
        });
        await this.refreshResumableList();
      }

      worker.postMessage({
        type: "start-recv-bundle",
        transferId: offer.transferId,
        totalBytes: offer.manifest.totalBytes,
        rootName: offer.manifest.rootName,
        isFolder: offer.manifest.isFolder,
        storageMode,
        opfsFileName,
        entries: sanitized,
        packTotalBytes,
        skipBlockIndices: skipIndices,
        existingHashes,
        probeCapacityBps: transferStore.get().probeCapacityBps ?? 0,
      });
    };

    worker.onmessage = (ev: MessageEvent<{ type: string; [key: string]: unknown }>) => {
      const m = ev.data;
      if (m.type === "channels-open") {
        workerOpen = true;
        void maybeCompleteHandshake();
      } else if (m.type === "probe-step-stats") {
        this.sendCtrl({
          t: "probe-step-ack",
          stepN: Number(m.stepN),
          bytesReceived: Number(m.bytesReceived),
          elapsedMs: Number(m.elapsedMs),
        });
      } else if (m.type === "recv-initialized") {
        if (offer.manifest.fingerprint) {
          const skipBm = existingResume && storageMode !== "opfs-zip64"
            ? existingResume.bitmapBase64
            : new BlockBitmap(offer.manifest.totalBlocks).toBase64();
          this.sendCtrl({
            t: "have",
            bitmapBase64: skipBm,
            totalBlocks: offer.manifest.totalBlocks,
            firstBlockHash: offer.manifest.fingerprint.firstBlockHash,
            lastBlockHash: offer.manifest.fingerprint.lastBlockHash,
          });
        }
        this.sendCtrl({ t: "recv-ready", initialCredit: DEFAULT_CREDIT_WINDOW_BLOCKS });
        const cur = transferStore.get();
        if (cur.status === "accepted" || cur.status === "probing") {
          const next = transitionTransfer({ status: cur.status }, { type: "START" });
          transferStore.update((s) => ({ ...s, status: next.status }));
        }
      } else if (m.type === "progress") {
        this.handleProgress(
          Number(m.bytesTransferred),
          Number(m.speedBytesPerSec),
          Number(m.best1sBps ?? 0),
          Number(m.verifiedBlocks ?? 0),
          Number(m.cpuBusyRatio ?? 0),
          Number(m.writeBacklogBlocks ?? 0),
          false,
        );
      } else if (m.type === "fsa-write-block") {
        const buf = m.buffer as ArrayBuffer;
        const off = Number(m.offset);
        const blockIdx = Number(m.globalBlockIndex);
        void (async () => {
          try {
            await this.fsaWritable?.write({
              type: "write",
              position: off,
              data: new Uint8Array(buf),
            });
            this.worker?.postMessage({ type: "disk-write-ack", globalBlockIndex: blockIdx });
          } catch (err) {
            this.failTransfer(err instanceof Error ? err.message : String(err));
          }
        })();
      } else if (m.type === "dir-write-entry-chunk") {
        const buf = m.buffer as ArrayBuffer;
        const creditBlockIdx = typeof m.creditBlockIdx === "number" ? m.creditBlockIdx : undefined;
        this.dirWriter?.enqueueChunk(
          Number(m.entryIndex),
          Number(m.offsetInFile),
          buf,
          Boolean(m.finalChunk),
          creditBlockIdx !== undefined
            ? () => this.worker?.postMessage({ type: "disk-write-ack", globalBlockIndex: creditBlockIdx })
            : undefined,
        );
      } else if (m.type === "dir-pack-sync") {
        const blockIdx = Number(m.globalBlockIndex);
        this.dirWriter?.enqueueBarrier(() => {
          this.worker?.postMessage({ type: "disk-write-ack", globalBlockIndex: blockIdx });
        });
      } else if (m.type === "block-verified") {
        this.sendCtrl({ t: "credit", grant: 1 });
        const bIdx = Number(m.globalBlockIndex ?? -1);
        const hHex = String(m.hashHex ?? "");
        const b64 = String(m.bitmapBase64 ?? "");
        const countDone = Number(m.completedBlocks ?? 0);
        transferStore.update((s) => ({ ...s, verifiedBlocks: countDone }));
        if (resumeKey && b64) {
          this.scheduleBitmapSave(resumeKey, b64, countDone, bIdx, hHex);
        }
      } else if (m.type === "recv-verified-opfs") {
        const rootHex = String(m.rootHashHex ?? "");
        void this.finalizeOpfsDownload(
          String(m.opfsFileName),
          String(m.downloadName ?? offer.file.name),
          Number(m.totalBytes),
          rootHex,
        );
      } else if (m.type === "recv-verified-fsa") {
        const rootHex = String(m.rootHashHex ?? "");
        const tot = Number(m.totalBytes);
        void (async () => {
          await this.fsaWritable?.close();
          this.fsaWritable = null;
          await this.dirWriter?.flushAndCloseAll();
          this.dirWriter = null;
          this.finishTransfer(tot, rootHex);
        })();
      } else if (m.type === "worker-error") {
        this.failTransfer(String(m.message));
      }
    };

    for (let p = 0; p < count; p++) {
      const pc = new RTCPeerConnection(rtcCfg);
      this.pcs.push(pc);
      pc.onicecandidate = (ev) => {
        if (!ev.candidate || !this.localSdpSent[p]) return;
        this.signal.sendSignal(offer.fromPeer.deviceId, {
          kind: "rtcIce",
          transferId: offer.transferId,
          pcIndex: p,
          candidate: ev.candidate.toJSON() as Record<string, unknown>,
        } satisfies PeerSignalPayload);
      };
      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === "failed" || pc.iceConnectionState === "closed") {
          if (transferStore.get().status === "transferring" && p === 0) {
            this.interruptToResumable("Connection lost. Ready to resume on reconnect.");
          }
        }
      };
      pc.ondatachannel = (ev) => {
        const dc = ev.channel;
        if (dc.label === "ctrl") {
          this.ctrlChannel = dc;
          dc.onopen = () => {
            ctrlOpen = true;
            void maybeCompleteHandshake();
          };
          dc.onmessage = (ctrlEv) => {
            const raw = String(ctrlEv.data);
            const parsed = parseCtrlMessage(raw);
            if (!parsed) return;

            if (parsed.t === "probe-step-done") {
              if (transferStore.get().status === "accepted") {
                const pr = transitionTransfer({ status: "accepted" }, { type: "PROBE" });
                transferStore.update((s) => ({ ...s, status: pr.status }));
              }
              worker.postMessage({ type: "flush-probe-step", stepN: parsed.stepN });
            } else if (parsed.t === "manifest") {
              receivedManifestChunks.set(parsed.entriesChunkIndex, parsed.entries);
              expectedChunksTotal = parsed.entriesChunkTotal;
              if (parsed.packTotalBytes) packTotalBytes = parsed.packTotalBytes;
              if (receivedManifestChunks.size === expectedChunksTotal) {
                manifestEntries = [];
                for (let ci = 0; ci < expectedChunksTotal; ci++) {
                  manifestEntries.push(...(receivedManifestChunks.get(ci) ?? []));
                }
                manifestReady = true;
                void startRecvPipeline();
              }
            } else if (parsed.t === "blockHash") {
              worker.postMessage({
                type: "expected-block-hash",
                blockIndex: parsed.blockIndex,
                hashHex: parsed.hashHex,
              });
            } else if (parsed.t === "probeResult") {
              transferStore.update((s) => ({
                ...s,
                probeCapacityBps: parsed.probeCapacityBps,
                peerConnections: parsed.chosenN,
              }));
              const cur = transferStore.get();
              if (cur.status === "probing" || cur.status === "accepted") {
                const next = transitionTransfer({ status: cur.status }, { type: "START" });
                transferStore.update((s) => ({ ...s, status: next.status }));
              }
            } else if (parsed.t === "send-finished") {
              const cur = transferStore.get();
              if (cur.status === "transferring") {
                const ver = transitionTransfer({ status: "transferring" }, { type: "VERIFY" });
                transferStore.update((s) => ({ ...s, status: ver.status }));
              }
              worker.postMessage({ type: "verify-root", expectedRootHashHex: parsed.rootHashHex });
            } else {
              this.handleCtrlMessage(parsed);
            }
          };
        } else if (dc.label.startsWith("data-")) {
          worker.postMessage(
            { type: "attach-channel", role: "receiver", channel: dc, expectedCount: count },
            [dc as unknown as Transferable],
          );
        }
      };
    }

    this.startConnectTimer();
    this.signal.sendSignal(offer.fromPeer.deviceId, {
      kind: "transferAccept",
      transferId: offer.transferId,
      maxPeerConnections: count,
    } satisfies PeerSignalPayload);
  }

  private async startSenderSession(peer: PeerInfo, transferId: number, count: number): Promise<void> {
    const bundle = this.pendingBundle;
    const plan = this.pendingSendPlan;
    const summary = this.pendingSummary;
    if (!bundle || !plan || !summary) return;

    const allowStun = settingsStore.get().allowStun;
    const rtcCfg: RTCConfiguration = allowStun
      ? { iceServers: [{ urls: "stun:stun.l.google.com:19302" }], iceCandidatePoolSize: 0 }
      : { iceServers: [], iceCandidatePoolSize: 0 };

    this.pcs = [];
    this.remoteDescSet = new Array<boolean>(count).fill(false);
    this.localSdpSent = new Array<boolean>(count).fill(false);
    this.pendingIce = Array.from({ length: count }, () => []);

    const worker = new Worker(new URL("./io-worker.ts", import.meta.url), { type: "module" });
    this.worker = worker;

    let ctrlOpen = false;
    let workerOpen = false;
    let startedNegotiation = false;
    let receiverHaveSkip: number[] = [];
    let receiverReady = false;
    let probeDone = bundle.totalBytes < PROBE_THRESHOLD_BYTES;
    let probeCapacityBps = 0;
    let chosenN = Math.min(2, count);
    let dataStarted = false;

    const payloadBytes = () => {
      const limits = this.pcs
        .map((pc) => pc.sctp?.maxMessageSize)
        .filter((n): n is number => typeof n === "number" && n > 0);
      const maxMsg = limits.length > 0 ? Math.min(...limits) : MAX_CHUNK_SIZE;
      const cap = maxMsg < 64 * 1024 ? 16 * 1024 : Math.min(maxMsg, MAX_CHUNK_SIZE);
      return Math.max(4096, Math.min(DEFAULT_CHUNK_SIZE, cap) - FRAME_HEADER_LEN);
    };

    const maybeStartTransferring = () => {
      if (dataStarted || !ctrlOpen || !workerOpen || !receiverReady || !probeDone) return;
      dataStarted = true;
      const cur = transferStore.get();
      if (cur.status !== "transferring") {
        const next = transitionTransfer({ status: cur.status }, { type: "START" });
        transferStore.update((s) => ({
          ...s,
          status: next.status,
          peerConnections: chosenN,
          probeCapacityBps: probeCapacityBps || s.probeCapacityBps,
          liveAnnouncement: `Sending ${bundle.rootName} over ${chosenN} WebRTC connection(s).`,
        }));
      }
      worker.postMessage({ type: "set-active-channels", count: chosenN });
      worker.postMessage({
        type: "start-send-bundle",
        transferId,
        files: bundle.entries.map((e, idx) => ({
          index: idx,
          file: e.file,
          relativePath: e.relativePath,
          size: e.size,
          mtimeMs: e.mtimeMs,
          mime: e.mime,
        })),
        manifestEntries: plan.manifestEntries,
        packTotalBytes: plan.packTotalBytes,
        payloadBytes: payloadBytes(),
        activeChannelCount: chosenN,
        compressionMode: settingsStore.get().compression,
        initialCredits: DEFAULT_CREDIT_WINDOW_BLOCKS,
        skipBlockIndices: receiverHaveSkip,
        precomputedHashes: this.senderPrecomputedHashes,
        linkCapacityBps: probeCapacityBps,
      });
    };

    const beginAfterHostVerify = async () => {
      if (startedNegotiation || !ctrlOpen || !workerOpen) return;
      startedNegotiation = true;
      this.clearConnectTimer();
      const check = await verifyCandidatePairs(this.pcs, allowStun);
      if (!check.ok || !check.badge) {
        const diag = diagnoseSpeed(
          check.reason === "timeout" ? { connectionTimedOut: true } : { nonHostCandidatePair: true },
        );
        this.recordHistory("failed");
        this.cleanupSession("failed", diag?.message ?? "Non-local candidate pair rejected.", true, diag);
        return;
      }
      void this.acquireWakeLock();
      transferStore.update((s) => ({ ...s, pathBadge: check.badge }));

      // Run <= 2s speed probe across N in {1,2,4,8} for >= 4 MiB bundles
      if (!probeDone) {
        const probeState = transitionTransfer({ status: transferStore.get().status }, { type: "PROBE" });
        transferStore.update((s) => ({
          ...s,
          status: probeState.status,
          liveAnnouncement: "Probing local link capacity…",
        }));

        const steps = PROBE_STEPS.filter((n) => n <= count);
        const measurements: ProbeStepMeasurement[] = [];
        worker.postMessage({
          type: "run-probe-send",
          transferId,
          payloadBytes: payloadBytes(),
          steps,
          stepDurationMs: PROBE_STEP_DURATION_MS,
        });

        for (const _stepN of steps) {
          void _stepN;
          const ack = await new Promise<{ stepN: number; bytesReceived: number; elapsedMs: number }>(
            (resolve) => {
              this.probeResolveStep = resolve;
            },
          );
          measurements.push({
            peerConnections: ack.stepN,
            bytesTransferred: ack.bytesReceived,
            elapsedMs: ack.elapsedMs,
            goodputBytesPerSec: (ack.bytesReceived / Math.max(ack.elapsedMs, 1)) * 1000,
          });
          worker.postMessage({ type: "probe-step-continue" });
        }
        const picked = selectOptimalPeerConnections(measurements);
        chosenN = picked.chosenN;
        probeCapacityBps = picked.probeCapacityBps;
        probeDone = true;
        this.sendCtrl({ t: "probeResult", probeCapacityBps, chosenN });
      }

      // Stream full manifest over control channel in 64-entry chunks
      const entries = plan.manifestEntries;
      const totalChunks = Math.max(1, Math.ceil(entries.length / MANIFEST_CHUNK_SIZE));
      for (let ci = 0; ci < totalChunks; ci++) {
        this.sendCtrl({
          t: "manifest",
          transferId,
          isFolder: bundle.isFolder,
          rootName: bundle.rootName,
          totalBytes: bundle.totalBytes,
          blockSize: DEFAULT_BLOCK_SIZE,
          totalBlocks: summary.totalBlocks,
          entriesChunkIndex: ci,
          entriesChunkTotal: totalChunks,
          entries: entries.slice(ci * MANIFEST_CHUNK_SIZE, (ci + 1) * MANIFEST_CHUNK_SIZE),
          ...(ci === 0 ? { packTotalBytes: plan.packTotalBytes } : {}),
        });
      }

      maybeStartTransferring();
    };

    worker.onmessage = (ev: MessageEvent<{ type: string; [key: string]: unknown }>) => {
      const m = ev.data;
      if (m.type === "channels-open") {
        workerOpen = true;
        void beginAfterHostVerify();
      } else if (m.type === "probe-step-tx-done") {
        this.sendCtrlRaw({ t: "probe-step-done", stepN: Number(m.stepN) });
      } else if (m.type === "block-hash") {
        this.sendCtrl({
          t: "blockHash",
          blockIndex: Number(m.blockIndex),
          hashHex: String(m.hashHex),
        });
      } else if (m.type === "compression-decision") {
        transferStore.update((s) => ({
          ...s,
          compressionNote: String(m.reason ?? ""),
        }));
      } else if (m.type === "progress") {
        this.handleProgress(
          Number(m.bytesTransferred),
          Number(m.speedBytesPerSec),
          Number(m.best1sBps ?? 0),
          Number(m.verifiedBlocks ?? 0),
          Number(m.cpuBusyRatio ?? 0),
          Number(m.writeBacklogBlocks ?? 0),
          Boolean(m.shouldReprobe),
        );
      } else if (m.type === "send-finished") {
        const rootHex = String(m.rootHashHex ?? "");
        const cur = transferStore.get();
        if (cur.status === "transferring") {
          const ver = transitionTransfer({ status: "transferring" }, { type: "VERIFY" });
          transferStore.update((s) => ({ ...s, status: ver.status, rootHashHex: rootHex }));
        }
        this.sendCtrl({ t: "send-finished", rootHashHex: rootHex });
      } else if (m.type === "worker-error") {
        this.failTransfer(String(m.message));
      }
    };

    const dataChannels: RTCDataChannel[] = [];
    for (let p = 0; p < count; p++) {
      const pc = new RTCPeerConnection(rtcCfg);
      this.pcs.push(pc);
      pc.onicecandidate = (ev) => {
        if (!ev.candidate || !this.localSdpSent[p]) return;
        this.signal.sendSignal(peer.deviceId, {
          kind: "rtcIce",
          transferId,
          pcIndex: p,
          candidate: ev.candidate.toJSON() as Record<string, unknown>,
        } satisfies PeerSignalPayload);
      };
      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === "failed" || pc.iceConnectionState === "closed") {
          if (transferStore.get().status === "transferring" && p === 0) {
            this.interruptToResumable("Connection lost during transfer.");
          }
        }
      };

      if (p === 0) {
        const ctrl = pc.createDataChannel("ctrl", { ordered: true });
        this.ctrlChannel = ctrl;
        ctrl.onopen = () => {
          ctrlOpen = true;
          void beginAfterHostVerify();
        };
        ctrl.onmessage = (ctrlEv) => {
          const raw = String(ctrlEv.data);
          const parsed = parseCtrlMessage(raw);
          if (!parsed) return;
          if (parsed.t === "probe-step-ack") {
            this.probeResolveStep?.({
              stepN: parsed.stepN,
              bytesReceived: parsed.bytesReceived,
              elapsedMs: parsed.elapsedMs,
            });
            this.probeResolveStep = null;
          } else if (parsed.t === "have") {
            if (
              parsed.firstBlockHash === summary.fingerprint?.firstBlockHash &&
              parsed.lastBlockHash === summary.fingerprint?.lastBlockHash
            ) {
              const bm = BlockBitmap.fromBase64(parsed.bitmapBase64, parsed.totalBlocks);
              receiverHaveSkip = Array.from({ length: parsed.totalBlocks }, (_, idx) => idx).filter((idx) =>
                bm.has(idx),
              );
            }
          } else if (parsed.t === "recv-ready") {
            receiverReady = true;
            maybeStartTransferring();
          } else if (parsed.t === "credit") {
            worker.postMessage({ type: "credit-grant", grant: parsed.grant });
          } else {
            this.handleCtrlMessage(parsed);
          }
        };
      }

      const dc = pc.createDataChannel(`data-${p}`, { ordered: false });
      dataChannels.push(dc);
    }

    worker.postMessage(
      { type: "attach-channels", role: "sender", channels: dataChannels },
      dataChannels as unknown as Transferable[],
    );

    this.startConnectTimer();

    await Promise.all(
      this.pcs.map(async (pc, p) => {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await gatherHostIce(pc, 120);
        this.localSdpSent[p] = true;
        const offerSdp = pc.localDescription?.sdp ?? offer.sdp;
        if (offerSdp) {
          const fpSig = await signText(this.identity, extractSdpFingerprints(offerSdp));
          this.signal.sendSignal(peer.deviceId, {
            kind: "rtcOffer",
            transferId,
            pcIndex: p,
            sdp: `${offerSdp}a=x-se-sig:${fpSig}\r\n`,
          } satisfies PeerSignalPayload);
        }
      }),
    );
  }

  private async startSenderLabProbe(
    lab: PendingProbeSession,
  ): Promise<void> {
    await this.runPairProbe(lab, true);
  }

  private async startReceiverLabProbe(
    peer: PeerInfo,
    probeId: number,
    maxPeerConnections: number,
  ): Promise<void> {
    const noopResolve = () => {};
    const session: PendingProbeSession = {
      probeId,
      role: "receiver",
      peer,
      maxPeerConnections,
      durationMs: 350,
      resolve: noopResolve,
      reject: noopResolve,
    };
    this.labProbe = session;
    await this.runPairProbe(session, false);
  }

  private async runPairProbe(lab: PendingProbeSession, isSender: boolean): Promise<void> {
    const allowStun = settingsStore.get().allowStun;
    const rtcCfg: RTCConfiguration = allowStun
      ? { iceServers: [{ urls: "stun:stun.l.google.com:19302" }], iceCandidatePoolSize: 0 }
      : { iceServers: [], iceCandidatePoolSize: 0 };

    const count = lab.maxPeerConnections;
    this.pcs = [];
    this.remoteDescSet = new Array<boolean>(count).fill(false);
    this.localSdpSent = new Array<boolean>(count).fill(false);
    this.pendingIce = Array.from({ length: count }, () => []);
    this.activePeer = lab.peer;

    const worker = new Worker(new URL("./io-worker.ts", import.meta.url), { type: "module" });
    this.worker = worker;

    let ctrlOpen = false;
    let workerOpen = false;
    let started = false;

    const onBothOpen = async () => {
      if (started || !ctrlOpen || !workerOpen) return;
      started = true;
      const check = await verifyCandidatePairs(this.pcs, allowStun);
      if (!check.ok) {
        this.cleanupSession("idle", null, true);
        lab.reject(new Error("Probe failed: devices are not on the same local network."));
        this.labProbe = null;
        return;
      }
      if (!isSender) return;

      const steps = PROBE_STEPS.filter((n) => n <= count);
      const measurements: ProbeStepMeasurement[] = [];
      worker.postMessage({
        type: "run-probe-send",
        transferId: lab.probeId,
        payloadBytes: DEFAULT_CHUNK_SIZE - FRAME_HEADER_LEN,
        steps,
        stepDurationMs: lab.durationMs,
      });

      for (const _stepN of steps) {
        void _stepN;
        const ack = await new Promise<{ stepN: number; bytesReceived: number; elapsedMs: number }>(
          (resolve) => {
            this.probeResolveStep = resolve;
          },
        );
        const meas: ProbeStepMeasurement = {
          peerConnections: ack.stepN,
          bytesTransferred: ack.bytesReceived,
          elapsedMs: ack.elapsedMs,
          goodputBytesPerSec: (ack.bytesReceived / Math.max(ack.elapsedMs, 1)) * 1000,
        };
        measurements.push(meas);
        lab.onStep?.(meas);
        worker.postMessage({ type: "probe-step-continue" });
      }

      const { chosenN, probeCapacityBps } = selectOptimalPeerConnections(measurements);
      this.sendCtrlRaw({ t: "probe-complete" });
      this.labProbe = null;
      this.cleanupSession("idle", null, true);
      lab.resolve({ chosenN, probeCapacityBps, measurements });
    };

    worker.onmessage = (ev: MessageEvent<{ type: string; [key: string]: unknown }>) => {
      const m = ev.data;
      if (m.type === "channels-open") {
        workerOpen = true;
        void onBothOpen();
      } else if (m.type === "probe-step-tx-done") {
        this.sendCtrlRaw({ t: "probe-step-done", stepN: Number(m.stepN) });
      } else if (m.type === "probe-step-stats") {
        this.sendCtrlRaw({
          t: "probe-step-ack",
          stepN: Number(m.stepN),
          bytesReceived: Number(m.bytesReceived),
          elapsedMs: Number(m.elapsedMs),
        });
      }
    };

    const senderDataChannels: RTCDataChannel[] = [];
    for (let p = 0; p < count; p++) {
      const pc = new RTCPeerConnection(rtcCfg);
      this.pcs.push(pc);
      pc.onicecandidate = (ev) => {
        if (!ev.candidate || !this.localSdpSent[p]) return;
        this.signal.sendSignal(lab.peer.deviceId, {
          kind: "rtcIce",
          transferId: lab.probeId,
          pcIndex: p,
          candidate: ev.candidate.toJSON() as Record<string, unknown>,
        } satisfies PeerSignalPayload);
      };

      if (isSender) {
        if (p === 0) {
          const ctrl = pc.createDataChannel("ctrl", { ordered: true });
          this.ctrlChannel = ctrl;
          ctrl.onopen = () => {
            ctrlOpen = true;
            void onBothOpen();
          };
          ctrl.onmessage = (ev) => {
            try {
              const m = JSON.parse(String(ev.data)) as { t: string; stepN?: number; bytesReceived?: number; elapsedMs?: number };
              if (m.t === "probe-step-ack" && typeof m.stepN === "number") {
                this.probeResolveStep?.({
                  stepN: m.stepN,
                  bytesReceived: m.bytesReceived ?? 0,
                  elapsedMs: m.elapsedMs ?? 1,
                });
                this.probeResolveStep = null;
              }
            } catch {
              // ignore
            }
          };
        }
        senderDataChannels.push(pc.createDataChannel(`data-${p}`, { ordered: false }));
      } else {
        pc.ondatachannel = (ev) => {
          const dc = ev.channel;
          if (dc.label === "ctrl") {
            this.ctrlChannel = dc;
            dc.onopen = () => {
              ctrlOpen = true;
              void onBothOpen();
            };
            dc.onmessage = (msgEv) => {
              try {
                const m = JSON.parse(String(msgEv.data)) as { t: string; stepN?: number };
                if (m.t === "probe-step-done" && typeof m.stepN === "number") {
                  worker.postMessage({ type: "flush-probe-step", stepN: m.stepN });
                } else if (m.t === "probe-complete") {
                  this.labProbe = null;
                  this.cleanupSession("idle", null, true);
                }
              } catch {
                // ignore
              }
            };
          } else if (dc.label.startsWith("data-")) {
            worker.postMessage(
              { type: "attach-channel", role: "receiver", channel: dc, expectedCount: count },
              [dc as unknown as Transferable],
            );
          }
        };
      }
    }

    if (isSender) {
      worker.postMessage(
        { type: "attach-channels", role: "sender", channels: senderDataChannels },
        senderDataChannels as unknown as Transferable[],
      );
      await Promise.all(
        this.pcs.map(async (pc, p) => {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          await gatherHostIce(pc, 120);
          this.localSdpSent[p] = true;
          const offerSdp = pc.localDescription?.sdp ?? offer.sdp;
          if (offerSdp) {
            const fpSig = await signText(this.identity, extractSdpFingerprints(offerSdp));
            this.signal.sendSignal(lab.peer.deviceId, {
              kind: "rtcOffer",
              transferId: lab.probeId,
              pcIndex: p,
              sdp: `${offerSdp}a=x-se-sig:${fpSig}\r\n`,
            } satisfies PeerSignalPayload);
          }
        }),
      );
    }
  }

  private handleCtrlMessage(m: CtrlChannelMessage): void {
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
    } else if (m.t === "recv-ack") {
      this.finishTransfer(m.totalBytes, m.rootHashHex);
    } else if (m.t === "error") {
      this.recordHistory("failed");
      this.cleanupSession("failed", m.message || "Peer transfer failed.", true);
    }
  }

  private sendCtrl(msg: CtrlChannelMessage): void {
    this.sendCtrlRaw(msg);
  }

  private sendCtrlRaw(msg: Record<string, unknown>): void {
    if (this.ctrlChannel && this.ctrlChannel.readyState === "open") {
      this.ctrlChannel.send(JSON.stringify(msg));
    }
  }

  private handleProgress(
    bytesTransferred: number,
    speedBytesPerSec: number,
    best1sBps: number,
    verifiedBlocks: number,
    cpuBusyRatio: number,
    writeBacklogBlocks: number,
    shouldReprobe: boolean,
  ): void {
    this.lastCpuBusyRatio = cpuBusyRatio;
    this.lastWriteBacklog = writeBacklogBlocks;

    const now = performance.now();
    const cur = transferStore.get();
    const finished = bytesTransferred >= cur.totalBytes;
    if (!finished && now - this.lastUiEmitAt < 250) return;
    this.lastUiEmitAt = now;

    if (shouldReprobe && now - this.lastReprobeAt >= 15_000) {
      this.lastReprobeAt = now;
      // Adaptive step-up retry when goodput drops >30% for 3s if headroom channels exist
      const nextCount = Math.min(8, Math.max(cur.peerConnections * 2, 4));
      if (nextCount > cur.peerConnections && nextCount <= this.pcs.length) {
        this.worker?.postMessage({ type: "set-active-channels", count: nextCount });
        transferStore.update((s) => ({ ...s, peerConnections: nextCount }));
      }
    }

    const effectiveBest1s = Math.max(cur.best1sBps ?? 0, best1sBps);
    const efficiencyPct = computeLinkEfficiencyPct(
      speedBytesPerSec,
      cur.probeCapacityBps,
      effectiveBest1s,
    );

    const remaining = Math.max(0, cur.totalBytes - bytesTransferred);
    const etaSeconds = speedBytesPerSec > 0 ? remaining / speedBytesPerSec : null;
    const measuredMbPerS = speedBytesPerSec / 1_000_000;
    const diag = diagnoseSpeed({
      measuredMbPerS,
      probeCapacityMbPerS: cur.probeCapacityBps ? cur.probeCapacityBps / 1_000_000 : null,
      best1sMbPerS: effectiveBest1s ? effectiveBest1s / 1_000_000 : null,
      efficiencyPct,
      cpuBound: cpuBusyRatio > 0.85,
      writeBacklog: writeBacklogBlocks >= 8,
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
      best1sBps: effectiveBest1s,
      linkEfficiencyPct: efficiencyPct,
      verifiedBlocks,
      etaSeconds,
      diagnosis: diag,
      liveAnnouncement: announcement,
    }));
  }

  private async finalizeOpfsDownload(
    opfsFileName: string,
    downloadName: string,
    totalBytes: number,
    rootHashHex: string,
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
      window.setTimeout(() => {
        void root.removeEntry(opfsFileName).catch(() => {});
      }, 60_000);
      this.finishTransfer(totalBytes, rootHashHex);
    } catch (err) {
      this.failTransfer(err instanceof Error ? err.message : String(err));
    }
  }

  private finishTransfer(totalBytes: number, rootHashHex: string): void {
    const cur = transferStore.get();
    if (cur.status === "done") return;
    if (cur.direction === "receive") {
      this.sendCtrl({ t: "recv-ack", totalBytes, rootHashHex });
    }
    this.flushPendingBitmapSaveNow();
    if (this.activeResumeKey) {
      void deleteResumeRecord(this.activeResumeKey).then(() => this.refreshResumableList());
    }

    const baseStatus =
      cur.status === "paused"
        ? transitionTransfer({ status: "paused" }, { type: "RESUME" }).status
        : cur.status;
    const verifiedStatus =
      baseStatus === "verifying"
        ? "verifying"
        : transitionTransfer({ status: baseStatus }, { type: "VERIFY" }).status;
    const doneState = transitionTransfer({ status: verifiedStatus }, { type: "COMPLETE" });

    this.clearConnectTimer();
    void this.releaseWakeLock();
    for (const pc of this.pcs) pc.close();
    this.pcs = [];
    this.remoteDescSet = [];
    this.localSdpSent = [];
    this.pendingIce = [];
    this.ctrlChannel = null;
    this.worker?.terminate();
    this.worker = null;
    this.pendingOffer = null;
    this.pendingBundle = null;
    this.pendingSendPlan = null;
    this.pendingSummary = null;
    this.activeResumeKey = null;
    this.labProbe = null;

    transferStore.update((s) => ({
      ...s,
      status: doneState.status,
      bytesTransferred: totalBytes,
      etaSeconds: 0,
      verifiedIntegrity: true,
      rootHashHex,
      liveAnnouncement: `Verified & complete: ${s.file?.name ?? "transfer"}`,
    }));
    this.recordHistory("done");
  }

  private failTransfer(reason: string): void {
    this.sendCtrl({ t: "error", message: reason });
    this.recordHistory("failed");
    this.cleanupSession("failed", reason, true);
  }

  private interruptToResumable(reason: string): void {
    const cur = transferStore.get();
    if (!isTransferActive(cur.status)) return;
    this.flushPendingBitmapSaveNow();
    this.worker?.postMessage({ type: "interrupt" });
    this.clearConnectTimer();
    void this.releaseWakeLock();
    for (const pc of this.pcs) pc.close();
    this.pcs = [];
    this.remoteDescSet = [];
    this.localSdpSent = [];
    this.pendingIce = [];
    this.ctrlChannel = null;
    this.worker?.terminate();
    this.worker = null;
    void this.fsaWritable?.close().catch(() => {});
    this.fsaWritable = null;
    void this.dirWriter?.flushAndCloseAll().catch(() => {});
    this.dirWriter = null;
    void this.refreshResumableList();

    const next = transitionTransfer({ status: cur.status }, { type: "INTERRUPT", reason });
    transferStore.update((s) => ({
      ...s,
      status: next.status,
      error: reason,
      liveAnnouncement: reason,
    }));
  }

  private scheduleBitmapSave(
    key: string,
    b64: string,
    count: number,
    blockIdx: number,
    hashHex: string,
  ): void {
    if (blockIdx >= 0 && hashHex) {
      this.pendingVerifiedHashes[blockIdx] = hashHex;
    }
    this.latestBitmapSnapshot = { key, b64, count, hashes: this.pendingVerifiedHashes };
    if (this.activeBitmapSaveTimer !== null) return;
    this.activeBitmapSaveTimer = window.setTimeout(() => {
      this.activeBitmapSaveTimer = null;
      this.flushPendingBitmapSaveNow();
    }, 350);
  }

  private flushPendingBitmapSaveNow(): void {
    if (this.activeBitmapSaveTimer !== null) {
      clearTimeout(this.activeBitmapSaveTimer);
      this.activeBitmapSaveTimer = null;
    }
    const snap = this.latestBitmapSnapshot;
    if (snap) {
      this.latestBitmapSnapshot = null;
      const toSaveHashes = { ...this.pendingVerifiedHashes };
      this.pendingVerifiedHashes = {};
      void updateResumeBitmap(snap.key, snap.b64, snap.count, toSaveHashes);
    }
  }

  private startConnectTimer(): void {
    this.clearConnectTimer();
    this.connectTimer = window.setTimeout(() => {
      if (transferStore.get().status === "accepted") {
        const diag = diagnoseSpeed({ connectionTimedOut: true });
        this.recordHistory("failed");
        this.cleanupSession(
          "failed",
          diag?.message ?? "Connection timed out after 3 seconds.",
          true,
          diag,
        );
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
      verifiedIntegrity: finalStatus === "done" ? cur.verifiedIntegrity : false,
    });
  }

  private cleanupSession(
    finalStatus: "idle" | "failed" | "canceled",
    errorMsg: string | null,
    discardPartial: boolean,
    diag = transferStore.get().diagnosis,
  ): void {
    this.clearConnectTimer();
    this.flushPendingBitmapSaveNow();
    void this.releaseWakeLock();
    if (discardPartial) {
      void this.fsaWritable?.abort().catch(() => {});
      void this.dirWriter?.abortAll().catch(() => {});
    } else {
      void this.fsaWritable?.close().catch(() => {});
      void this.dirWriter?.flushAndCloseAll().catch(() => {});
    }
    this.fsaWritable = null;
    this.dirWriter = null;
    for (const pc of this.pcs) pc.close();
    this.pcs = [];
    this.remoteDescSet = [];
    this.localSdpSent = [];
    this.pendingIce = [];
    this.ctrlChannel = null;
    this.worker?.terminate();
    this.worker = null;
    this.pendingOffer = null;
    this.pendingBundle = null;
    this.pendingSendPlan = null;
    this.pendingSummary = null;
    this.activeResumeKey = null;
    this.labProbe = null;

    transferStore.update((s) => ({
      ...s,
      status: finalStatus,
      error: errorMsg,
      diagnosis: diag,
      liveAnnouncement: errorMsg ?? `Transfer ${finalStatus}`,
    }));
  }

  private countTotalBlocks(plan: SendPlan): number {
    let total = 0;
    for (const l of plan.largeEntries) {
      if (l.entry.size > 0) total += Math.ceil(l.entry.size / DEFAULT_BLOCK_SIZE);
    }
    for (const sz of plan.packTotalBytes) {
      if (sz > 0) total += Math.ceil(sz / DEFAULT_BLOCK_SIZE);
    }
    return total;
  }

  private async computeBundleFingerprint(
    bundle: CollectedBundle,
    plan: SendPlan,
  ): Promise<TransferFingerprint> {
    const pool = new LazyBlake3Pool();
    try {
      const readEdgeBlock = async (first: boolean): Promise<string> => {
        if (plan.largeEntries.length > 0 && (first || plan.packs.length === 0)) {
          const entry = first ? plan.largeEntries[0]!.entry : plan.largeEntries.at(-1)!.entry;
          if (entry.size === 0) return pool.hashBlock(new Uint8Array(0));
          const rem = entry.size % DEFAULT_BLOCK_SIZE;
          const start = first
            ? 0
            : Math.max(0, entry.size - (rem || Math.min(DEFAULT_BLOCK_SIZE, entry.size)));
          const end = first ? Math.min(DEFAULT_BLOCK_SIZE, entry.size) : entry.size;
          const ab = await entry.file.slice(start, end).arrayBuffer();
          return pool.hashBlock(new Uint8Array(ab));
        }
        if (plan.packs.length > 0) {
          const pack = first ? plan.packs[0]! : plan.packs.at(-1)!;
          if (pack.totalBytes === 0) return pool.hashBlock(new Uint8Array(0));
          const rem = pack.totalBytes % DEFAULT_BLOCK_SIZE;
          const start = first
            ? 0
            : Math.max(0, pack.totalBytes - (rem || Math.min(DEFAULT_BLOCK_SIZE, pack.totalBytes)));
          const len = first ? Math.min(DEFAULT_BLOCK_SIZE, pack.totalBytes) : pack.totalBytes - start;
          const bytes = await readPackSlice(pack, start, len);
          return pool.hashBlock(bytes);
        }
        return pool.hashBlock(new Uint8Array(0));
      };

      const firstBlockHash = await readEdgeBlock(true);
      const lastBlockHash = await readEdgeBlock(false);
      return {
        name: bundle.rootName,
        totalBytes: bundle.totalBytes,
        mtimeMs: bundle.entries[0]?.mtimeMs ?? 0,
        firstBlockHash,
        lastBlockHash,
      };
    } finally {
      pool.terminate();
    }
  }

  private async acquireWakeLock(): Promise<void> {
    try {
      if ("wakeLock" in navigator) {
        this.wakeLock = await navigator.wakeLock.request("screen");
      }
    } catch {
      // ignore if battery saver blocks wake lock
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
    this.unsubGuards?.();
    this.cleanupSession("canceled", null, false);
  }
}

async function verifyCandidatePairs(
  pcs: RTCPeerConnection[],
  allowStun: boolean,
): Promise<{
  ok: boolean;
  reason?: "non-host" | "timeout";
  badge: "Verified on your network" | "Router NAT path" | null;
}> {
  const deadline = performance.now() + 2500;
  let lastHadCandidate = false;
  while (performance.now() <= deadline) {
    let sawNone = false;
    let allHost = true;
    let anySrflx = false;
    let anyPrflx = false;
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
      if (lType === "prflx" || rType === "prflx") anyPrflx = true;
      if (lType !== "host" || rType !== "host") allHost = false;
    }

    if (anyRelay) return { ok: false, reason: "non-host", badge: null };
    if (anySrflx && !allowStun) return { ok: false, reason: "non-host", badge: null };
    if (allHost) return { ok: true, badge: "Verified on your network" };
    if (!sawNone && !anyPrflx) {
      if (allowStun && anySrflx) return { ok: true, badge: "Router NAT path" };
      return { ok: false, reason: "non-host", badge: null };
    }
    lastHadCandidate = !sawNone;
    await new Promise((r) => setTimeout(r, 25));
  }
  return { ok: false, reason: lastHadCandidate ? "non-host" : "timeout", badge: null };
}

function splitSdpSignature(rawSdp: string): { cleanSdp: string; sig: string | null } {
  const lines = rawSdp.split(/\r?\n/);
  const filtered: string[] = [];
  let sig: string | null = null;
  for (const line of lines) {
    if (line.startsWith("a=x-se-sig:")) {
      sig = line.slice("a=x-se-sig:".length).trim();
    } else if (line.length > 0) {
      filtered.push(line);
    }
  }
  return { cleanSdp: `${filtered.join("\r\n")}\r\n`, sig };
}

function findKnownPeer(deviceId: string): PeerInfo | undefined {
  return peersStore.get().find((p) => p.deviceId === deviceId);
}

async function gatherHostIce(pc: RTCPeerConnection, timeoutMs = 120): Promise<void> {
  if (pc.iceGatheringState === "complete") return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onState);
      resolve();
    };
    const onState = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener("icegatheringstatechange", onState);
  });
}

// Keep lazy reference visible for static analysis
void getZstdCodec;
