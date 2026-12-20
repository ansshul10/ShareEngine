import { describe, expect, it } from "vitest";
import {
  decodeFrameHeader,
  encodeFrameHeaderInto,
  FRAME_HEADER_LEN,
  FRAME_MAGIC,
  FRAME_VERSION,
  FrameType,
} from "./frame.js";

describe("ShareEngine binary frame codec", () => {
  it("encodes and decodes 24-byte little-endian header matching se-core layout", () => {
    const buf = new Uint8Array(FRAME_HEADER_LEN + 16);
    encodeFrameHeaderInto(buf, {
      frameType: FrameType.DataZstd,
      flags: 0x05,
      transferId: 0x11223344,
      fileIndex: 7,
      offset: 0x0102030405060708n,
      payloadLen: 262144,
    });

    expect(buf[0]).toBe(FRAME_MAGIC);
    expect(buf[1]).toBe(FRAME_VERSION);
    expect(buf[2]).toBe(0x02);
    expect(buf[3]).toBe(0x05);
    expect(Array.from(buf.subarray(4, 8))).toEqual([0x44, 0x33, 0x22, 0x11]);
    expect(Array.from(buf.subarray(12, 20))).toEqual([
      0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x01,
    ]);

    const decoded = decodeFrameHeader(buf);
    expect(decoded).toEqual({
      frameType: FrameType.DataZstd,
      flags: 0x05,
      transferId: 0x11223344,
      fileIndex: 7,
      offset: 0x0102030405060708n,
      payloadLen: 262144,
    });
  });

  it("rejects invalid magic or short slices", () => {
    const buf = new Uint8Array(FRAME_HEADER_LEN);
    encodeFrameHeaderInto(buf, {
      frameType: FrameType.Data,
      flags: 0,
      transferId: 1,
      fileIndex: 0,
      offset: 0n,
      payloadLen: 1024,
    });
    expect(() => decodeFrameHeader(buf.subarray(0, 23))).toThrow();
    buf[0] = 0x00;
    expect(() => decodeFrameHeader(buf)).toThrow(/magic/i);
  });
});

