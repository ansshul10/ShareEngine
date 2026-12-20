import { describe, expect, it } from "vitest";
import { detectCapabilityMatrix } from "./capabilities.js";

describe("detectCapabilityMatrix", () => {
  it("returns structured browser capability rows across required categories", () => {
    const rows = detectCapabilityMatrix();
    const ids = rows.map((r) => r.id);
    expect(ids).toContain("parallel-webrtc");
    expect(ids).toContain("fsa-save");
    expect(ids).toContain("opfs");
    expect(ids).toContain("sab-blake3");
    expect(ids).toContain("device-crypto");
    expect(ids).toContain("clipboard");
    expect(ids).toContain("pwa-share");
    expect(ids).toContain("turbo-agent");
  });
});

