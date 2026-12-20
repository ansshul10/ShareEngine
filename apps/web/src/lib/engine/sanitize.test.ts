import { describe, expect, it } from "vitest";
import { sanitizeFileName, sanitizeRelativePath } from "./sanitize.js";

describe("Path & filename sanitization", () => {
  it("strips traversal, drive letters, control chars, and Windows reserved names", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFileName("C:\\Users\\Alice\\..\\secret\\CON.txt")).toBe("_CON.txt");
    expect(sanitizeFileName("NUL")).toBe("_NUL");
    expect(sanitizeFileName("bad\u0000name\u0007.bin")).toBe("badname.bin");
    expect(sanitizeFileName("a".repeat(250))).toHaveLength(200);
  });

  it("sanitizes relative directory paths while preserving safe hierarchy", () => {
    expect(sanitizeRelativePath("photos/2025/trip.jpg")).toBe("photos/2025/trip.jpg");
    expect(sanitizeRelativePath("C:\\..\\dir\\CON\\nul.txt")).toBe("dir/_CON/_nul.txt");
    expect(sanitizeRelativePath("../../..")).toBe("received-file");
    expect(sanitizeRelativePath("/root/sub\u0001/file:1?.bin")).toBe("root/sub/file_1_.bin");
  });
});
