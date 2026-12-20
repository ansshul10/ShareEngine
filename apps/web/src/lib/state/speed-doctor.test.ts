import { describe, expect, it } from "vitest";
import { computeLinkEfficiencyPct, diagnoseSpeed } from "./speed-doctor.js";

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

  it("identifies processor bound and storage write backlog when efficiency drops below 70%", () => {
    const cpu = diagnoseSpeed({
      measuredMbPerS: 45,
      probeCapacityMbPerS: 80,
      efficiencyPct: 56,
      cpuBound: true,
    });
    expect(cpu?.code).toBe("cpu_bound");
    expect(cpu?.message).toContain("processor is the limit");

    const disk = diagnoseSpeed({
      measuredMbPerS: 40,
      probeCapacityMbPerS: 80,
      efficiencyPct: 50,
      writeBacklog: true,
    });
    expect(disk?.code).toBe("write_backlog");
    expect(disk?.message).toContain("storage is the limit");
  });

  it("confirms optimal efficiency >= 90% and warns when tab hidden", () => {
    const opt = diagnoseSpeed({
      measuredMbPerS: 75,
      probeCapacityMbPerS: 80,
      efficiencyPct: 94,
    });
    expect(opt?.code).toBe("optimal");
    expect(opt?.message).toContain("everything this link can give");
    expect(opt?.metrics.efficiencyPct).toBe(94);

    const hidden = diagnoseSpeed({ pageHidden: true, efficiencyPct: 95, measuredMbPerS: 80 });
    expect(hidden?.code).toBe("tab_hidden");
  });

  it("computes Link Efficiency percentage cleanly and returns null when unmeasured", () => {
    expect(diagnoseSpeed({ measuredMbPerS: null })).toBeNull();
    expect(diagnoseSpeed({ measuredMbPerS: 0 })).toBeNull();
    expect(computeLinkEfficiencyPct(null, 100, 100)).toBeNull();
    expect(computeLinkEfficiencyPct(90_000_000, 100_000_000, 95_000_000)).toBe(90);
    expect(computeLinkEfficiencyPct(120_000_000, 100_000_000, 100_000_000)).toBe(100);
  });
});
