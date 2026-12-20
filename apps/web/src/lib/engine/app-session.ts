import type { PeerInfo } from "$lib/proto/index.js";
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
  sendBundle: (peer: PeerInfo, bundle: CollectedBundle, resumeRecord?: ResumeTransferRecord) => Promise<void>;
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
  runSpeedLabProbe: (
    peer: PeerInfo,
    onStep?: (m: ProbeStepMeasurement) => void,
  ) => Promise<{ chosenN: number; probeCapacityBps: number; measurements: ProbeStepMeasurement[] }>;
  createRoomCode: () => void;
  joinRoomCode: (code: string) => void;
  refreshDeviceName: () => void;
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
      sendBundle: (peer, bundle, resumeRecord) => transfer.sendBundle(peer, bundle, resumeRecord),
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
      runSpeedLabProbe: (peer, onStep) => transfer.runSpeedLabProbe(peer, onStep),
      createRoomCode: () => signal.requestRoomCode(),
      joinRoomCode: (code) => signal.joinRoomCode(code),
      refreshDeviceName: () => signal.resendHello(),
    };
  })();
  return bootPromise;
}
