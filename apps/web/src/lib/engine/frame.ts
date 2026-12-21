export const PROTOCOL_VERSION = 1;
export const FRAME_MAGIC = 0x53;
export const FRAME_VERSION = 1;
export const FRAME_HEADER_LEN = 24;
export const DEFAULT_BLOCK_SIZE = 4 * 1024 * 1024;
export const DEFAULT_CHUNK_SIZE = 64 * 1024;
export const MAX_CHUNK_SIZE = 256 * 1024;

export const FRAME_FLAG_EOF = 0x01;
export const FRAME_FLAG_PROBE = 0x80;

/**
 * Computes optimal WebRTC chunk payload bytes (excluding the 24-byte frame header)
 * from connected `RTCPeerConnection.sctp.maxMessageSize` limits. Scales up to 256 KiB
 * frames when peers advertise >= 256 KiB SCTP messages, cutting framing & IPC overhead 4x.
 */
export function resolveOptimalPayloadBytes(sctpLimits: number[]): number {
  const valid = sctpLimits.filter((n) => typeof n === "number" && Number.isFinite(n) && n > 0);
  const minMaxMsg = valid.length > 0 ? Math.min(...valid) : MAX_CHUNK_SIZE;
  let targetFrameBytes: number;
  if (minMaxMsg >= MAX_CHUNK_SIZE) {
    targetFrameBytes = MAX_CHUNK_SIZE;
  } else if (minMaxMsg >= 128 * 1024) {
    targetFrameBytes = 128 * 1024;
  } else if (minMaxMsg >= DEFAULT_CHUNK_SIZE) {
    targetFrameBytes = DEFAULT_CHUNK_SIZE;
  } else {
    targetFrameBytes = Math.min(minMaxMsg, 16 * 1024);
  }
  return Math.max(4096, Math.min(targetFrameBytes, minMaxMsg) - FRAME_HEADER_LEN);
}

export const FrameType = {
  Data: 0x01,
  DataZstd: 0x02,
} as const;

export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

export interface DataFrameHeader {
  frameType: FrameTypeValue;
  flags: number;
  transferId: number;
  fileIndex: number;
  offset: bigint;
  payloadLen: number;
}

export function encodeFrameHeaderInto(dst: Uint8Array, hdr: DataFrameHeader): void {
  if (dst.byteLength < FRAME_HEADER_LEN) {
    throw new RangeError(`Expected at least ${FRAME_HEADER_LEN} bytes, got ${dst.byteLength}`);
  }
  const view = new DataView(dst.buffer, dst.byteOffset, FRAME_HEADER_LEN);
  view.setUint8(0, FRAME_MAGIC);
  view.setUint8(1, FRAME_VERSION);
  view.setUint8(2, hdr.frameType);
  view.setUint8(3, hdr.flags & 0xff);
  view.setUint32(4, hdr.transferId >>> 0, true);
  view.setUint32(8, hdr.fileIndex >>> 0, true);
  view.setBigUint64(12, hdr.offset, true);
  view.setUint32(20, hdr.payloadLen >>> 0, true);
}

export function decodeFrameHeader(src: Uint8Array): DataFrameHeader {
  if (src.byteLength < FRAME_HEADER_LEN) {
    throw new RangeError(`Expected at least ${FRAME_HEADER_LEN} bytes, got ${src.byteLength}`);
  }
  const view = new DataView(src.buffer, src.byteOffset, FRAME_HEADER_LEN);
  const magic = view.getUint8(0);
  if (magic !== FRAME_MAGIC) {
    throw new Error(`Invalid frame magic: 0x${magic.toString(16)}`);
  }
  const version = view.getUint8(1);
  if (version !== FRAME_VERSION) {
    throw new Error(`Unsupported frame version: ${version}`);
  }
  const frameType = view.getUint8(2);
  if (frameType !== FrameType.Data && frameType !== FrameType.DataZstd) {
    throw new Error(`Unsupported frame type: 0x${frameType.toString(16)}`);
  }
  return {
    frameType,
    flags: view.getUint8(3),
    transferId: view.getUint32(4, true),
    fileIndex: view.getUint32(8, true),
    offset: view.getBigUint64(12, true),
    payloadLen: view.getUint32(20, true),
  };
}
