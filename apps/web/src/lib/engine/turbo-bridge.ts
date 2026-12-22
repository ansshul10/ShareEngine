import type {
  LanSessionFileEntry,
  OneSidedCapabilityWire,
  PeerInfo,
  TurboEvent,
  TurboPeerInfo,
  TurboPickMode,
  TurboSettingsPatch,
} from "$lib/proto/index.js";
import {
  appendHistory,
  INITIAL_TRANSFER_VIEW,
  transferStore,
  turboStore,
} from "$lib/state/stores.js";
import { signText, type DeviceIdentity } from "./identity.js";
import { buildOneSidedCapSignMessage } from "./one-sided-utils.js";
import { getTurboClient } from "./turbo-client.js";
import type { SignalingClient } from "./signaling.js";

let wired = false;
let boundSignaling: SignalingClient | null = null;
const turboOfferTargets = new Map<number, { name: string; rootName: string }>();
const turboTransferStartMs = new Map<number, number>();

function resolveTurboDurationMs(transferId: number, totalBytes: number, avgBps: number): number {
  const cur = transferStore.get();
  const started =
    turboTransferStartMs.get(transferId) ??
    (cur.transferId === transferId && cur.startedAtMs !== null ? cur.startedAtMs : undefined);
  turboTransferStartMs.delete(transferId);
  if (started !== undefined) {
    return Math.max(1, Date.now() - started);
  }
  if (avgBps > 0 && totalBytes > 0) {
    return Math.max(1, Math.round((totalBytes / avgBps) * 1000));
  }
  return 1;
}

export function syncSignalingTurboCaps(): void {
  if (!boundSignaling) return;
  const snap = turboStore.get();
  const hello = getTurboClient().getSnapshot().hello;
  if (snap.status === "connected" && snap.port && snap.certFp && hello?.port) {
    // Advertise native transport port (not loopback API port) + optional LAN HTTPS caps to peers
    boundSignaling.setTurboCaps({
      port: hello.port,
      certFp: snap.certFp,
      ...(hello.lanHttps ? { lanHttps: hello.lanHttps } : {}),
    });
  } else if (snap.status === "disconnected") {
    boundSignaling.setTurboCaps(null);
  }
}

export function bindTurboSignaling(signal: SignalingClient): void {
  boundSignaling = signal;
  syncSignalingTurboCaps();
}

