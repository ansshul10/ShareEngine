import type { PeerInfo } from "$lib/proto/index.js";
import { getOrCreateIdentity, type DeviceIdentity } from "./identity.js";
import { SignalingClient } from "./signaling.js";
import { WebRtcTransferManager } from "./webrtc-transfer.js";

let bootPromise: Promise<AppSession> | null = null;

export interface AppSession {
  identity: DeviceIdentity;
  signal: SignalingClient;
  transfer: WebRtcTransferManager;
  sendFile: (peer: PeerInfo, file: File) => Promise<void>;
  acceptTransfer: (pickerPromise: Promise<FileSystemFileHandle> | null) => Promise<void>;
  declineTransfer: () => void;
  pauseTransfer: () => void;
  resumeTransfer: () => void;
  cancelTransfer: () => void;
  resetTransfer: () => void;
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
      acceptTransfer: (pickerPromise) => transfer.acceptIncoming(pickerPromise),
      declineTransfer: () => transfer.declineIncoming(),
      pauseTransfer: () => transfer.pauseActive(),
      resumeTransfer: () => transfer.resumeActive(),
      cancelTransfer: () => transfer.cancelActive(),
      resetTransfer: () => transfer.resetToIdle(),
      createRoomCode: () => signal.requestRoomCode(),
      joinRoomCode: (code) => signal.joinRoomCode(code),
      refreshDeviceName: () => signal.resendHello(),
    };
  })();
  return bootPromise;
}

