export interface SpeedDoctorInput {
  connectionTimedOut?: boolean;
  nonHostCandidatePair?: boolean;
  measuredMbPerS?: number | null;
  probeCapacityMbPerS?: number | null;
  best1sMbPerS?: number | null;
  efficiencyPct?: number | null;
  cpuBound?: boolean;
  writeBacklog?: boolean;
  pageHidden?: boolean;
}

export interface SpeedDoctorMetrics {
  measuredMbPerS: number | null;
  probeCapacityMbPerS: number | null;
  best1sMbPerS: number | null;
  efficiencyPct: number | null;
}

export interface SpeedDoctorDiagnosis {
  code:
    | "ok"
    | "isolation"
    | "non_host"
    | "slow_link"
    | "cpu_bound"
    | "write_backlog"
    | "optimal"
    | "tab_hidden";
  title: string;
  message: string;
  metrics: SpeedDoctorMetrics;
}

const SLOW_LINK_THRESHOLD_MB_PER_S = 15;

export function computeLinkEfficiencyPct(
  currentBytesPerSec: number | null,
  probeCapacityBps: number | null,
  best1sBps: number | null,
): number | null {
  if (typeof currentBytesPerSec !== "number" || currentBytesPerSec <= 0) {
    return null;
  }
  const ref = Math.max(probeCapacityBps ?? 0, best1sBps ?? 0);
  if (ref <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((currentBytesPerSec / ref) * 100)));
}

export function diagnoseSpeed(input: SpeedDoctorInput): SpeedDoctorDiagnosis | null {
  const metrics: SpeedDoctorMetrics = {
    measuredMbPerS: input.measuredMbPerS ?? null,
    probeCapacityMbPerS: input.probeCapacityMbPerS ?? null,
    best1sMbPerS: input.best1sMbPerS ?? null,
    efficiencyPct: input.efficiencyPct ?? null,
  };

  if (input.nonHostCandidatePair) {
    return {
      code: "non_host",
      title: "Not on the same local network",
      message: "These devices are not on the same local network. ShareEngine only works locally.",
      metrics,
    };
  }

  if (input.connectionTimedOut) {
    return {
      code: "isolation",
      title: "Local peer connection blocked",
      message:
        "Your network may be isolating devices (guest network or AP/client isolation) or blocking local discovery. Move both devices to the main Wi-Fi, or turn off isolation in your router. On a phone hotspot or Windows PC, set the Wi-Fi profile to Private, try Allow STUN in Settings, or use USB tethering.",
      metrics,
    };
  }

  if (input.pageHidden) {
    return {
      code: "tab_hidden",
      title: "Keep tab active",
      message: "Keep the screen on and this tab open during transfers.",
      metrics,
    };
  }

  if (typeof input.efficiencyPct === "number" && input.efficiencyPct < 70 && input.cpuBound) {
    return {
      code: "cpu_bound",
      title: "Processor bound",
      message: "This device's processor is the limit. Install Turbo for the full speed.",
      metrics,
    };
  }

  if (typeof input.efficiencyPct === "number" && input.efficiencyPct < 70 && input.writeBacklog) {
    return {
      code: "write_backlog",
      title: "Storage write bottleneck",
      message: "This device's storage is the limit. Pick a faster drive or folder.",
      metrics,
    };
  }

  const effectiveLink = input.probeCapacityMbPerS ?? input.measuredMbPerS;
  if (
    typeof effectiveLink === "number" &&
    effectiveLink > 0 &&
    effectiveLink < SLOW_LINK_THRESHOLD_MB_PER_S
  ) {
    return {
      code: "slow_link",
      title: "Slow local wireless link",
      message:
        "Your Wi-Fi link is slow right now. Try 5 GHz or 6 GHz, move closer to the router, or use a cable on one device.",
      metrics,
    };
  }

  if (typeof input.efficiencyPct === "number" && input.efficiencyPct >= 90) {
    return {
      code: "optimal",
      title: "Peak link efficiency",
      message: "You're getting everything this link can give.",
      metrics,
    };
  }

  return null;
}
