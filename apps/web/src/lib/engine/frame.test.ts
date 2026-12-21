import { describe, expect, it } from "vitest";
import {
  decodeFrameHeader,
  encodeFrameHeaderInto,
  FRAME_FLAG_EOF,
  FRAME_HEADER_LEN,
  FRAME_MAGIC,
  FRAME_VERSION,
  FrameType,
  resolveOptimalPayloadBytes,
} from "./frame.js";

describe("Production wire frame codec", () => {
  it("matches se-core 24-byte little-endian binary layout", () => {
    const buf = new Uint8Array(FRAME_HEADER_LEN);
    encodeFrameHeaderInto(buf, {
      frameType: FrameType.Data,
      flags: FRAME_FLAG_EOF,
      transferId: 99,
      fileIndex: 0,
      offset: 4_194_304n,
      payloadLen: 65_512,
    });
    expect(buf[0]).toBe(FRAME_MAGIC);
    expect(buf[1]).toBe(FRAME_VERSION);
    expect(buf[2]).toBe(FrameType.Data);
    expect(buf[3]).toBe(FRAME_FLAG_EOF);
    expect(decodeFrameHeader(buf)).toEqual({
      frameType: FrameType.Data,
      flags: FRAME_FLAG_EOF,
      transferId: 99,
      fileIndex: 0,
      offset: 4_194_304n,
      payloadLen: 65_512,
    });
  });

  it("scales chunk payload up to 256 KiB when peer SCTP maxMessageSize allows it", () => {
    expect(resolveOptimalPayloadBytes([262_144, 262_144])).toBe(262_144 - FRAME_HEADER_LEN);
    expect(resolveOptimalPayloadBytes([131_072, 262_144])).toBe(131_072 - FRAME_HEADER_LEN);
    expect(resolveOptimalPayloadBytes([65_536])).toBe(65_536 - FRAME_HEADER_LEN);
    expect(resolveOptimalPayloadBytes([16_384])).toBe(16_384 - FRAME_HEADER_LEN);
  });
});

