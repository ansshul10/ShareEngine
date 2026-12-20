import { describe, expect, it } from "vitest";
import { diagnoseSpeed } from "./speed-doctor.js";

describe("Speed Doctor pure rules", () => {
  it("prioritizes non-host LAN mismatch over other signals", () => {
    const diag = diagnoseSpeed({ nonHostCandidatePair: true, connectionTimedOut: true });
    expect(diag?.code).toBe("non_host");
    expect(diag?.message).toContain("not on the same local network");
  });

  it("explains AP/client isolation on 3s host-only timeout", () => {
    const diag = diagnoseSpeed({ connectionTimedOut: true });
    expect(diag?.code).toBe("isolation");
    expect(diag?.message).toContain("AP/client isolation");
  });

  it("suggests 5/6 GHz or cable when measured throughput is below 15 MB/s", () => {
    const slow = diagnoseSpeed({ measuredMbPerS: 8.4 });
    expect(slow?.code).toBe("slow_link");
    expect(slow?.message).toContain("5 GHz or 6 GHz");

    const fast = diagnoseSpeed({ measuredMbPerS: 28.0 });
    expect(fast).toBeNull();
  });

  it("returns null when no measurement exists yet", () => {
    expect(diagnoseSpeed({ measuredMbPerS: null })).toBeNull();
    expect(diagnoseSpeed({ measuredMbPerS: 0 })).toBeNull();
  });
});

