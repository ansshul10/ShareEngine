import type { PeerInfo, TurboPickMode, TurboSettingsPatch } from "$lib/proto/index.js";
import type { CollectedBundle } from "./file-collector.js";
import { getOrCreateIdentity, type DeviceIdentity } from "./identity.js";
import type { ProbeStepMeasurement } from "./probe.js";
import type { ResumeTransferRecord } from "./resume-store.js";
import { SignalingClient } from "./signaling.js";
import { WebRtcTransferManager } from "./webrtc-transfer.js";

let bootPromise: Promise<AppSession> | null = null;

export interface AppSession {
  identity: DeviceIdentity;
  signal: SignalingClient;
  transfer: WebRtcTransferManager;
  sendFile: (peer: PeerInfo, file: File) => Promise<void>;
  sendText: (peer: PeerInfo, text: string) => Promise<void>;
  sendBundle: (peer: PeerInfo, bundle: CollectedBundle, resumeRecord?: ResumeTransferRecord) => Promise<void>;
  sendBroadcastBundle: (peers: PeerInfo[], bundle: CollectedBundle) => Promise<void>;
  acceptTransfer: (
    pickerPromise: Promise<FileSystemFileHandle | FileSystemDirectoryHandle> | null,
  ) => Promise<void>;
  prepareResumeTransfer: (record: ResumeTransferRecord) => Promise<void>;
  dismissResumableTransfer: (fingerprintKey: string) => Promise<void>;
  declineTransfer: () => void;
  pauseTransfer: () => void;
  resumeTransfer: () => void;
  cancelTransfer: () => void;
  resetTransfer: () => void;
  retryWithStun: () => Promise<void>;
  initiatePairing: (peer: PeerInfo) => Promise<void>;
  confirmPairing: () => Promise<void>;
  rejectPairing: () => void;
  markTransferPeerVerified: () => Promise<void>;
  renamePairedDevice: (deviceId: string, nickname: string) => Promise<void>;
  togglePairedAutoAccept: (deviceId: string, enabled: boolean) => Promise<void>;
  togglePeerBlocked: (peer: PeerInfo, blocked: boolean) => Promise<void>;
  forgetPairedDevice: (deviceId: string) => Promise<void>;
  runSpeedLabProbe: (
    peer: PeerInfo,
    onStep?: (m: ProbeStepMeasurement) => void,
  ) => Promise<{ chosenN: number; probeCapacityBps: number; measurements: ProbeStepMeasurement[] }>;
  createRoomCode: () => void;
  joinRoomCode: (code: string) => void;
  refreshDeviceName: () => void;
  connectTurbo: (explicitPorts?: number[]) => Promise<void>;
  disconnectTurbo: () => Promise<void>;
  sendTurboNative: (peer: PeerInfo, mode: TurboPickMode, paths?: string[]) => Promise<void>;
  sendOneSidedTurboNative: (peer: PeerInfo, mode: TurboPickMode, paths?: string[]) => Promise<void>;
  ingestTurboFiles: (peer: PeerInfo, files: File[]) => Promise<void>;
  respondTurboOffer: (transferId: number, accept: boolean) => Promise<void>;
  cancelTurboTransfer: (transferId: number) => Promise<void>;
  openTurboFolder: (transferId?: number, path?: string) => Promise<string>;
  updateTurboSettings: (patch: TurboSettingsPatch) => Promise<void>;
}

export function getAppSession(): Promise<AppSession> {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    const identity = await getOrCreateIdentity();
    const signal = new SignalingClient(identity);
    const transfer = new WebRtcTransferManager(identity, signal);
    signal.connect();

    return {
      identity,
      signal,
      transfer,
      sendFile: (peer, file) => transfer.sendFile(peer, file),
      sendText: (peer, text) => transfer.sendText(peer, text),
      sendBundle: (peer, bundle, resumeRecord) => transfer.sendBundle(peer, bundle, resumeRecord),
      sendBroadcastBundle: (peers, bundle) => transfer.sendBroadcastBundle(peers, bundle),
      acceptTransfer: (pickerPromise) => transfer.acceptIncoming(pickerPromise),
      prepareResumeTransfer: (record) => transfer.prepareResumeIncoming(record),
      dismissResumableTransfer: async (fingerprintKey) => {
        const { deleteResumeRecord } = await import("./resume-store.js");
        await deleteResumeRecord(fingerprintKey);
        await transfer.refreshResumableList();
      },
      declineTransfer: () => transfer.declineIncoming(),
      pauseTransfer: () => transfer.pauseActive(),
      resumeTransfer: () => transfer.resumeActive(),
      cancelTransfer: () => transfer.cancelActive(),
      resetTransfer: () => transfer.resetToIdle(),
      retryWithStun: () => transfer.enableStunAndRetry(),
      initiatePairing: (peer) => transfer.initiatePairing(peer),
      confirmPairing: () => transfer.confirmCurrentPairing(),
      rejectPairing: () => transfer.rejectCurrentPairing(),
      markTransferPeerVerified: () => transfer.markCurrentTransferPeerVerified(),
      renamePairedDevice: (deviceId, nickname) => transfer.renamePairedDevice(deviceId, nickname),
      togglePairedAutoAccept: (deviceId, enabled) => transfer.togglePairedAutoAccept(deviceId, enabled),
      togglePeerBlocked: (peer, blocked) => transfer.togglePeerBlocked(peer, blocked),
      forgetPairedDevice: (deviceId) => transfer.forgetPairedDevice(deviceId),
      runSpeedLabProbe: (peer, onStep) => transfer.runSpeedLabProbe(peer, onStep),
      createRoomCode: () => signal.requestRoomCode(),
      joinRoomCode: (code) => signal.joinRoomCode(code),
      refreshDeviceName: () => signal.resendHello(),
      connectTurbo: async (explicitPorts) => {
        const mod = await import("./turbo-bridge.js");
        mod.bindTurboSignaling(signal);
        await mod.connectTurbo(explicitPorts);
      },
      disconnectTurbo: async () => {
        const mod = await import("./turbo-bridge.js");
        mod.disconnectTurbo();
      },
      sendTurboNative: async (peer, mode, paths) => {
        const mod = await import("./turbo-bridge.js");
        await mod.sendNativeViaTurbo(peer, mode, paths);
      },
      sendOneSidedTurboNative: async (peer, mode, paths) => {
        await transfer.sendOneSidedTurboNative(peer, mode, paths);
      },
      ingestTurboFiles: async (peer, files) => {
        const mod = await import("./turbo-bridge.js");
        await mod.ingestFilesViaTurbo(peer, files);
      },
      respondTurboOffer: async (transferId, accept) => {
        const mod = await import("./turbo-bridge.js");
        await mod.respondIncomingViaTurbo(transferId, accept);
      },
      cancelTurboTransfer: async (transferId) => {
        const mod = await import("./turbo-bridge.js");
        await mod.cancelActiveViaTurbo(transferId);
      },
      openTurboFolder: async (transferId, path) => {
        const mod = await import("./turbo-bridge.js");
        return await mod.openFolderViaTurbo(transferId, path);
      },
      updateTurboSettings: async (patch) => {
        const mod = await import("./turbo-bridge.js");
        await mod.updateSettingsViaTurbo(patch);
      },
    };
  })();
  return bootPromise;
}