function ensureWired(): void {
  if (wired) return;
  wired = true;
  const client = getTurboClient();

  client.onSnapshot((snap) => {
    turboStore.update((prev) => ({
      ...prev,
      status: snap.status,
      port: snap.port,
      deviceId: snap.hello?.deviceId ?? null,
      deviceName: snap.hello?.name ?? null,
      certFp: snap.hello?.certFp ?? null,
      transport: snap.hello?.transport ?? null,
      startAtLogin: snap.hello?.startAtLogin ?? false,
      downloadDir: snap.hello?.downloadDir ?? "",
      lanTlsConfigured: Boolean(snap.hello?.lanTlsConfigured),
      lanHttps: snap.hello?.lanHttps ?? null,
      peers: snap.peers,
      eventChannel: snap.eventChannel,
      error: snap.error,
      incomingOffer: snap.status === "connected" ? prev.incomingOffer : null,
    }));
  });

  client.onEvent((ev: TurboEvent) => {
    if (ev.t === "incomingOffer") {
      turboStore.update((s) => ({
        ...s,
        incomingOffer: {
          transferId: ev.transferId,
          senderDeviceId: ev.senderDeviceId,
          senderName: ev.senderName,
          rootName: ev.rootName,
          entryCount: ev.entryCount,
          totalBytes: ev.totalBytes,
          sasWords: ev.sasWords,
          verified: ev.verified,
          autoAccepted: ev.autoAccepted,
        },
      }));
      if (!ev.autoAccepted) {
        transferStore.set({
          ...INITIAL_TRANSFER_VIEW,
          transferId: ev.transferId,
          status: "offered",
          mode: "turbo",
          turboTransport: turboStore.get().transport ?? "tcpTls",
          direction: "receive",
          peer: {
            deviceId: ev.senderDeviceId,
            name: ev.senderName,
            kind: "desktop",
            browser: "Turbo Helper",
            caps: { web: false },
            pubKey: "",
          },
          file: { name: ev.rootName, size: ev.totalBytes, mime: "application/octet-stream" },
          totalBytes: ev.totalBytes,
          sasWords: ev.sasWords,
          peerTrusted: ev.verified,
          peerAutoAccepted: false,
          liveAnnouncement: `Incoming Turbo offer ${ev.rootName} from ${ev.senderName}`,
        });
      } else {
        const now = Date.now();
        turboTransferStartMs.set(ev.transferId, now);
        transferStore.update((s) =>
          s.transferId === ev.transferId ? { ...s, startedAtMs: s.startedAtMs ?? now } : s,
        );
      }
    } else if (ev.t === "transferProgress") {
      if (!turboTransferStartMs.has(ev.transferId) && ev.status !== "offered") {
        turboTransferStartMs.set(ev.transferId, Date.now());
      }
      const rem =
        ev.speedBytesPerSec > 0
          ? Math.max(0, ev.totalBytes - ev.bytesTransferred) / ev.speedBytesPerSec
          : null;
      const peerName = turboOfferTargets.get(ev.transferId)?.name ?? "Turbo peer";
      transferStore.update((s) => ({
        ...s,
        transferId: ev.transferId,
        status: ev.status === "offered" ? "offered" : "transferring",
        startedAtMs: s.startedAtMs ?? turboTransferStartMs.get(ev.transferId) ?? null,
        mode: "turbo",
        turboTransport: ev.transport,
        turboStreams: ev.streams,
        turboSavePath: ev.savePath ?? s.turboSavePath,
        direction: ev.direction === "receive" ? "receive" : "send",
        peer: s.peer ?? {
          deviceId: "turbo-peer",
          name: peerName,
          kind: "desktop",
          browser: "Turbo Helper",
          caps: { web: false },
          pubKey: "",
        },
        file: { name: ev.rootName, size: ev.totalBytes, mime: "application/octet-stream" },
        bytesTransferred: ev.bytesTransferred,
        totalBytes: ev.totalBytes,
        speedBytesPerSec: ev.speedBytesPerSec > 0 ? ev.speedBytesPerSec : s.speedBytesPerSec,
        etaSeconds: rem,
        verifiedBlocks: ev.verifiedBlocks,
        totalBlocks: ev.totalBlocks,
        verifiedIntegrity: ev.verifiedIntegrity,
        sasWords: ev.sasWords.length > 0 ? ev.sasWords : s.sasWords,
        error: null,
      }));
    } else if (ev.t === "transferCompleted") {
      if (turboStore.get().incomingOffer?.transferId === ev.transferId) {
        turboStore.update((s) => ({ ...s, incomingOffer: null }));
      }
      const durationMs = resolveTurboDurationMs(ev.transferId, ev.totalBytes, ev.avgBytesPerSec);
      const transportLabel = `Turbo (${ev.transport === "quic" ? "QUIC" : "Multi-TCP+TLS"})`;
      transferStore.update((s) => ({
        ...s,
        transferId: ev.transferId,
        status: "done",
        mode: "turbo",
        turboTransport: ev.transport,
        turboSavePath: ev.savePath ?? s.turboSavePath,
        direction: ev.direction === "receive" ? "receive" : "send",
        file: { name: ev.rootName, size: ev.totalBytes, mime: "application/octet-stream" },
        bytesTransferred: ev.totalBytes,
        totalBytes: ev.totalBytes,
        durationMs,
        speedBytesPerSec: ev.avgBytesPerSec,
        verifiedIntegrity: ev.verifiedIntegrity,
        rootHashHex: ev.rootHashHex,
        etaSeconds: 0,
        liveAnnouncement: `Turbo ${ev.direction === "receive" ? "saved" : "sent"} ${ev.rootName}`,
      }));

      const cur = transferStore.get();
      appendHistory({
        id: `turbo-${Date.now()}-${ev.transferId}`,
        timestamp: Date.now(),
        direction: ev.direction === "receive" ? "receive" : "send",
        ...(cur.peer?.deviceId ? { peerDeviceId: cur.peer.deviceId } : {}),
        peerName: cur.peer?.name ?? turboOfferTargets.get(ev.transferId)?.name ?? "Turbo Device",
        itemKind: "file",
        fileName: ev.rootName,
        fileCount: 1,
        fileSize: ev.totalBytes,
        status: "done",
        avgBytesPerSec: ev.avgBytesPerSec,
        verifiedIntegrity: ev.verifiedIntegrity,
        checksumStatus: ev.verifiedIntegrity ? "verified" : "unverified",
        durationMs,
        mode: "turbo",
        transportLabel,
        pathBadge: cur.pathBadge,
        rootHashHex: ev.rootHashHex || null,
      });
    } else if (ev.t === "lanTransferProgress") {
      const curStore = transferStore.get();
      if (curStore.transferId === ev.transferId && curStore.mode === "web") return;
      if (!turboTransferStartMs.has(ev.transferId)) {
        turboTransferStartMs.set(ev.transferId, Date.now());
      }
      const rem =
        ev.speedBytesPerSec > 0
          ? Math.max(0, ev.totalBytes - ev.bytesTransferred) / ev.speedBytesPerSec
          : null;
      transferStore.update((s) => ({
        ...s,
        transferId: ev.transferId,
        status: ev.bytesTransferred > 0 || s.status === "transferring" ? "transferring" : s.status,
        startedAtMs: s.startedAtMs ?? turboTransferStartMs.get(ev.transferId) ?? null,
        mode: "one-sided-turbo",
        turboStreams: ev.streams,
        turboSavePath: ev.savePath ?? s.turboSavePath,
        direction: ev.direction === "receive" ? "receive" : "send",
        bytesTransferred: ev.bytesTransferred,
        totalBytes: ev.totalBytes,
        speedBytesPerSec: ev.speedBytesPerSec > 0 ? ev.speedBytesPerSec : s.speedBytesPerSec,
        etaSeconds: rem,
        verifiedBlocks: ev.verifiedBlocks,
        totalBlocks: ev.totalBlocks,
        verifiedIntegrity: ev.verifiedIntegrity,
        error: null,
      }));
    } else if (ev.t === "lanTransferCompleted") {
      const curStore = transferStore.get();
      if (curStore.transferId === ev.transferId && curStore.mode === "web") return;
      const durationMs = resolveTurboDurationMs(ev.transferId, ev.totalBytes, ev.avgBytesPerSec);
      const streams = curStore.turboStreams || 4;
      transferStore.update((s) => ({
        ...s,
        transferId: ev.transferId,
        status: "done",
        mode: "one-sided-turbo",
        turboSavePath: ev.savePath ?? s.turboSavePath,
        direction: ev.direction === "receive" ? "receive" : "send",
        bytesTransferred: ev.totalBytes,
        totalBytes: ev.totalBytes,
        durationMs,
        speedBytesPerSec: ev.avgBytesPerSec,
        verifiedIntegrity: ev.verifiedIntegrity,
        rootHashHex: ev.rootHashHex,
        etaSeconds: 0,
        liveAnnouncement: `One-Sided Turbo ${ev.direction === "receive" ? "saved" : "sent"} ${ev.rootName}`,
      }));

      const cur = transferStore.get();
      appendHistory({
        id: `lan-${Date.now()}-${ev.transferId}`,
        timestamp: Date.now(),
        direction: ev.direction === "receive" ? "receive" : "send",
        ...(cur.peer?.deviceId ? { peerDeviceId: cur.peer.deviceId } : {}),
        peerName: cur.peer?.name ?? "LAN Browser",
        itemKind: cur.manifest?.isFolder ? "folder" : "file",
        fileName: ev.rootName,
        fileCount: cur.manifest?.entryCount ?? 1,
        fileSize: ev.totalBytes,
        status: "done",
        avgBytesPerSec: ev.avgBytesPerSec,
        verifiedIntegrity: ev.verifiedIntegrity,
        checksumStatus: ev.verifiedIntegrity ? "verified" : "unverified",
        durationMs,
        mode: "one-sided-turbo",
        transportLabel: `One-Sided Turbo (${streams} streams)`,
        pathBadge: cur.pathBadge,
        rootHashHex: ev.rootHashHex || null,
      });
    } else if (ev.t === "transferFailed") {
      if (turboStore.get().incomingOffer?.transferId === ev.transferId) {
        turboStore.update((s) => ({ ...s, incomingOffer: null }));
      }
      const curStore = transferStore.get();
      if (curStore.transferId === ev.transferId && curStore.mode === "web") return;
      turboTransferStartMs.delete(ev.transferId);
      transferStore.update((s) => ({
        ...s,
        status: "failed",
        mode: s.mode === "one-sided-turbo" ? "one-sided-turbo" : "turbo",
        error: ev.message,
        liveAnnouncement: `Turbo transfer stopped: ${ev.message}`,
      }));
    }
  });
}

