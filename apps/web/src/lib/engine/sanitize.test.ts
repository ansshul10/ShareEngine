import { describe, expect, it } from "vitest";
import { sanitizeFileName } from "./webrtc-transfer.js";

describe("Path & filename sanitization", () => {
  it("strips traversal, drive letters, control chars, and Windows reserved names", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFileName("C:\\Users\\Alice\\..\\secret\\CON.txt")).toBe("_CON.txt");
    expect(sanitizeFileName("NUL")).toBe("_NUL");
    expect(sanitizeFileName("bad\u0000name\u0007.bin")).toBe("badname.bin");
    expect(sanitizeFileName("a".repeat(250))).toHaveLength(200);
  });
});

