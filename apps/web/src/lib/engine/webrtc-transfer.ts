import type {
  LanSessionFileEntry,
  OneSidedCapabilityWire,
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
import {
  aggregateBroadcastSpeed,
  resolveBroadcastPerPeerConnections,
} from "./broadcast-ring.js";
import { DirectoryTreeWriter } from "./disk-writer.js";
import { collectFromFileList, type CollectedBundle } from "./file-collector.js";
import {
  DEFAULT_BLOCK_SIZE,
  DEFAULT_CHUNK_SIZE,
  FRAME_HEADER_LEN,
  MAX_CHUNK_SIZE,
  resolveOptimalPayloadBytes,
} from "./frame.js";
import { LazyBlake3Pool } from "./hash-pool.js";
import { classifyCandidatePairs, type SelectedCandidatePairInfo } from "./ice-policy.js";
import { extractSdpFingerprints, signText, verifyText, type DeviceIdentity } from "./identity.js";
import {
  buildOneSidedCapSignMessage,
  buildUploadLanFiles,
  isLanEndpointCompatible,
} from "./one-sided-utils.js";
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
import { deriveSasDigestHex, deriveSasWords, extractSafeHttpUrl } from "./sas.js";
import type { SignalingClient } from "./signaling.js";
import {
  forgetTrustedDevice,
  getTrustedDevice,
  listTrustedDevices,
  OfferRateLimiter,
  pairTrustedDevice,
  renameTrustedDevice,
  setPeerBlocked,
  setTrustedAutoAccept,
  verifyPinnedPubKey,
} from "./trusted-store.js";
import { formatMeasuredSpeed } from "$lib/state/format.js";
import { computeLinkEfficiencyPct, diagnoseSpeed } from "$lib/state/speed-doctor.js";
import {
  appendHistory,
  INITIAL_TRANSFER_VIEW,
  pairingPromptStore,
  peersStore,
  refreshHistoryStore,
  resumableStore,
  settingsStore,
  transferStore,
  trustedDevicesStore,
  turboStore,
  updateSettings,
} from "$lib/state/stores.js";
import { isTransferActive, transitionTransfer } from "$lib/state/transfer-machine.js";

export { sanitizeFileName };

const CONNECT_TIMEOUT_MS = 6500;
const DEFAULT_ICE_GATHER_MS = 450;
const PROBE_THRESHOLD_BYTES = 4 * 1024 * 1024;
const PROBE_STEP_DURATION_MS = 250;
const MANIFEST_CHUNK_SIZE = 64;

export interface PickerWindow extends Window {
  showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>;
  showDirectoryPicker?: (options?: { mode?: "read" | "readwrite" }) => Promise<FileSystemDirectoryHandle>;
}

interface IncomingOfferContext {
  transferId: number;
  offerKind: "bundle" | "text";
  fromPeer: PeerInfo;
  file: TransferFileMeta;
  manifest: TransferManifestSummary;
  peerConnections: number;
  chunkBytes: number;
  resumeOfTransferId?: number | undefined;
  existingResume: ResumeTransferRecord | null;
  preferOneSided?: boolean;
  lanFiles?: LanSessionFileEntry[];
  oneSidedCapability?: OneSidedCapabilityWire;
}

interface BroadcastPeerSession {
  peer: PeerInfo;
  count: number;
  pcs: RTCPeerConnection[];
  remoteDescSet: boolean[];
  localSdpSent: boolean[];
  pendingIce: RTCIceCandidateInit[][];
  ctrlChannel: RTCDataChannel | null;
  ctrlOpen: boolean;
  workerOpen: boolean;
  handshakeStarted: boolean;
  manifestSent: boolean;
  recvReady: boolean;
  finished: boolean;
  dropped: boolean;
  sentBlockHashes: Set<number>;
  graceTimer?: ReturnType<typeof setTimeout> | null;
  oneSidedAbort?: AbortController | null;
  closedDataChannels?: number;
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
  private opfsOffloadWorker: Worker | null = null;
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
  private transferAcceptedAtMs: number | null = null;
  private transferStartedAtMs: number | null = null;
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
  private offerRateLimiter = new OfferRateLimiter(5, 10_000, 15_000);
  private broadcastPeers = new Map<string, BroadcastPeerSession>();
  private broadcastProducerStarted = false;
  private broadcastHashes: string[] = [];
  private oneSidedAbort: AbortController | null = null;
  private oneSidedSessionMode:
    | "none"
    | "browser-upload"
    | "browser-download"
    | "desktop-receive"
    | "desktop-serve" = "none";
  private pendingIncomingOfferForFallback: IncomingOfferContext | null = null;
  private lastOfferAttempt:
    | {
        kind: "single";
        peer: PeerInfo;
        bundle: CollectedBundle;
        offerKind: "bundle" | "text";
        resumeRecord?: ResumeTransferRecord | undefined;
        textPayload: string | null;
        textSafeUrl: string | null;
      }
    | {
        kind: "broadcast";
        peers: PeerInfo[];
        bundle: CollectedBundle;
      }
    | null = null;

  constructor(identity: DeviceIdentity, signal: SignalingClient) {
    this.identity = identity;
    this.signal = signal;
    this.unsubSignal = this.signal.onSignal((fromId, rawPayload) => {
      void this.handlePeerSignal(fromId, rawPayload);
    });
    this.attachGuards();
    void this.refreshResumableList();
    void this.refreshTrustedList();
    void refreshHistoryStore();
  }

  async refreshTrustedList(): Promise<void> {
    const list = await listTrustedDevices();
    trustedDevicesStore.set(list);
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

  async sendText(peer: PeerInfo, rawText: string): Promise<void> {
    const clean = rawText;
    if (!clean.trim()) {
      throw new Error("Enter text or a link before sending.");
    }
    const safeUrl = extractSafeHttpUrl(clean);
    const label = safeUrl ? "Shared link" : "Text snippet";
    const file = new File([clean], label, { type: "text/plain;charset=utf-8" });
    const bundle = collectFromFileList([file], false);
    await this.sendBundleInternal(peer, bundle, "text", undefined, clean, safeUrl);
  }

  async sendBundle(
    peer: PeerInfo,
    bundle: CollectedBundle,
    resumeRecord?: ResumeTransferRecord,
  ): Promise<void> {
    await this.sendBundleInternal(peer, bundle, "bundle", resumeRecord, null, null);
  }

  async sendBroadcastBundle(peers: PeerInfo[], bundle: CollectedBundle): Promise<void> {
    if (peers.length === 0) throw new Error("Select at least one recipient.");
    if (peers.length === 1) {
      await this.sendBundle(peers[0]!, bundle);
      return;
    }
    if (isTransferActive(transferStore.get().status)) {
      throw new Error("A transfer is already active.");
    }
    if (bundle.entries.length === 0) {
      throw new Error("Select at least one file to broadcast.");
    }

    const plan = buildSendPlan(bundle.entries);
    const fingerprint = await this.computeBundleFingerprint(bundle, plan);
    const totalBlocks = this.countTotalBlocks(plan);
    const transferId = (crypto.getRandomValues(new Uint32Array(1))[0] ?? 1) || 1;
    const perPeerConns = resolveBroadcastPerPeerConnections(peers.length);
    const groupId = `bc-${transferId}`;

    const summary: TransferManifestSummary = {
      isFolder: bundle.isFolder,
      rootName: bundle.rootName,
      entryCount: bundle.entries.length,
      totalBytes: bundle.totalBytes,
      blockSize: DEFAULT_BLOCK_SIZE,
      totalBlocks,
      packCount: plan.packs.length,
      smallFileCount: plan.smallFileCount,
      previewNames: bundle.entries.slice(0, 5).map((e) => e.relativePath),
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
    this.activePeer = peers[0]!;
    this.activeTransferId = transferId;
    this.activeResumeKey = null;
    this.broadcastProducerStarted = false;
    this.broadcastHashes = [];
    this.broadcastPeers.clear();

    const worker = new Worker(new URL("./io-worker.ts", import.meta.url), { type: "module" });
    this.terminateWorkers();
    this.worker = worker;

    for (const p of peers) {
      this.broadcastPeers.set(p.deviceId, {
        peer: p,
        count: perPeerConns,
        pcs: [],
        remoteDescSet: new Array<boolean>(perPeerConns).fill(false),
        localSdpSent: new Array<boolean>(perPeerConns).fill(false),
        pendingIce: Array.from({ length: perPeerConns }, () => []),
        ctrlChannel: null,
        ctrlOpen: false,
        workerOpen: false,
        handshakeStarted: false,
        manifestSent: false,
        recvReady: false,
        finished: false,
        dropped: false,
        sentBlockHashes: new Set<number>(),
      });
    }

    worker.onmessage = (ev: MessageEvent<{ type: string; [key: string]: unknown }>) => {
      const m = ev.data;
      if (m.type === "broadcast-peer-channels-open") {
        const bp = this.broadcastPeers.get(String(m.peerId));
        if (bp) {
          bp.workerOpen = true;
          void this.maybeStartBroadcastPeerHandshake(bp);
        }
      } else if (m.type === "broadcast-block-hash") {
        const idx = Number(m.blockIndex);
        const hex = String(m.hashHex ?? "");
        this.broadcastHashes[idx] = hex;
        for (const bp of this.broadcastPeers.values()) {
          if (bp.ctrlOpen && bp.manifestSent && !bp.dropped && !bp.sentBlockHashes.has(idx)) {
            bp.sentBlockHashes.add(idx);
            bp.ctrlChannel?.send(JSON.stringify({ t: "blockHash", blockIndex: idx, hashHex: hex }));
          }
        }
      } else if (m.type === "broadcast-peer-progress") {
        const pid = String(m.peerId);
        const bytes = Number(m.bytesTransferred);
        const blocks = Number(m.verifiedBlocks ?? 0);
        const bps = Number(m.speedBytesPerSec ?? 0);
        const paced = Boolean(m.paced);
        transferStore.update((s) => {
          const nextRecs = s.broadcastRecipients.map((r) =>
            r.peerId === pid
              ? {
                  ...r,
                  status: "transferring" as const,
                  bytesTransferred: bytes,
                  verifiedBlocks: blocks,
                  speedBytesPerSec: bps,
                  paced,
                }
              : r,
          );
          const maxBytes = Math.max(0, ...nextRecs.map((r) => r.bytesTransferred));
          const maxBlocks = Math.max(0, ...nextRecs.map((r) => r.verifiedBlocks));
          const totalSpeed = aggregateBroadcastSpeed(nextRecs);
          if (this.transferStartedAtMs === null) {
            this.transferStartedAtMs = Date.now();
          }
          return {
            ...s,
            status: s.status === "accepted" || s.status === "offered" ? "transferring" : s.status,
            startedAtMs: s.startedAtMs ?? this.transferStartedAtMs,
            bytesTransferred: maxBytes,
            verifiedBlocks: maxBlocks,
            speedBytesPerSec: totalSpeed,
            broadcastRecipients: nextRecs,
          };
        });
      } else if (m.type === "broadcast-peer-send-finished") {
        const bp = this.broadcastPeers.get(String(m.peerId));
        if (bp && !bp.dropped && bp.ctrlChannel?.readyState === "open") {
          bp.ctrlChannel.send(
            JSON.stringify({ t: "send-finished", rootHashHex: String(m.rootHashHex ?? "") }),
          );
        }
      } else if (m.type === "broadcast-peer-error") {
        const pid = String(m.peerId);
        const reason = String(m.message ?? "Disconnected");
        this.dropBroadcastPeer(pid, reason.includes("Stalled") ? "Stalled" : "Disconnected");
      } else if (m.type === "worker-error") {
        this.failTransfer(String(m.message));
      }
    };

    transferStore.set({
      ...INITIAL_TRANSFER_VIEW,
      transferId,
      status: transitionTransfer({ status: "idle" }, { type: "OFFER" }).status,
      direction: "send",
      offerKind: "bundle",
      peer: peers[0]!,
      file: fileMeta,
      manifest: summary,
      totalBytes: bundle.totalBytes,
      totalBlocks,
      peerConnections: perPeerConns,
      broadcastRecipients: peers.map((p) => ({
        peerId: p.deviceId,
        peerName: p.name,
        status: "offered" as const,
        bytesTransferred: 0,
        verifiedBlocks: 0,
        totalBytes: bundle.totalBytes,
        speedBytesPerSec: 0,
        verifiedIntegrity: false,
      })),
      liveAnnouncement: `Waiting for ${peers.length} devices to accept ${bundle.rootName}`,
    });

    const allowStun = settingsStore.get().allowStun;
    this.lastOfferAttempt = {
      kind: "broadcast",
      peers: [...peers],
      bundle,
    };

    for (const p of peers) {
      this.signal.sendSignal(p.deviceId, {
        kind: "transferOffer",
        transferId,
        file: fileMeta,
        peerConnections: perPeerConns,
        chunkBytes: MAX_CHUNK_SIZE,
        offerKind: "bundle",
        broadcastGroupId: groupId,
        manifest: summary,
        allowStun,
      } satisfies PeerSignalPayload);
    }
  }

  async initiatePairing(peer: PeerInfo): Promise<void> {
    if (!peer.pubKey) {
      throw new Error("Peer has not advertised an identity key yet.");
    }
    const sasWords = await deriveSasWords(this.identity.pubKey, peer.pubKey);
    const sasDigest = await deriveSasDigestHex(this.identity.pubKey, peer.pubKey);
    const pairingId = `pair-${crypto.getRandomValues(new Uint32Array(1))[0] ?? 1}`;
    pairingPromptStore.set({
      pairingId,
      direction: "outgoing",
      peer,
      initiatorName: settingsStore.get().deviceName,
      sasDigest,
      sasWords,
      remoteConfirmed: false,
      localConfirmed: false,
    });
    this.signal.sendSignal(peer.deviceId, {
      kind: "pairRequest",
      pairingId,
      initiatorName: settingsStore.get().deviceName,
      sasDigest,
    } satisfies PeerSignalPayload);
  }

  async confirmCurrentPairing(): Promise<void> {
    const prompt = pairingPromptStore.get();
    if (!prompt) return;
    await pairTrustedDevice({
      peer: prompt.peer,
      sasWords: prompt.sasWords,
    });
    await this.refreshTrustedList();
    this.signal.sendSignal(prompt.peer.deviceId, {
      kind: "pairConfirm",
      pairingId: prompt.pairingId,
      sasDigest: prompt.sasDigest,
    } satisfies PeerSignalPayload);

    if (prompt.remoteConfirmed || prompt.direction === "incoming") {
      pairingPromptStore.set(null);
    } else {
      pairingPromptStore.update((cur) => (cur ? { ...cur, localConfirmed: true } : null));
    }
  }

  rejectCurrentPairing(): void {
    const prompt = pairingPromptStore.get();
    if (!prompt) return;
    this.signal.sendSignal(prompt.peer.deviceId, {
      kind: "pairReject",
      pairingId: prompt.pairingId,
    } satisfies PeerSignalPayload);
    pairingPromptStore.set(null);
  }

  async markCurrentTransferPeerVerified(): Promise<void> {
    const cur = transferStore.get();
    if (!cur.peer || !cur.peer.pubKey) return;
    const sasWords = cur.sasWords ?? (await deriveSasWords(this.identity.pubKey, cur.peer.pubKey));
    await pairTrustedDevice({
      peer: cur.peer,
      sasWords,
    });
    await this.refreshTrustedList();
    transferStore.update((s) => ({ ...s, peerTrusted: true, sasWords }));
  }

  async renamePairedDevice(deviceId: string, nickname: string): Promise<void> {
    await renameTrustedDevice(deviceId, nickname);
    await this.refreshTrustedList();
  }

  async togglePairedAutoAccept(deviceId: string, enabled: boolean): Promise<void> {
    await setTrustedAutoAccept(deviceId, enabled);
    await this.refreshTrustedList();
  }

  async togglePeerBlocked(peer: PeerInfo, blocked: boolean): Promise<void> {
    await setPeerBlocked(peer, blocked);
    await this.refreshTrustedList();
  }

  async forgetPairedDevice(deviceId: string): Promise<void> {
    await forgetTrustedDevice(deviceId);
    await this.refreshTrustedList();
  }

  private async sendBundleInternal(
    peer: PeerInfo,
    bundle: CollectedBundle,
    offerKind: "bundle" | "text",
    resumeRecord?: ResumeTransferRecord,
    textPayload: string | null = null,
    textSafeUrl: string | null = null,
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
    const useProbeCount =
      offerKind === "text" ? 1 : bundle.totalBytes >= PROBE_THRESHOLD_BYTES ? 8 : 2;
    const transferId = (crypto.getRandomValues(new Uint32Array(1))[0] ?? 1) || 1;
    const trusted = await getTrustedDevice(peer.deviceId);
    const displayPeer: PeerInfo =
      trusted?.nickname && !trusted.blocked ? { ...peer, name: trusted.nickname } : peer;

    const previewNames = bundle.entries.slice(0, 5).map((e) => e.relativePath);
    const summary: TransferManifestSummary = {
      isFolder: offerKind === "text" ? false : bundle.isFolder,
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
      mime:
        offerKind === "text"
          ? "text/plain"
          : bundle.isFolder
            ? "application/x-directory"
            : (bundle.entries[0]?.mime || "application/octet-stream"),
    };

    const preferOneSided =
      offerKind !== "text" &&
      Boolean(displayPeer.caps.turbo?.lanHttps) &&
      isLanEndpointCompatible(displayPeer.caps.turbo!.lanHttps!.baseUrl);
    const lanFiles = preferOneSided ? buildUploadLanFiles(bundle.entries) : undefined;

    this.pendingBundle = bundle;
    this.pendingSendPlan = plan;
    this.pendingSummary = summary;
    this.activePeer = displayPeer;
    this.activeTransferId = transferId;
    this.activeResumeKey = buildFingerprintKey(fingerprint);
    this.oneSidedSessionMode = "none";
    this.lastOfferAttempt = {
      kind: "single",
      peer: displayPeer,
      bundle,
      offerKind,
      resumeRecord,
      textPayload,
      textSafeUrl,
    };
    this.senderPrecomputedHashes = {
      0: fingerprint.firstBlockHash,
      ...(totalBlocks > 1 ? { [totalBlocks - 1]: fingerprint.lastBlockHash } : {}),
    };

    transferStore.set({
      ...INITIAL_TRANSFER_VIEW,
      transferId,
      status: transitionTransfer({ status: "idle" }, { type: "OFFER" }).status,
      mode: preferOneSided ? "one-sided-turbo" : "web",
      direction: "send",
      offerKind,
      peer: displayPeer,
      file: fileMeta,
      manifest: summary,
      totalBytes: bundle.totalBytes,
      totalBlocks,
      peerConnections: preferOneSided ? 4 : useProbeCount,
      peerTrusted: Boolean(trusted?.verified),
      textPayload,
      textSafeUrl,
      liveAnnouncement: `Waiting for ${displayPeer.name} to accept ${bundle.rootName}`,
    });

    this.signal.sendSignal(displayPeer.deviceId, {
      kind: "transferOffer",
      transferId,
      file: fileMeta,
      peerConnections: useProbeCount,
      chunkBytes: MAX_CHUNK_SIZE,
      offerKind,
      manifest: summary,
      ...(resumeRecord ? { resumeOfTransferId: resumeRecord.transferId } : {}),
      allowStun: settingsStore.get().allowStun,
      ...(preferOneSided && lanFiles ? { preferOneSided: true, lanFiles } : {}),
    } satisfies PeerSignalPayload);
  }

  /**
   * Provisions a One-Sided Turbo serve session in the local desktop Turbo helper and sends
   * a signed capability offer to any browser peer on the same LAN.
   */
  async sendOneSidedTurboNative(
    peer: PeerInfo,
    pickMode: "files" | "folder" | "paths",
    explicitPaths?: string[],
  ): Promise<void> {
    if (isTransferActive(transferStore.get().status)) {
      throw new Error("A transfer is already active.");
    }
    const localTurbo = turboStore.get();
    if (localTurbo.status !== "connected" || !localTurbo.lanHttps) {
      throw new Error(
        "Connect ShareEngine Turbo with LAN HTTP/HTTPS enabled to serve native files to browsers.",
      );
    }

    const trusted = await getTrustedDevice(peer.deviceId);
    const displayPeer: PeerInfo =
      trusted?.nickname && !trusted.blocked ? { ...peer, name: trusted.nickname } : peer;

    const bridge = await import("./turbo-bridge.js");
    const res = await bridge.provisionOneSidedSendCapability(
      this.identity,
      displayPeer,
      pickMode,
      explicitPaths,
    );
    if (res.canceledPicker) return;

    const previewNames = res.capability.files.slice(0, 5).map((f) => f.relativePath);
    const summary: TransferManifestSummary = {
      isFolder: res.isFolder,
      rootName: res.rootName,
      entryCount: res.capability.files.length,
      totalBytes: res.totalBytes,
      blockSize: res.blockSize || DEFAULT_BLOCK_SIZE,
      totalBlocks: res.totalBlocks,
      packCount: 0,
      smallFileCount: 0,
      previewNames,
    };
    const fileMeta: TransferFileMeta = {
      name: res.rootName,
      size: res.totalBytes,
      mime: res.isFolder ? "application/x-directory" : "application/octet-stream",
    };

    this.pendingBundle = null;
    this.pendingSendPlan = null;
    this.pendingSummary = summary;
    this.activePeer = displayPeer;
    this.activeTransferId = res.capability.transferId;
    this.activeResumeKey = null;
    this.oneSidedSessionMode = "desktop-serve";

    transferStore.set({
      ...INITIAL_TRANSFER_VIEW,
      transferId: res.capability.transferId,
      status: transitionTransfer({ status: "idle" }, { type: "OFFER" }).status,
      mode: "one-sided-turbo",
      direction: "send",
      offerKind: "bundle",
      peer: displayPeer,
      file: fileMeta,
      manifest: summary,
      totalBytes: res.totalBytes,
      totalBlocks: res.totalBlocks,
      peerConnections: 4,
      peerTrusted: Boolean(trusted?.verified),
      liveAnnouncement: `Waiting for ${displayPeer.name} to accept ${res.rootName}`,
    });

    this.signal.sendSignal(displayPeer.deviceId, {
      kind: "transferOffer",
      transferId: res.capability.transferId,
      file: fileMeta,
      peerConnections: 4,
      chunkBytes: res.blockSize || DEFAULT_BLOCK_SIZE,
      offerKind: "bundle",
      manifest: summary,
      allowStun: settingsStore.get().allowStun,
      preferOneSided: true,
      lanFiles: res.capability.files,
      oneSided: res.capability,
    } satisfies PeerSignalPayload);
  }

  /**
   * Section 15.2: `pickerPromise` MUST already be invoked synchronously inside the user
   * click handler before calling this async method. (For auto-accepted trusted transfers,
   * `pickerPromise` is `null` and OPFS 4 MiB aligned staging is used cleanly.)
   */
  async acceptIncoming(
    pickerPromise: Promise<FileSystemFileHandle | FileSystemDirectoryHandle> | null,
    existingResume: ResumeTransferRecord | null = null,
  ): Promise<void> {
    const offer = this.pendingOffer;
    if (!offer) return;
    this.transferAcceptedAtMs = Date.now();

    let pickedHandle: FileSystemFileHandle | FileSystemDirectoryHandle | null = null;
    if (pickerPromise !== null && offer.offerKind !== "text") {
      try {
        pickedHandle = await pickerPromise;
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        pickedHandle = null;
      }
    }

    const useResume = offer.offerKind === "text" ? null : (existingResume ?? offer.existingResume);

    if (offer.oneSidedCapability && offer.offerKind !== "text") {
      const cap = offer.oneSidedCapability;
      const isDirHandle = Boolean(pickedHandle && "getDirectoryHandle" in pickedHandle);
      const isFileHandle = Boolean(pickedHandle && "createWritable" in pickedHandle);
      const cur = transferStore.get();
      const nextStatus =
        cur.status === "resumable"
          ? transitionTransfer({ status: "resumable" }, { type: "ACCEPT" }).status
          : transitionTransfer({ status: cur.status }, { type: "ACCEPT" }).status;

      this.oneSidedSessionMode = "browser-download";
      transferStore.update((s) => ({
        ...s,
        status: nextStatus,
        mode: "one-sided-turbo",
        savedViaFsa: !offer.manifest.isFolder && isFileHandle,
        savedViaDirectory: offer.manifest.isFolder && isDirHandle,
        liveAnnouncement: `Downloading ${offer.manifest.rootName} via One-Sided Turbo…`,
      }));
      this.signal.sendSignal(offer.fromPeer.deviceId, {
        kind: "transferAccept",
        transferId: offer.transferId,
      } satisfies PeerSignalPayload);
      void this.startOneSidedDownload(offer, cap, pickedHandle);
      return;
    }

    if (offer.preferOneSided && offer.lanFiles && offer.lanFiles.length > 0 && offer.offerKind !== "text") {
      try {
        const bridge = await import("./turbo-bridge.js");
        const fpKey = offer.manifest.fingerprint
          ? buildFingerprintKey(offer.manifest.fingerprint)
          : undefined;
        const cap = await bridge.provisionOneSidedReceiveCapability(this.identity, {
          transferId: offer.transferId,
          peerDeviceId: offer.fromPeer.deviceId,
          peerName: offer.fromPeer.name,
          rootName: offer.manifest.rootName,
          isFolder: offer.manifest.isFolder,
          totalBytes: offer.manifest.totalBytes,
          blockSize: offer.manifest.blockSize || DEFAULT_BLOCK_SIZE,
          totalBlocks: offer.manifest.totalBlocks,
          ...(fpKey ? { fingerprintKey: fpKey } : {}),
          files: offer.lanFiles,
        });
        this.oneSidedSessionMode = "desktop-receive";
        this.pendingIncomingOfferForFallback = offer;
        const curSt = transferStore.get().status;
        const runningStatus =
          curSt === "transferring"
            ? "transferring"
            : curSt === "accepted"
              ? transitionTransfer({ status: "accepted" }, { type: "START" }).status
              : transitionTransfer(
                  { status: transitionTransfer({ status: curSt }, { type: "ACCEPT" }).status },
                  { type: "START" },
                ).status;
        transferStore.update((s) => ({
          ...s,
          status: runningStatus,
          startedAtMs: s.startedAtMs ?? (this.transferStartedAtMs = Date.now()),
          mode: "one-sided-turbo",
          liveAnnouncement: `Receiving ${offer.manifest.rootName} via One-Sided Turbo…`,
        }));
        this.signal.sendSignal(offer.fromPeer.deviceId, {
          kind: "transferAccept",
          transferId: offer.transferId,
          oneSided: cap,
        } satisfies PeerSignalPayload);
        return;
      } catch {
        this.oneSidedSessionMode = "none";
        this.pendingIncomingOfferForFallback = null;
      }
    }

    let fileHandle: FileSystemFileHandle | null = null;
    let dirHandle: FileSystemDirectoryHandle | null = null;
    let storageMode: "opfs-file" | "opfs-zip64" | "opfs-text" | "fsa-file" | "fsa-dir" =
      offer.offerKind === "text"
        ? "opfs-text"
        : offer.manifest.isFolder
          ? "opfs-zip64"
          : "opfs-file";

    if (offer.offerKind !== "text") {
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
    this.transferAcceptedAtMs = Date.now();
    this.signal.sendSignal(offer.fromPeer.deviceId, {
      kind: "transferDecline",
      transferId: offer.transferId,
    } satisfies PeerSignalPayload);

    this.cleanupSession("canceled", null, true);
  }

  pauseActive(): void {
    const cur = transferStore.get();
    if (cur.status !== "transferring" || cur.mode !== "web") return;
    const next = transitionTransfer({ status: cur.status }, { type: "PAUSE" });
    this.worker?.postMessage({ type: "pause" });
    if (this.broadcastPeers.size > 0) {
      for (const bp of this.broadcastPeers.values()) {
        if (bp.ctrlChannel?.readyState === "open") {
          bp.ctrlChannel.send(JSON.stringify({ t: "pause" }));
        }
      }
    } else {
      this.sendCtrl({ t: "pause" });
    }
    transferStore.update((s) => ({ ...s, status: next.status }));
  }

  resumeActive(): void {
    const cur = transferStore.get();
    if (cur.status !== "paused" || cur.mode !== "web") return;
    const next = transitionTransfer({ status: cur.status }, { type: "RESUME" });
    this.worker?.postMessage({ type: "resume" });
    if (this.broadcastPeers.size > 0) {
      for (const bp of this.broadcastPeers.values()) {
        if (bp.ctrlChannel?.readyState === "open") {
          bp.ctrlChannel.send(JSON.stringify({ t: "resume" }));
        }
      }
    } else {
      this.sendCtrl({ t: "resume" });
    }
    transferStore.update((s) => ({ ...s, status: next.status }));
  }

  cancelActive(): void {
    const cur = transferStore.get();
    if (!isTransferActive(cur.status) && cur.status !== "resumable") return;
    if (this.broadcastPeers.size > 0 && this.activeTransferId !== null) {
      for (const bp of this.broadcastPeers.values()) {
        this.signal.sendSignal(bp.peer.deviceId, {
          kind: "transferCancel",
          transferId: this.activeTransferId,
        } satisfies PeerSignalPayload);
      }
    } else if (this.activePeer && this.activeTransferId !== null) {
      this.signal.sendSignal(this.activePeer.deviceId, {
        kind: "transferCancel",
        transferId: this.activeTransferId,
      } satisfies PeerSignalPayload);
    }
    const activeTid = this.activeTransferId;
    if (
      (this.oneSidedSessionMode === "desktop-receive" ||
        this.oneSidedSessionMode === "desktop-serve") &&
      activeTid !== null
    ) {
      void import("./turbo-bridge.js")
        .then((m) => m.cancelActiveViaTurbo(activeTid, false))
        .catch(() => {});
    }
    this.oneSidedAbort?.abort();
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
    this.lastOfferAttempt = null;
    transferStore.set(INITIAL_TRANSFER_VIEW);
  }

  /**
   * Enables `Allow STUN` in user settings and immediately retries the last
   * failed outgoing transfer attempt with STUN reflexive fallback active.
   */
  async enableStunAndRetry(): Promise<void> {
    updateSettings({ allowStun: true });
    const attempt = this.lastOfferAttempt;
    if (!attempt) return;
    if (attempt.kind === "single") {
      await this.sendBundleInternal(
        attempt.peer,
        attempt.bundle,
        attempt.offerKind,
        attempt.resumeRecord,
        attempt.textPayload,
        attempt.textSafeUrl,
      );
    } else {
      await this.sendBroadcastBundle(attempt.peers, attempt.bundle);
    }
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
        const rawKnown = findKnownPeer(fromId) ?? {
          deviceId: fromId,
          name: "Nearby Device",
          kind: "unknown",
          browser: "Browser",
          caps: { web: true },
          pubKey: "",
        };

        const trusted = await getTrustedDevice(fromId);
        if (trusted?.blocked) {
          this.signal.sendSignal(fromId, {
            kind: "transferDecline",
            transferId: msg.transferId,
          } satisfies PeerSignalPayload);
          return;
        }
        if (!this.offerRateLimiter.allow(fromId)) {
          this.signal.sendSignal(fromId, {
            kind: "transferDecline",
            transferId: msg.transferId,
          } satisfies PeerSignalPayload);
          return;
        }

        const pinStatus = await verifyPinnedPubKey(fromId, rawKnown.pubKey);
        if (pinStatus === "mismatch") {
          this.signal.sendSignal(fromId, {
            kind: "transferDecline",
            transferId: msg.transferId,
          } satisfies PeerSignalPayload);
          transferStore.update((s) => ({
            ...s,
            error: `Identity key changed for ${trusted?.nickname ?? rawKnown.name}. Rejected unverified offer.`,
            keyMismatchWarning: `Identity key mismatch detected for ${trusted?.nickname ?? rawKnown.name}.`,
          }));
          return;
        }

        if (isTransferActive(transferStore.get().status)) {
          this.signal.sendSignal(fromId, {
            kind: "transferDecline",
            transferId: msg.transferId,
          } satisfies PeerSignalPayload);
          return;
        }

        const knownPeer: PeerInfo =
          trusted?.nickname && !trusted.blocked ? { ...rawKnown, name: trusted.nickname } : rawKnown;
        const offerKind: "bundle" | "text" = msg.offerKind === "text" ? "text" : "bundle";

        let verifiedOneSidedCap: OneSidedCapabilityWire | undefined;
        if (msg.oneSided) {
          const sigOk =
            Boolean(rawKnown.pubKey) &&
            Boolean(msg.oneSided.sig) &&
            msg.oneSided.transferId === msg.transferId &&
            (await verifyText(
              rawKnown.pubKey,
              buildOneSidedCapSignMessage(msg.oneSided),
              msg.oneSided.sig,
            ));
          if (!sigOk) {
            this.signal.sendSignal(fromId, {
              kind: "transferDecline",
              transferId: msg.transferId,
            } satisfies PeerSignalPayload);
            return;
          }
          if (isLanEndpointCompatible(msg.oneSided.baseUrl)) {
            verifiedOneSidedCap = msg.oneSided;
          }
        }

        const localTurbo = turboStore.get();
        const canTurboLanReceive = Boolean(
          !verifiedOneSidedCap &&
            offerKind !== "text" &&
            msg.preferOneSided &&
            msg.lanFiles &&
            msg.lanFiles.length > 0 &&
            localTurbo.status === "connected" &&
            localTurbo.lanHttps &&
            isLanEndpointCompatible(localTurbo.lanHttps.baseUrl),
        );

        // Section 15.2: run storage estimate BEFORE user clicks Accept (skip when Desktop Turbo writes directly to OS disk)
        let availableBytes: number | null = null;
        let insufficient = false;
        if (offerKind !== "text" && !canTurboLanReceive && navigator.storage?.estimate) {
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

        const resumeMatch =
          offerKind !== "text" && !canTurboLanReceive && summary.fingerprint
            ? await findResumeRecord(summary.fingerprint)
            : null;

        const pairSasWords =
          trusted?.sasWords && trusted.sasWords.length === 4
            ? trusted.sasWords
            : knownPeer.pubKey
              ? await deriveSasWords(this.identity.pubKey, knownPeer.pubKey)
              : null;

        const useOneSidedOffer = Boolean(verifiedOneSidedCap) || canTurboLanReceive;
        const offerCtx: IncomingOfferContext = {
          transferId: msg.transferId,
          offerKind,
          fromPeer: knownPeer,
          file: { ...msg.file, name: sanitizeFileName(msg.file.name) },
          manifest: summary,
          peerConnections: offerKind === "text" ? 1 : Math.max(1, Math.min(8, msg.peerConnections)),
          chunkBytes: Math.max(16 * 1024, Math.min(MAX_CHUNK_SIZE, msg.chunkBytes)),
          resumeOfTransferId: msg.resumeOfTransferId,
          existingResume: resumeMatch,
          preferOneSided: useOneSidedOffer,
          ...(msg.lanFiles ? { lanFiles: msg.lanFiles } : {}),
          ...(verifiedOneSidedCap ? { oneSidedCapability: verifiedOneSidedCap } : {}),
        };
        this.pendingOffer = offerCtx;
        this.activePeer = knownPeer;
        this.activeTransferId = msg.transferId;
        this.activeResumeKey =
          offerKind !== "text" && summary.fingerprint
            ? buildFingerprintKey(summary.fingerprint)
            : null;

        const shouldAutoAccept = Boolean(trusted?.verified && trusted.autoAccept && !insufficient);

        transferStore.set({
          ...INITIAL_TRANSFER_VIEW,
          transferId: msg.transferId,
          status: transitionTransfer({ status: "idle" }, { type: "OFFER" }).status,
          mode: useOneSidedOffer ? "one-sided-turbo" : "web",
          usesLocalTurboDisk: canTurboLanReceive,
          direction: "receive",
          offerKind,
          peer: knownPeer,
          file: offerCtx.file,
          manifest: summary,
          totalBytes: summary.totalBytes,
          totalBlocks: summary.totalBlocks,
          verifiedBlocks: resumeMatch?.completedBlocks ?? 0,
          peerConnections: useOneSidedOffer ? 4 : offerCtx.peerConnections,
          storageAvailableBytes: availableBytes,
          storageInsufficient: insufficient,
          sasWords: pairSasWords,
          peerTrusted: Boolean(trusted?.verified),
          peerAutoAccepted: shouldAutoAccept,
          senderAllowStun: Boolean(msg.allowStun),
          liveAnnouncement: shouldAutoAccept
            ? `Auto-accepting from trusted device ${knownPeer.name}`
            : `${knownPeer.name} wants to send ${summary.rootName}`,
        });

        if (shouldAutoAccept) {
          await this.acceptIncoming(null, resumeMatch);
        }
        break;
      }

      case "transferAccept": {
        if (this.activeTransferId !== msg.transferId) return;

        if (this.broadcastPeers.size > 0) {
          const bp = this.broadcastPeers.get(fromId);
          if (!bp || bp.dropped) return;
          const useCount = Math.max(1, Math.min(4, msg.maxPeerConnections ?? bp.count));
          bp.count = useCount;
          this.markBroadcastRecipientStatus(fromId, "accepted");
          if (!this.broadcastProducerStarted && this.pendingBundle && this.pendingSendPlan) {
            this.broadcastProducerStarted = true;
            const accepted = transitionTransfer({ status: transferStore.get().status }, { type: "ACCEPT" });
            transferStore.update((s) => ({
              ...s,
              status: accepted.status,
              liveAnnouncement: `Starting multi-device broadcast…`,
            }));
            this.worker?.postMessage({
              type: "start-broadcast-bundle",
              transferId: msg.transferId,
              peerIds: Array.from(this.broadcastPeers.keys()),
              files: this.pendingBundle.entries.map((e, idx) => ({
                index: idx,
                file: e.file,
                relativePath: e.relativePath,
                size: e.size,
                mtimeMs: e.mtimeMs,
                mime: e.mime,
              })),
              manifestEntries: this.pendingSendPlan.manifestEntries,
              packTotalBytes: this.pendingSendPlan.packTotalBytes,
              payloadBytes: DEFAULT_CHUNK_SIZE - FRAME_HEADER_LEN,
              initialCredits: DEFAULT_CREDIT_WINDOW_BLOCKS,
              compressionMode: settingsStore.get().compression,
              linkCapacityBps: 30_000_000,
            });
          }

          if (msg.oneSided && this.pendingBundle) {
            const cap = msg.oneSided;
            const sigOk =
              Boolean(bp.peer.pubKey) &&
              Boolean(cap.sig) &&
              cap.transferId === msg.transferId &&
              (await verifyText(bp.peer.pubKey, buildOneSidedCapSignMessage(cap), cap.sig));
            if (sigOk && isLanEndpointCompatible(cap.baseUrl)) {
              this.worker?.postMessage({ type: "broadcast-peer-drop", peerId: bp.peer.deviceId });
              void this.startBroadcastOneSidedUpload(bp, this.pendingBundle, msg.transferId, cap);
              return;
            }
          }

          await this.setupBroadcastPeerSender(bp, msg.transferId);
          return;
        }

        if (this.oneSidedSessionMode === "desktop-serve") {
          const cur = transferStore.get();
          if (cur.status === "offered" || cur.status === "accepted") {
            const accepted = transitionTransfer({ status: cur.status }, { type: "ACCEPT" });
            const running = transitionTransfer({ status: accepted.status }, { type: "START" });
            this.transferStartedAtMs = this.transferStartedAtMs ?? Date.now();
            transferStore.update((s) => ({
              ...s,
              status: running.status,
              startedAtMs: s.startedAtMs ?? this.transferStartedAtMs,
              mode: "one-sided-turbo",
              liveAnnouncement: `${this.activePeer?.name ?? "Peer"} accepted. Serving files via One-Sided Turbo…`,
            }));
          }
          return;
        }

        if (!this.activePeer || !this.pendingBundle || !this.pendingSendPlan) {
          return;
        }
        const useCount = Math.max(1, Math.min(8, msg.maxPeerConnections ?? transferStore.get().peerConnections));
        if (msg.oneSided) {
          const cap = msg.oneSided;
          const sigOk =
            Boolean(this.activePeer.pubKey) &&
            Boolean(cap.sig) &&
            cap.transferId === msg.transferId &&
            (await verifyText(
              this.activePeer.pubKey,
              buildOneSidedCapSignMessage(cap),
              cap.sig,
            ));
          if (!sigOk) {
            this.recordHistory("failed");
            this.cleanupSession("failed", "Signed One-Sided Turbo capability verification failed.", true);
            return;
          }
          if (!isLanEndpointCompatible(cap.baseUrl)) {
            this.signal.sendSignal(this.activePeer.deviceId, {
              kind: "oneSidedFallback",
              transferId: msg.transferId,
            } satisfies PeerSignalPayload);
            transferStore.update((s) => ({
              ...s,
              mode: "web",
              peerConnections: useCount,
              liveAnnouncement: `${this.activePeer?.name ?? "Peer"} accepted. Using WebRTC LAN…`,
            }));
            await this.startSenderSession(this.activePeer, msg.transferId, useCount);
            return;
          }
          const curSt = transferStore.get().status;
          const acceptedStatus =
            curSt === "accepted" || curSt === "transferring"
              ? curSt
              : transitionTransfer({ status: curSt }, { type: "ACCEPT" }).status;
          this.oneSidedSessionMode = "browser-upload";
          transferStore.update((s) => ({
            ...s,
            status: acceptedStatus,
            mode: "one-sided-turbo",
            peerConnections: 4,
            liveAnnouncement: `Connecting to ${this.activePeer?.name ?? "Peer"} via One-Sided Turbo…`,
          }));
          void this.startOneSidedUpload(
            this.activePeer,
            this.pendingBundle,
            msg.transferId,
            cap,
            useCount,
          );
          return;
        }

        const curWebSt = transferStore.get().status;
        const acceptedWebStatus =
          curWebSt === "accepted" || curWebSt === "transferring"
            ? curWebSt
            : transitionTransfer({ status: curWebSt }, { type: "ACCEPT" }).status;
        transferStore.update((s) => ({
          ...s,
          status: acceptedWebStatus,
          mode: "web",
          peerConnections: useCount,
          liveAnnouncement: `${this.activePeer?.name ?? "Peer"} accepted. Establishing LAN connections…`,
        }));
        await this.startSenderSession(this.activePeer, msg.transferId, useCount);
        break;
      }

      case "oneSidedFallback": {
        if (this.activeTransferId !== msg.transferId) return;
        const offer = this.pendingIncomingOfferForFallback;
        if (this.oneSidedSessionMode === "desktop-receive" && offer) {
          this.oneSidedSessionMode = "none";
          this.pendingIncomingOfferForFallback = null;
          void import("./turbo-bridge.js")
            .then((m) => m.cancelActiveViaTurbo(msg.transferId, false))
            .catch(() => {});
          const storageMode = offer.manifest.isFolder ? "opfs-zip64" : "opfs-file";
          transferStore.update((s) => ({
            ...s,
            mode: "web",
            usesLocalTurboDisk: false,
            status: "accepted",
            savedViaFsa: false,
            savedViaDirectory: false,
            liveAnnouncement: "Direct LAN endpoint unreachable from peer; switching to WebRTC LAN.",
          }));
          this.setupReceiverSession(offer, storageMode, null, null, offer.existingResume);
        }
        break;
      }

      case "transferDecline": {
        if (this.activeTransferId !== msg.transferId) return;
        if (this.broadcastPeers.size > 0) {
          const bp = this.broadcastPeers.get(fromId);
          if (bp) {
            bp.dropped = true;
            this.worker?.postMessage({ type: "broadcast-peer-drop", peerId: fromId });
            this.markBroadcastRecipientStatus(fromId, "declined");
            if (Array.from(this.broadcastPeers.values()).every((p) => p.dropped)) {
              this.recordHistory("canceled");
              this.cleanupSession("canceled", "All recipients declined the broadcast.", true);
            }
          }
          return;
        }
        if (this.oneSidedSessionMode === "desktop-serve") {
          void import("./turbo-bridge.js")
            .then((m) => m.cancelActiveViaTurbo(msg.transferId, false))
            .catch(() => {});
        }
        this.recordHistory("canceled");
        this.cleanupSession("canceled", "Recipient declined the transfer.", true);
        break;
      }

      case "transferCancel": {
        if (this.activeTransferId !== msg.transferId) return;
        if (this.broadcastPeers.size > 0 && fromId !== this.identity.deviceId) {
          const bp = this.broadcastPeers.get(fromId);
          if (bp) {
            bp.dropped = true;
            for (const pc of bp.pcs) pc.close();
            this.worker?.postMessage({ type: "broadcast-peer-drop", peerId: fromId });
            this.markBroadcastRecipientStatus(fromId, "failed");
            if (Array.from(this.broadcastPeers.values()).every((p) => p.dropped || p.finished)) {
              this.finalizeBroadcastOverallIfReady();
            }
          }
          return;
        }
        if (
          this.oneSidedSessionMode === "desktop-receive" ||
          this.oneSidedSessionMode === "desktop-serve"
        ) {
          void import("./turbo-bridge.js")
            .then((m) => m.cancelActiveViaTurbo(msg.transferId, false))
            .catch(() => {});
        }
        this.oneSidedAbort?.abort();
        this.worker?.postMessage({ type: "cancel" });
        this.recordHistory("canceled");
        this.cleanupSession("canceled", "Transfer canceled by peer.", true);
        break;
      }

      case "pairRequest": {
        const peer = findKnownPeer(fromId);
        const trusted = await getTrustedDevice(fromId);
        if (!peer || !peer.pubKey || trusted?.blocked || !this.offerRateLimiter.allow(fromId)) {
          this.signal.sendSignal(fromId, { kind: "pairReject", pairingId: msg.pairingId });
          return;
        }
        const sasDigest = await deriveSasDigestHex(this.identity.pubKey, peer.pubKey);
        if (sasDigest !== msg.sasDigest) {
          this.signal.sendSignal(fromId, { kind: "pairReject", pairingId: msg.pairingId });
          return;
        }
        const sasWords = await deriveSasWords(this.identity.pubKey, peer.pubKey);
        pairingPromptStore.set({
          pairingId: msg.pairingId,
          direction: "incoming",
          peer,
          initiatorName: msg.initiatorName || peer.name,
          sasDigest,
          sasWords,
          remoteConfirmed: false,
          localConfirmed: false,
        });
        break;
      }

      case "pairConfirm": {
        const cur = pairingPromptStore.get();
        if (!cur || cur.pairingId !== msg.pairingId || cur.peer.deviceId !== fromId) return;
        if (cur.sasDigest !== msg.sasDigest) return;
        if (cur.localConfirmed) {
          pairingPromptStore.set(null);
        } else {
          pairingPromptStore.update((p) => (p ? { ...p, remoteConfirmed: true } : null));
        }
        break;
      }

      case "pairReject": {
        const cur = pairingPromptStore.get();
        if (cur && cur.pairingId === msg.pairingId && cur.peer.deviceId === fromId) {
          pairingPromptStore.set(null);
        }
        break;
      }

      case "probeOffer": {
        const trusted = await getTrustedDevice(fromId);
        if (trusted?.blocked || isTransferActive(transferStore.get().status) || this.labProbe) {
          this.signal.sendSignal(fromId, { kind: "probeDecline", probeId: msg.probeId });
          return;
        }
        const peer = findKnownPeer(fromId);
        if (!peer || !peer.pubKey) {
          this.signal.sendSignal(fromId, { kind: "probeDecline", probeId: msg.probeId });
          return;
        }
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
        const peerObj = findKnownPeer(fromId) ?? this.activePeer ?? undefined;
        const { cleanSdp, sig } = splitSdpSignature(msg.sdp);
        const pinState = peerObj ? await verifyPinnedPubKey(peerObj.deviceId, peerObj.pubKey) : "unpaired";
        const valid =
          pinState !== "blocked" &&
          pinState !== "mismatch" &&
          Boolean(peerObj?.pubKey) &&
          Boolean(sig) &&
          (await verifyText(peerObj!.pubKey, extractSdpFingerprints(cleanSdp), sig!));
        if (!valid) {
          if (this.labProbe?.probeId === msg.transferId) {
            this.labProbe.reject(new Error("Signed WebRTC DTLS fingerprint verification failed."));
            this.cleanupSession("idle", null, true);
          } else {
            this.failTransfer("Signed WebRTC DTLS fingerprint verification failed.");
          }
          return;
        }
        await pc.setRemoteDescription({ type: "offer", sdp: cleanSdp });
        this.remoteDescSet[msg.pcIndex] = true;
        await this.flushPendingIce(msg.pcIndex);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await gatherHostIce(pc);
        const answerSdp = pc.localDescription?.sdp ?? answer.sdp;
        this.localSdpSent[msg.pcIndex] = true;
        if (answerSdp) {
          if (msg.pcIndex === 0 && this.activeTransferId === msg.transferId) {
            const dtlsSas = await deriveSasWords(
              extractSdpFingerprints(answerSdp),
              extractSdpFingerprints(cleanSdp),
            );
            transferStore.update((s) => ({ ...s, sasWords: dtlsSas }));
          }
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

        const bp = this.broadcastPeers.get(fromId);
        const pc = bp ? bp.pcs[msg.pcIndex] : this.pcs[msg.pcIndex];
        if (!pc) return;

        const peerObj = bp?.peer ?? findKnownPeer(fromId) ?? this.activePeer ?? undefined;
        const { cleanSdp, sig } = splitSdpSignature(msg.sdp);
        const pinState = peerObj ? await verifyPinnedPubKey(peerObj.deviceId, peerObj.pubKey) : "unpaired";
        const valid =
          pinState !== "blocked" &&
          pinState !== "mismatch" &&
          Boolean(peerObj?.pubKey) &&
          Boolean(sig) &&
          (await verifyText(peerObj!.pubKey, extractSdpFingerprints(cleanSdp), sig!));
        if (!valid) {
          if (bp) {
            bp.dropped = true;
            this.markBroadcastRecipientStatus(fromId, "failed");
            this.worker?.postMessage({ type: "broadcast-peer-drop", peerId: fromId });
          } else if (this.labProbe?.probeId === msg.transferId) {
            this.labProbe.reject(new Error("Peer DTLS fingerprint signature invalid."));
            this.cleanupSession("idle", null, true);
          } else {
            this.failTransfer("Peer DTLS fingerprint signature invalid.");
          }
          return;
        }

        if (msg.pcIndex === 0 && !bp && this.activeTransferId === msg.transferId) {
          const localSdp = pc.localDescription?.sdp ?? "";
          if (localSdp) {
            const dtlsSas = await deriveSasWords(
              extractSdpFingerprints(localSdp),
              extractSdpFingerprints(cleanSdp),
            );
            transferStore.update((s) => ({ ...s, sasWords: dtlsSas }));
          }
        }

        await pc.setRemoteDescription({ type: "answer", sdp: cleanSdp });
        if (bp) {
          bp.remoteDescSet[msg.pcIndex] = true;
          const queue = bp.pendingIce[msg.pcIndex] ?? [];
          bp.pendingIce[msg.pcIndex] = [];
          for (const c of queue) await pc.addIceCandidate(c);
        } else {
          this.remoteDescSet[msg.pcIndex] = true;
          await this.flushPendingIce(msg.pcIndex);
        }
        break;
      }

      case "rtcIce": {
        if (this.activeTransferId !== msg.transferId && this.labProbe?.probeId !== msg.transferId) return;
        const bp = this.broadcastPeers.get(fromId);
        if (!msg.candidate) return;
        const cand = msg.candidate as RTCIceCandidateInit;
        if (bp) {
          const pc = bp.pcs[msg.pcIndex];
          if (!pc) return;
          if (!bp.remoteDescSet[msg.pcIndex]) {
            (bp.pendingIce[msg.pcIndex] ??= []).push(cand);
          } else {
            await pc.addIceCandidate(cand);
          }
          return;
        }
        const pc = this.pcs[msg.pcIndex];
        if (!pc) return;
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
    storageMode: "opfs-file" | "opfs-zip64" | "opfs-text" | "fsa-file" | "fsa-dir",
    fileHandle: FileSystemFileHandle | null,
    dirHandle: FileSystemDirectoryHandle | null,
    existingResume: ResumeTransferRecord | null,
  ): void {
    this.transferAcceptedAtMs = this.transferAcceptedAtMs ?? Date.now();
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
    this.terminateWorkers();
    this.worker = worker;
    if (storageMode === "opfs-file") {
      const opfsWorker = new Worker(new URL("./opfs-sync-worker.ts", import.meta.url), {
        type: "module",
      });
      opfsWorker.onerror = (ev) => {
        this.failTransfer(ev.message || "OPFS offload worker failed");
      };
      this.opfsOffloadWorker = opfsWorker;
      const channel = new MessageChannel();
      opfsWorker.postMessage({ type: "attach-port", port: channel.port1 }, [channel.port1]);
      worker.postMessage({ type: "attach-opfs-port", port: channel.port2 }, [channel.port2]);
    }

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
      if (existingResume && storageMode !== "opfs-zip64" && storageMode !== "opfs-text" && offer.manifest.totalBlocks > 0) {
        const bm = BlockBitmap.fromBase64(existingResume.bitmapBase64, offer.manifest.totalBlocks);
        for (let i = 0; i < offer.manifest.totalBlocks; i++) {
          if (bm.has(i)) skipIndices.push(i);
        }
        existingBmB64 = existingResume.bitmapBase64;
      } else {
        existingBmB64 = new BlockBitmap(offer.manifest.totalBlocks).toBase64();
      }

      if (resumeKey && offer.manifest.fingerprint && storageMode !== "opfs-zip64" && storageMode !== "opfs-text") {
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
        this.transferStartedAtMs = this.transferStartedAtMs ?? Date.now();
        if (cur.status === "accepted" || cur.status === "probing") {
          const next = transitionTransfer({ status: cur.status }, { type: "START" });
          transferStore.update((s) => ({
            ...s,
            status: next.status,
            startedAtMs: s.startedAtMs ?? this.transferStartedAtMs,
          }));
        } else if (cur.startedAtMs === null) {
          transferStore.update((s) => ({
            ...s,
            startedAtMs: s.startedAtMs ?? this.transferStartedAtMs,
          }));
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
        if (resumeKey && b64 && storageMode !== "opfs-text") {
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
      } else if (m.type === "recv-verified-text") {
        const rootHex = String(m.rootHashHex ?? "");
        const tot = Number(m.totalBytes);
        const text = String(m.text ?? "");
        const safeUrl = extractSafeHttpUrl(text);
        transferStore.update((s) => ({
          ...s,
          textPayload: text,
          textSafeUrl: safeUrl,
        }));
        this.finishTransfer(tot, rootHex);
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
                this.transferStartedAtMs = this.transferStartedAtMs ?? Date.now();
                transferStore.update((s) => ({
                  ...s,
                  status: next.status,
                  startedAtMs: s.startedAtMs ?? this.transferStartedAtMs,
                }));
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
    this.terminateWorkers();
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

    const payloadBytes = () =>
      resolveOptimalPayloadBytes(this.pcs.map((pc) => pc.sctp?.maxMessageSize ?? 0));

    const maybeStartTransferring = () => {
      if (dataStarted || !ctrlOpen || !workerOpen || !receiverReady || !probeDone) return;
      dataStarted = true;
      const cur = transferStore.get();
      if (cur.status !== "transferring") {
        const next = transitionTransfer({ status: cur.status }, { type: "START" });
        this.transferStartedAtMs = this.transferStartedAtMs ?? Date.now();
        transferStore.update((s) => ({
          ...s,
          status: next.status,
          startedAtMs: s.startedAtMs ?? this.transferStartedAtMs,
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
        await gatherHostIce(pc);
        const offerSdp = pc.localDescription?.sdp ?? offer.sdp;
        this.localSdpSent[p] = true;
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
    this.terminateWorkers();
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
          await gatherHostIce(pc);
          const offerSdp = pc.localDescription?.sdp ?? offer.sdp;
          this.localSdpSent[p] = true;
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

    if (this.transferStartedAtMs === null) {
      this.transferStartedAtMs = Date.now();
    }

    transferStore.update((s) => ({
      ...s,
      startedAtMs: s.startedAtMs ?? this.transferStartedAtMs,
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

  private terminateWorkers(): void {
    this.worker?.terminate();
    this.worker = null;
    this.opfsOffloadWorker?.terminate();
    this.opfsOffloadWorker = null;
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
    this.terminateWorkers();
    this.pendingOffer = null;
    this.pendingBundle = null;
    this.pendingSendPlan = null;
    this.pendingSummary = null;
    this.activeResumeKey = null;
    this.labProbe = null;
    this.oneSidedAbort?.abort();
    this.oneSidedAbort = null;
    this.oneSidedSessionMode = "none";
    this.pendingIncomingOfferForFallback = null;

    const nowMs = Date.now();
    const startedAt = this.transferStartedAtMs ?? cur.startedAtMs ?? this.transferAcceptedAtMs;
    const durationMs =
      startedAt !== null
        ? Math.max(1, nowMs - startedAt)
        : cur.speedBytesPerSec && cur.speedBytesPerSec > 0 && totalBytes > 0
          ? Math.max(1, Math.round((totalBytes / cur.speedBytesPerSec) * 1000))
          : 1;
    this.transferStartedAtMs = null;
    this.transferAcceptedAtMs = null;

    transferStore.update((s) => ({
      ...s,
      status: doneState.status,
      bytesTransferred: totalBytes,
      durationMs,
      speedBytesPerSec:
        s.speedBytesPerSec ??
        (durationMs && totalBytes > 0 ? totalBytes / (durationMs / 1000) : null),
      etaSeconds: 0,
      verifiedIntegrity: true,
      rootHashHex,
      liveAnnouncement: `Verified & complete: ${s.file?.name ?? "transfer"}`,
    }));
    this.recordHistory("done", durationMs);
  }

  private failTransfer(reason: string): void {
    this.sendCtrl({ t: "error", message: reason });
    this.recordHistory("failed", undefined, reason);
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
    this.terminateWorkers();
    this.transferStartedAtMs = null;
    this.transferAcceptedAtMs = null;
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

  private recordHistory(
    finalStatus: "done" | "failed" | "canceled",
    overrideDurationMs?: number | null,
    overrideError?: string | null,
  ): void {
    const cur = transferStore.get();
    if (!cur.file || !cur.direction) return;
    const isBroadcast = cur.broadcastRecipients.length > 1;
    const itemKind = isBroadcast
      ? "broadcast"
      : cur.offerKind === "text"
        ? "text"
        : cur.manifest?.isFolder
          ? "folder"
          : "file";
    const verified = finalStatus === "done" ? cur.verifiedIntegrity : false;
    const durationMs =
      overrideDurationMs !== undefined
        ? overrideDurationMs
        : cur.durationMs !== null
          ? cur.durationMs
          : this.transferStartedAtMs !== null
            ? Math.max(1, Date.now() - this.transferStartedAtMs)
            : cur.startedAtMs !== null
              ? Math.max(1, Date.now() - cur.startedAtMs)
              : this.transferAcceptedAtMs !== null
                ? Math.max(1, Date.now() - this.transferAcceptedAtMs)
                : finalStatus === "done"
                  ? 1
                  : null;
    const transportLabel =
      cur.mode === "turbo"
        ? `Turbo (${cur.turboTransport === "quic" ? "QUIC" : "Multi-TCP+TLS"})`
        : cur.mode === "one-sided-turbo"
          ? `One-Sided Turbo (${cur.turboStreams || 4} streams)`
          : cur.offerKind === "text"
            ? "WebRTC E2E text"
            : `WebRTC (${cur.peerConnections} ${cur.peerConnections === 1 ? "connection" : "connections"})`;
    const avgBytesPerSec =
      cur.speedBytesPerSec ??
      (finalStatus === "done" && durationMs && cur.file.size > 0
        ? cur.file.size / (durationMs / 1000)
        : null);
    const errorMsg = overrideError ?? cur.error;

    appendHistory({
      id: `${Date.now()}-${cur.transferId ?? 0}`,
      timestamp: Date.now(),
      direction: cur.direction,
      ...(cur.peer?.deviceId ? { peerDeviceId: cur.peer.deviceId } : {}),
      peerName: isBroadcast
        ? `${cur.broadcastRecipients.length} devices`
        : (cur.peer?.name ?? "Nearby Device"),
      itemKind,
      fileName: cur.file.name,
      fileCount: cur.manifest?.entryCount ?? 1,
      fileSize: cur.file.size,
      status: finalStatus,
      avgBytesPerSec,
      verifiedIntegrity: verified,
      checksumStatus: verified ? "verified" : finalStatus === "failed" ? "failed" : "unverified",
      durationMs,
      mode: cur.mode,
      transportLabel,
      ...(cur.pathBadge ? { pathBadge: cur.pathBadge } : {}),
      ...(cur.rootHashHex ? { rootHashHex: cur.rootHashHex } : {}),
      ...(errorMsg ? { error: errorMsg } : {}),
    });
  }

  private markBroadcastRecipientStatus(
    peerId: string,
    status: "offered" | "accepted" | "transferring" | "paused" | "verifying" | "done" | "declined" | "failed",
    verifiedIntegrity = false,
    errorReason?: string,
  ): void {
    transferStore.update((s) => {
      const nextRecs = s.broadcastRecipients.map((r) =>
        r.peerId === peerId
          ? {
              ...r,
              status,
              verifiedIntegrity: r.verifiedIntegrity || verifiedIntegrity,
              ...(status === "done" || status === "declined" || status === "failed" || status === "paused"
                ? { speedBytesPerSec: 0, paced: false }
                : {}),
              ...(errorReason ? { errorReason } : {}),
            }
          : r,
      );
      return {
        ...s,
        speedBytesPerSec: aggregateBroadcastSpeed(nextRecs),
        broadcastRecipients: nextRecs,
      };
    });
  }

  private dropBroadcastPeer(peerId: string, reason = "Disconnected"): void {
    const bp = this.broadcastPeers.get(peerId);
    if (!bp || bp.dropped || bp.finished) return;
    bp.dropped = true;
    if (bp.graceTimer) {
      clearTimeout(bp.graceTimer);
      bp.graceTimer = null;
    }
    bp.oneSidedAbort?.abort();
    bp.oneSidedAbort = null;
    for (const pc of bp.pcs) pc.close();
    this.worker?.postMessage({ type: "broadcast-peer-drop", peerId });
    this.markBroadcastRecipientStatus(peerId, "failed", false, reason);
    this.finalizeBroadcastOverallIfReady();
  }

  private async startBroadcastOneSidedUpload(
    bp: BroadcastPeerSession,
    bundle: CollectedBundle,
    transferId: number,
    capability: OneSidedCapabilityWire,
  ): Promise<void> {
    const ctrl = new AbortController();
    bp.oneSidedAbort = ctrl;
    try {
      const mod = await import("./one-sided-turbo.js");
      const result = await mod.uploadViaOneSidedTurbo({
        bundle,
        capability,
        signal: ctrl.signal,
        onProgress: (p) => {
          if (this.activeTransferId !== transferId || bp.dropped) return;
          transferStore.update((s) => {
            const nextRecs = s.broadcastRecipients.map((r) =>
              r.peerId === bp.peer.deviceId
                ? {
                    ...r,
                    status: "transferring" as const,
                    bytesTransferred: p.bytesTransferred,
                    verifiedBlocks: p.verifiedBlocks,
                    speedBytesPerSec: p.speedBytesPerSec,
                    paced: false,
                  }
                : r,
            );
            return {
              ...s,
              status: s.status === "accepted" || s.status === "offered" ? "transferring" : s.status,
              startedAtMs: s.startedAtMs ?? (this.transferStartedAtMs ??= Date.now()),
              bytesTransferred: Math.max(s.bytesTransferred, p.bytesTransferred),
              verifiedBlocks: Math.max(s.verifiedBlocks, p.verifiedBlocks),
              speedBytesPerSec: aggregateBroadcastSpeed(nextRecs),
              broadcastRecipients: nextRecs,
            };
          });
        },
      });
      if (this.activeTransferId !== transferId || bp.dropped) return;

      if (result.status === "unreachable") {
        bp.oneSidedAbort = null;
        this.signal.sendSignal(bp.peer.deviceId, {
          kind: "oneSidedFallback",
          transferId,
        } satisfies PeerSignalPayload);
        await this.setupBroadcastPeerSender(bp, transferId);
        return;
      }
      if (result.status === "canceled") return;

      bp.finished = true;
      bp.oneSidedAbort = null;
      this.markBroadcastRecipientStatus(bp.peer.deviceId, "done", true);
      transferStore.update((s) => ({
        ...s,
        rootHashHex: result.rootHashHex || s.rootHashHex,
        broadcastRecipients: s.broadcastRecipients.map((r) =>
          r.peerId === bp.peer.deviceId
            ? { ...r, status: "done", bytesTransferred: s.totalBytes, speedBytesPerSec: 0, verifiedIntegrity: true }
            : r,
        ),
      }));
      this.finalizeBroadcastOverallIfReady();
    } catch (err) {
      if (this.activeTransferId !== transferId || ctrl.signal.aborted || bp.dropped) return;
      this.dropBroadcastPeer(bp.peer.deviceId, err instanceof Error ? err.message : "Failed");
    }
  }

  private finalizeBroadcastOverallIfReady(): void {
    const cur = transferStore.get();
    if (cur.status === "done") return;
    const recs = cur.broadcastRecipients;
    if (recs.length === 0) return;
    const activeRemaining = recs.some(
      (r) => r.status !== "done" && r.status !== "declined" && r.status !== "failed",
    );
    if (activeRemaining) return;

    const anySucceeded = recs.some((r) => r.status === "done");
    for (const bp of this.broadcastPeers.values()) {
      if (bp.graceTimer) clearTimeout(bp.graceTimer);
      bp.oneSidedAbort?.abort();
      for (const pc of bp.pcs) pc.close();
    }
    this.broadcastPeers.clear();
    this.broadcastHashes = [];

    if (anySucceeded) {
      this.finishTransfer(cur.totalBytes, cur.rootHashHex ?? "");
    } else {
      this.recordHistory("failed");
      this.cleanupSession("failed", "Broadcast failed for all recipients.", true);
    }
  }

  private async maybeStartBroadcastPeerHandshake(bp: BroadcastPeerSession): Promise<void> {
    if (bp.handshakeStarted || !bp.ctrlOpen || !bp.workerOpen || bp.dropped) return;
    bp.handshakeStarted = true;
    const allowStun = settingsStore.get().allowStun;
    const check = await verifyCandidatePairs(bp.pcs, allowStun);
    if (!check.ok || !check.badge) {
      bp.dropped = true;
      for (const pc of bp.pcs) pc.close();
      this.worker?.postMessage({ type: "broadcast-peer-drop", peerId: bp.peer.deviceId });
      this.markBroadcastRecipientStatus(bp.peer.deviceId, "failed");
      this.finalizeBroadcastOverallIfReady();
      return;
    }
    transferStore.update((s) => ({ ...s, pathBadge: s.pathBadge ?? check.badge }));

    if (!bp.manifestSent && this.pendingBundle && this.pendingSendPlan && this.pendingSummary && this.activeTransferId !== null) {
      bp.manifestSent = true;
      const entries = this.pendingSendPlan.manifestEntries;
      const totalChunks = Math.max(1, Math.ceil(entries.length / MANIFEST_CHUNK_SIZE));
      for (let ci = 0; ci < totalChunks; ci++) {
        bp.ctrlChannel?.send(
          JSON.stringify({
            t: "manifest",
            transferId: this.activeTransferId,
            isFolder: this.pendingBundle.isFolder,
            rootName: this.pendingBundle.rootName,
            totalBytes: this.pendingBundle.totalBytes,
            blockSize: DEFAULT_BLOCK_SIZE,
            totalBlocks: this.pendingSummary.totalBlocks,
            entriesChunkIndex: ci,
            entriesChunkTotal: totalChunks,
            entries: entries.slice(ci * MANIFEST_CHUNK_SIZE, (ci + 1) * MANIFEST_CHUNK_SIZE),
            ...(ci === 0 ? { packTotalBytes: this.pendingSendPlan.packTotalBytes } : {}),
          }),
        );
      }
    }

    for (let idx = 0; idx < this.broadcastHashes.length; idx++) {
      const hex = this.broadcastHashes[idx];
      if (hex && !bp.sentBlockHashes.has(idx)) {
        bp.sentBlockHashes.add(idx);
        bp.ctrlChannel?.send(JSON.stringify({ t: "blockHash", blockIndex: idx, hashHex: hex }));
      }
    }
  }

  private async setupBroadcastPeerSender(bp: BroadcastPeerSession, transferId: number): Promise<void> {
    const allowStun = settingsStore.get().allowStun;
    const rtcCfg: RTCConfiguration = allowStun
      ? { iceServers: [{ urls: "stun:stun.l.google.com:19302" }], iceCandidatePoolSize: 0 }
      : { iceServers: [], iceCandidatePoolSize: 0 };

    const dataChannels: RTCDataChannel[] = [];
    bp.closedDataChannels = 0;
    const armGraceDrop = () => {
      if (bp.dropped || bp.finished || bp.graceTimer) return;
      bp.graceTimer = setTimeout(() => {
        bp.graceTimer = null;
        this.dropBroadcastPeer(bp.peer.deviceId, "Disconnected");
      }, 7000);
    };
    const clearGraceDrop = () => {
      if (bp.graceTimer) {
        clearTimeout(bp.graceTimer);
        bp.graceTimer = null;
      }
    };

    for (let p = 0; p < bp.count; p++) {
      const pc = new RTCPeerConnection(rtcCfg);
      bp.pcs.push(pc);
      pc.onicecandidate = (ev) => {
        if (!ev.candidate || !bp.localSdpSent[p]) return;
        this.signal.sendSignal(bp.peer.deviceId, {
          kind: "rtcIce",
          transferId,
          pcIndex: p,
          candidate: ev.candidate.toJSON() as Record<string, unknown>,
        } satisfies PeerSignalPayload);
      };
      const handleStateWatchdog = () => {
        if (bp.dropped || bp.finished) return;
        const ice = pc.iceConnectionState;
        const conn = pc.connectionState;
        const allDead = bp.pcs.every(
          (c) =>
            c.iceConnectionState === "failed" ||
            c.iceConnectionState === "closed" ||
            c.connectionState === "failed" ||
            c.connectionState === "closed",
        );
        const allDisconnectedOrDead = bp.pcs.every(
          (c) =>
            c.iceConnectionState === "disconnected" ||
            c.iceConnectionState === "failed" ||
            c.iceConnectionState === "closed" ||
            c.connectionState === "disconnected" ||
            c.connectionState === "failed" ||
            c.connectionState === "closed",
        );
        if ((p === 0 && (ice === "failed" || ice === "closed" || conn === "failed" || conn === "closed")) || allDead) {
          this.dropBroadcastPeer(bp.peer.deviceId, "Disconnected");
        } else if (ice === "failed" || ice === "closed" || conn === "failed" || conn === "closed") {
          // Non-control secondary PC dropped: close just this PC and keep remaining channels alive
          pc.close();
        } else if ((p === 0 && (ice === "disconnected" || conn === "disconnected")) || allDisconnectedOrDead) {
          armGraceDrop();
        } else if (ice === "connected" || ice === "completed" || conn === "connected") {
          clearGraceDrop();
        }
      };
      pc.oniceconnectionstatechange = handleStateWatchdog;
      pc.onconnectionstatechange = handleStateWatchdog;

      if (p === 0) {
        const ctrl = pc.createDataChannel("ctrl", { ordered: true });
        bp.ctrlChannel = ctrl;
        ctrl.onopen = () => {
          bp.ctrlOpen = true;
          void this.maybeStartBroadcastPeerHandshake(bp);
        };
        ctrl.onclose = () => {
          if (!bp.finished && !bp.dropped && this.activeTransferId === transferId) {
            this.dropBroadcastPeer(bp.peer.deviceId, "Disconnected");
          }
        };
        ctrl.onerror = () => {
          if (!bp.finished && !bp.dropped && this.activeTransferId === transferId) {
            this.dropBroadcastPeer(bp.peer.deviceId, "Disconnected");
          }
        };
        ctrl.onmessage = (ctrlEv) => {
          const parsed = parseCtrlMessage(String(ctrlEv.data));
          if (!parsed || bp.dropped) return;
          if (parsed.t === "recv-ready") {
            if (!bp.recvReady) {
              bp.recvReady = true;
              const pBytes = resolveOptimalPayloadBytes(
                bp.pcs.map((c) => c.sctp?.maxMessageSize ?? 0),
              );
              this.worker?.postMessage({
                type: "broadcast-peer-ready",
                peerId: bp.peer.deviceId,
                payloadBytes: pBytes,
              });
            }
          } else if (parsed.t === "credit") {
            this.worker?.postMessage({
              type: "broadcast-credit-grant",
              peerId: bp.peer.deviceId,
              grant: parsed.grant,
            });
          } else if (parsed.t === "recv-ack") {
            bp.finished = true;
            this.markBroadcastRecipientStatus(bp.peer.deviceId, "done", true);
            transferStore.update((s) => ({
              ...s,
              rootHashHex: parsed.rootHashHex || s.rootHashHex,
              broadcastRecipients: s.broadcastRecipients.map((r) =>
                r.peerId === bp.peer.deviceId
                  ? { ...r, status: "done", bytesTransferred: s.totalBytes, verifiedIntegrity: true }
                  : r,
              ),
            }));
            this.finalizeBroadcastOverallIfReady();
          } else if (parsed.t === "error") {
            bp.dropped = true;
            this.worker?.postMessage({ type: "broadcast-peer-drop", peerId: bp.peer.deviceId });
            this.markBroadcastRecipientStatus(bp.peer.deviceId, "failed");
            this.finalizeBroadcastOverallIfReady();
          }
        };
      }
      const dc = pc.createDataChannel(`data-${p}`, { ordered: false });
      dc.onclose = () => {
        if (bp.finished || bp.dropped || this.activeTransferId !== transferId) return;
        bp.closedDataChannels = (bp.closedDataChannels ?? 0) + 1;
        if (bp.closedDataChannels >= bp.count) {
          this.dropBroadcastPeer(bp.peer.deviceId, "Disconnected");
        }
      };
      dc.onerror = () => {
        if (bp.finished || bp.dropped || this.activeTransferId !== transferId) return;
        bp.closedDataChannels = (bp.closedDataChannels ?? 0) + 1;
        if (bp.closedDataChannels >= bp.count) {
          this.dropBroadcastPeer(bp.peer.deviceId, "Disconnected");
        }
      };
      dataChannels.push(dc);
    }

    this.worker?.postMessage(
      {
        type: "attach-broadcast-peer-channels",
        peerId: bp.peer.deviceId,
        channels: dataChannels,
      },
      dataChannels as unknown as Transferable[],
    );

    await Promise.all(
      bp.pcs.map(async (pc, p) => {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await gatherHostIce(pc);
        const offerSdp = pc.localDescription?.sdp ?? offer.sdp;
        bp.localSdpSent[p] = true;
        if (offerSdp) {
          const fpSig = await signText(this.identity, extractSdpFingerprints(offerSdp));
          this.signal.sendSignal(bp.peer.deviceId, {
            kind: "rtcOffer",
            transferId,
            pcIndex: p,
            sdp: `${offerSdp}a=x-se-sig:${fpSig}\r\n`,
          } satisfies PeerSignalPayload);
        }
      }),
    );
  }

  private async startOneSidedUpload(
    peer: PeerInfo,
    bundle: CollectedBundle,
    transferId: number,
    capability: OneSidedCapabilityWire,
    fallbackPeerConnections: number,
  ): Promise<void> {
    const ctrl = new AbortController();
    this.oneSidedAbort = ctrl;
    this.transferStartedAtMs = Date.now();
    transferStore.update((s) => ({ ...s, startedAtMs: this.transferStartedAtMs }));
    void this.acquireWakeLock();
    try {
      const mod = await import("./one-sided-turbo.js");
      const result = await mod.uploadViaOneSidedTurbo({
        bundle,
        capability,
        signal: ctrl.signal,
        onProgress: (p) => {
          const prev = transferStore.get();
          const nextStatus =
            prev.status === "accepted"
              ? transitionTransfer({ status: "accepted" }, { type: "START" }).status
              : prev.status;
          const best1s = Math.max(prev.best1sBps ?? 0, p.speedBytesPerSec);
          const eff = computeLinkEfficiencyPct(p.speedBytesPerSec, null, best1s);
          const diag = diagnoseSpeed({
            measuredMbPerS: p.speedBytesPerSec / 1_000_000,
            best1sMbPerS: best1s / 1_000_000,
            efficiencyPct: eff,
            pageHidden: document.hidden,
          });
          transferStore.update((s) => ({
            ...s,
            status: nextStatus,
            mode: "one-sided-turbo",
            bytesTransferred: p.bytesTransferred,
            totalBytes: p.totalBytes,
            speedBytesPerSec: p.speedBytesPerSec,
            best1sBps: best1s,
            linkEfficiencyPct: eff,
            verifiedBlocks: p.verifiedBlocks,
            totalBlocks: p.totalBlocks,
            etaSeconds: p.etaSeconds,
            diagnosis: diag,
          }));
        },
      });
      if (this.activeTransferId !== transferId) return;

      if (result.status === "unreachable") {
        this.oneSidedSessionMode = "none";
        this.oneSidedAbort = null;
        void this.releaseWakeLock();
        transferStore.update((s) => ({
          ...s,
          mode: "web",
          peerConnections: fallbackPeerConnections,
          liveAnnouncement: "One-Sided Turbo unreachable; switching to WebRTC LAN.",
        }));
        this.signal.sendSignal(peer.deviceId, {
          kind: "oneSidedFallback",
          transferId,
        } satisfies PeerSignalPayload);
        return;
      }

      if (result.status === "canceled") {
        return;
      }

      this.oneSidedSessionMode = "none";
      this.oneSidedAbort = null;
      this.transferStartedAtMs = null;
      const durationMs = Math.max(1, Math.round(result.elapsedMs));
      void this.releaseWakeLock();
      transferStore.update((s) => ({
        ...s,
        status: "done",
        mode: "one-sided-turbo",
        bytesTransferred: bundle.totalBytes,
        durationMs,
        verifiedBlocks: s.totalBlocks,
        verifiedIntegrity: true,
        checksumStatus: "verified",
        rootHashHex: result.rootHashHex,
        speedBytesPerSec: result.avgBytesPerSec,
        etaSeconds: 0,
        diagnosis: null,
        liveAnnouncement: `Sent ${bundle.rootName} via One-Sided Turbo.`,
      }));
      this.recordHistory("done", durationMs);
      if (this.activeResumeKey) {
        void deleteResumeRecord(this.activeResumeKey).then(() => this.refreshResumableList());
      }
      this.pendingBundle = null;
      this.pendingSendPlan = null;
      this.pendingSummary = null;
      this.activeResumeKey = null;
    } catch (err) {
      if (this.activeTransferId !== transferId || ctrl.signal.aborted) return;
      const msg = err instanceof Error ? err.message : "One-Sided Turbo upload failed";
      this.recordHistory("failed");
      this.cleanupSession("failed", msg, true);
    }
  }

  private async startOneSidedDownload(
    offer: IncomingOfferContext,
    capability: OneSidedCapabilityWire,
    pickedHandle: FileSystemFileHandle | FileSystemDirectoryHandle | null,
  ): Promise<void> {
    const ctrl = new AbortController();
    this.oneSidedAbort = ctrl;
    this.transferStartedAtMs = Date.now();
    transferStore.update((s) => ({ ...s, startedAtMs: this.transferStartedAtMs }));
    void this.acquireWakeLock();
    try {
      const mod = await import("./one-sided-turbo.js");
      const result = await mod.downloadViaOneSidedTurbo({
        capability,
        rootName: offer.manifest.rootName,
        isFolder: offer.manifest.isFolder,
        totalBytes: offer.manifest.totalBytes,
        pickedHandle,
        signal: ctrl.signal,
        onReachable: () => {
          const cur = transferStore.get();
          if (cur.status === "accepted") {
            const running = transitionTransfer({ status: "accepted" }, { type: "START" });
            transferStore.update((s) => ({
              ...s,
              status: running.status,
              mode: "one-sided-turbo",
              badge: "Direct LAN HTTP/HTTPS",
            }));
          }
        },
        onProgress: (p) => {
          const prev = transferStore.get();
          const best1s = Math.max(prev.best1sBps ?? 0, p.speedBytesPerSec);
          const eff = computeLinkEfficiencyPct(p.speedBytesPerSec, null, best1s);
          const diag = diagnoseSpeed({
            measuredMbPerS: p.speedBytesPerSec / 1_000_000,
            best1sMbPerS: best1s / 1_000_000,
            efficiencyPct: eff,
            pageHidden: document.hidden,
          });
          transferStore.update((s) => ({
            ...s,
            mode: "one-sided-turbo",
            bytesTransferred: p.bytesTransferred,
            totalBytes: p.totalBytes,
            speedBytesPerSec: p.speedBytesPerSec,
            best1sBps: best1s,
            linkEfficiencyPct: eff,
            verifiedBlocks: p.verifiedBlocks,
            totalBlocks: p.totalBlocks,
            etaSeconds: p.etaSeconds,
            diagnosis: diag,
          }));
        },
      });
      if (this.activeTransferId !== offer.transferId) return;

      if (result.status === "unreachable") {
        this.signal.sendSignal(offer.fromPeer.deviceId, {
          kind: "transferCancel",
          transferId: offer.transferId,
        } satisfies PeerSignalPayload);
        this.recordHistory("failed");
        this.cleanupSession(
          "failed",
          "One-Sided Turbo endpoint unreachable. Ensure both devices share the same Wi-Fi and allow the LAN firewall port, or drag-and-drop files in Web mode.",
          true,
          diagnoseSpeed({ connectionTimedOut: true }),
        );
        return;
      }

      if (result.status === "canceled") {
        return;
      }

      if (result.downloadUrl && result.downloadName) {
        const a = document.createElement("a");
        a.href = result.downloadUrl;
        a.download = result.downloadName;
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        a.remove();
      }

      this.oneSidedSessionMode = "none";
      this.oneSidedAbort = null;
      this.transferStartedAtMs = null;
      const durationMs = Math.max(1, Math.round(result.elapsedMs));
      void this.releaseWakeLock();
      transferStore.update((s) => ({
        ...s,
        status: "done",
        mode: "one-sided-turbo",
        bytesTransferred: offer.manifest.totalBytes,
        durationMs,
        verifiedBlocks: s.totalBlocks,
        verifiedIntegrity: true,
        checksumStatus: "verified",
        rootHashHex: result.rootHashHex,
        speedBytesPerSec: result.avgBytesPerSec,
        etaSeconds: 0,
        downloadUrl: result.downloadUrl,
        downloadName: result.downloadName,
        savedViaFsa: result.savedViaFsa,
        savedViaDirectory: result.savedViaDirectory,
        diagnosis: null,
        liveAnnouncement: `Received ${offer.manifest.rootName} via One-Sided Turbo.`,
      }));
      this.recordHistory("done", durationMs);
      if (this.activeResumeKey) {
        void deleteResumeRecord(this.activeResumeKey).then(() => this.refreshResumableList());
      }
      this.pendingOffer = null;
      this.pendingSummary = null;
      this.activeResumeKey = null;
    } catch (err) {
      if (this.activeTransferId !== offer.transferId || ctrl.signal.aborted) return;
      const msg = err instanceof Error ? err.message : "One-Sided Turbo download failed";
      this.recordHistory("failed");
      this.cleanupSession("failed", msg, true);
    }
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
    for (const bp of this.broadcastPeers.values()) {
      if (bp.graceTimer) clearTimeout(bp.graceTimer);
      bp.oneSidedAbort?.abort();
      for (const pc of bp.pcs) pc.close();
    }
    this.broadcastPeers.clear();
    this.broadcastProducerStarted = false;
    this.broadcastHashes = [];
    for (const pc of this.pcs) pc.close();
    this.pcs = [];
    this.remoteDescSet = [];
    this.localSdpSent = [];
    this.pendingIce = [];
    this.ctrlChannel = null;
    this.terminateWorkers();
    this.pendingOffer = null;
    this.pendingBundle = null;
    this.pendingSendPlan = null;
    this.pendingSummary = null;
    this.activeResumeKey = null;
    this.labProbe = null;
    this.oneSidedAbort?.abort();
    this.oneSidedAbort = null;
    this.oneSidedSessionMode = "none";
    this.pendingIncomingOfferForFallback = null;
    this.transferStartedAtMs = null;
    this.transferAcceptedAtMs = null;

    if (finalStatus === "canceled") {
      this.lastOfferAttempt = null;
    }

    const canRetryWithStun =
      finalStatus === "failed" &&
      !settingsStore.get().allowStun &&
      (diag?.code === "isolation" || diag?.code === "non_host") &&
      this.lastOfferAttempt !== null;

    transferStore.update((s) => ({
      ...s,
      status: finalStatus,
      error: errorMsg,
      diagnosis: diag,
      canRetryWithStun,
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
  let lastHadPair = false;
  while (performance.now() <= deadline) {
    const selectedInfos: SelectedCandidatePairInfo[] = [];

    for (const pc of pcs) {
      const stats = await pc.getStats();
      let selectedPairId: string | undefined;
      const candidates = new Map<string, { candidateType?: string; ip?: string; address?: string }>();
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
          const c = rep as unknown as {
            id: string;
            candidateType?: string;
            ip?: string;
            address?: string;
          };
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
        selectedInfos.push({});
        continue;
      }

      const lc = candidates.get(pair.localCandidateId);
      const rc = candidates.get(pair.remoteCandidateId);
      selectedInfos.push({
        localType: lc?.candidateType ?? "unknown",
        remoteType: rc?.candidateType ?? "unknown",
        localIp: lc?.ip ?? lc?.address,
        remoteIp: rc?.ip ?? rc?.address,
      });
    }

    lastHadPair = selectedInfos.some((p) => Boolean(p.localType && p.remoteType));
    const verdict = classifyCandidatePairs(selectedInfos, allowStun);
    if (verdict.ok) {
      return { ok: true, badge: verdict.badge };
    }
    if (verdict.reason === "non-host") {
      return { ok: false, reason: "non-host", badge: null };
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return { ok: false, reason: lastHadPair ? "non-host" : "timeout", badge: null };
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

async function gatherHostIce(
  pc: RTCPeerConnection,
  timeoutMs = DEFAULT_ICE_GATHER_MS,
): Promise<void> {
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