export async function connectTurbo(explicitPorts?: number[]): Promise<void> {
  ensureWired();
  const snap = await getTurboClient().connect(explicitPorts);
  if (snap.status === "connected") {
    syncSignalingTurboCaps();
  }
}

export function disconnectTurbo(): void {
  getTurboClient().disconnect(true);
  boundSignaling?.setTurboCaps(null);
}

function resolveTurboTargetParams(peer: PeerInfo, mDnsPeers: TurboPeerInfo[]) {
  const certFp = peer.caps.turbo?.certFp;
  const matchedMdns =
    mDnsPeers.find((p) => p.deviceId === peer.deviceId) ??
    (certFp ? mDnsPeers.find((p) => p.certFp.toLowerCase() === certFp.toLowerCase()) : undefined);

  const localHostFallback =
    typeof window !== "undefined" &&
    (window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost")
      ? "127.0.0.1"
      : undefined;

  return {
    targetDeviceId: matchedMdns?.deviceId ?? peer.deviceId,
    targetName: peer.name,
    targetAddr: matchedMdns?.addresses[0] ?? localHostFallback,
    targetPort: matchedMdns?.port ?? peer.caps.turbo?.port,
    targetCertFp: matchedMdns?.certFp ?? peer.caps.turbo?.certFp,
  };
}

export async function sendNativeViaTurbo(
  peer: PeerInfo,
  pickMode: TurboPickMode,
  explicitPaths?: string[],
): Promise<void> {
  ensureWired();
  const client = getTurboClient();
  const target = resolveTurboTargetParams(peer, client.getSnapshot().peers);
  const res = await client.sendNative({
    targetDeviceId: target.targetDeviceId,
    targetName: target.targetName,
    ...(target.targetAddr ? { targetAddr: target.targetAddr } : {}),
    ...(target.targetPort !== undefined ? { targetPort: target.targetPort } : {}),
    ...(target.targetCertFp ? { targetCertFp: target.targetCertFp } : {}),
    pickMode: explicitPaths && explicitPaths.length > 0 ? "paths" : pickMode,
    ...(explicitPaths ? { paths: explicitPaths } : {}),
    allowCompression: false,
  });
  if (res.canceledPicker) return;

  turboOfferTargets.set(res.transferId, { name: peer.name, rootName: res.rootName });
  transferStore.set({
    ...INITIAL_TRANSFER_VIEW,
    transferId: res.transferId,
    status: "offered",
    mode: "turbo",
    turboTransport: turboStore.get().transport ?? "tcpTls",
    direction: "send",
    peer,
    file: { name: res.rootName, size: res.totalBytes, mime: "application/octet-stream" },
    totalBytes: res.totalBytes,
    liveAnnouncement: `Offering ${res.rootName} via Turbo to ${peer.name}`,
  });
}

export async function ingestFilesViaTurbo(peer: PeerInfo, files: File[]): Promise<void> {
  ensureWired();
  const first = files[0];
  if (!first) return;
  const client = getTurboClient();
  const target = resolveTurboTargetParams(peer, client.getSnapshot().peers);
  const res = await client.ingestDroppedFile(
    {
      deviceId: target.targetDeviceId,
      ...(target.targetAddr ? { addr: target.targetAddr } : {}),
      ...(target.targetPort !== undefined ? { port: target.targetPort } : {}),
      ...(target.targetCertFp ? { certFp: target.targetCertFp } : {}),
    },
    first,
  );
  turboOfferTargets.set(res.transferId, { name: peer.name, rootName: res.rootName });
  transferStore.set({
    ...INITIAL_TRANSFER_VIEW,
    transferId: res.transferId,
    status: "offered",
    mode: "turbo",
    turboTransport: turboStore.get().transport ?? "tcpTls",
    direction: "send",
    peer,
    file: { name: res.rootName, size: res.totalBytes, mime: "application/octet-stream" },
    totalBytes: res.totalBytes,
    liveAnnouncement: `Sending dropped file ${res.rootName} via Turbo`,
  });
}

export async function respondIncomingViaTurbo(transferId: number, accept: boolean): Promise<void> {
  await getTurboClient().respondIncoming(transferId, accept);
  turboStore.update((s) => ({ ...s, incomingOffer: null }));
  if (!accept) {
    turboTransferStartMs.delete(transferId);
    transferStore.set(INITIAL_TRANSFER_VIEW);
  } else {
    const now = Date.now();
    turboTransferStartMs.set(transferId, now);
    transferStore.update((s) =>
      s.transferId === transferId
        ? { ...s, status: "accepted", startedAtMs: s.startedAtMs ?? now }
        : s,
    );
  }
}

export async function cancelActiveViaTurbo(
  transferId: number,
  resetUiStore = true,
): Promise<void> {
  await getTurboClient().cancelTransfer(transferId);
  if (resetUiStore) {
    transferStore.set(INITIAL_TRANSFER_VIEW);
  }
}

export async function openFolderViaTurbo(transferId?: number, path?: string): Promise<string> {
  return await getTurboClient().openFolder(transferId, path);
}

export async function updateSettingsViaTurbo(patch: TurboSettingsPatch): Promise<void> {
  await getTurboClient().updateSettings(patch);
  syncSignalingTurboCaps();
}

export async function provisionOneSidedReceiveCapability(
  identity: DeviceIdentity,
  params: {
    transferId: number;
    peerDeviceId: string;
    peerName: string;
    rootName: string;
    isFolder: boolean;
    totalBytes: number;
    blockSize: number;
    totalBlocks: number;
    fingerprintKey?: string;
    files: LanSessionFileEntry[];
  },
): Promise<OneSidedCapabilityWire> {
  ensureWired();
  const client = getTurboClient();
  const res = await client.provisionLanSession({
    direction: "receive",
    peerDeviceId: params.peerDeviceId,
    peerName: params.peerName,
    transferId: params.transferId,
    rootName: params.rootName,
    isFolder: params.isFolder,
    totalBytes: params.totalBytes,
    blockSize: params.blockSize,
    totalBlocks: params.totalBlocks,
    ...(params.fingerprintKey ? { fingerprintKey: params.fingerprintKey } : {}),
    files: params.files,
  });
  turboTransferStartMs.set(res.transferId, Date.now());
  const sig = await signText(identity, buildOneSidedCapSignMessage(res));
  return {
    transferId: res.transferId,
    baseUrl: res.baseUrl,
    token: res.token,
    expiresAt: res.expiresAt,
    sig,
    files: res.files,
    haveBlocks: res.haveBlocks,
  };
}

export async function provisionOneSidedSendCapability(
  identity: DeviceIdentity,
  peer: PeerInfo,
  pickMode: TurboPickMode,
  explicitPaths?: string[],
): Promise<{
  canceledPicker: boolean;
  rootName: string;
  isFolder: boolean;
  totalBytes: number;
  blockSize: number;
  totalBlocks: number;
  capability: OneSidedCapabilityWire;
}> {
  ensureWired();
  const client = getTurboClient();
  const res = await client.provisionLanSession({
    direction: "send",
    peerDeviceId: peer.deviceId,
    peerName: peer.name,
    pickMode: explicitPaths && explicitPaths.length > 0 ? "paths" : pickMode,
    ...(explicitPaths && explicitPaths.length > 0 ? { paths: explicitPaths } : {}),
    files: [],
  });
  if (res.canceledPicker) {
    return {
      canceledPicker: true,
      rootName: "",
      isFolder: false,
      totalBytes: 0,
      blockSize: res.blockSize,
      totalBlocks: 0,
      capability: {
        transferId: res.transferId,
        baseUrl: res.baseUrl,
        token: "",
        expiresAt: res.expiresAt,
        sig: "",
        files: [],
        haveBlocks: [],
      },
    };
  }
  const sig = await signText(identity, buildOneSidedCapSignMessage(res));
  return {
    canceledPicker: false,
    rootName: res.rootName,
    isFolder: res.isFolder,
    totalBytes: res.totalBytes,
    blockSize: res.blockSize,
    totalBlocks: res.totalBlocks,
    capability: {
      transferId: res.transferId,
      baseUrl: res.baseUrl,
      token: res.token,
      expiresAt: res.expiresAt,
      sig,
      files: res.files,
      haveBlocks: res.haveBlocks,
    },
  };
}
