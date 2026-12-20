export interface SpeedDoctorInput {
  connectionTimedOut?: boolean;
  nonHostCandidatePair?: boolean;
  measuredMbPerS?: number | null;
  pageHidden?: boolean;
}

export interface SpeedDoctorDiagnosis {
  code: "ok" | "isolation" | "non_host" | "slow_link" | "tab_hidden";
  title: string;
  message: string;
}

const SLOW_LINK_THRESHOLD_MB_PER_S = 15;

export function diagnoseSpeed(input: SpeedDoctorInput): SpeedDoctorDiagnosis | null {
  if (input.nonHostCandidatePair) {
    return {
      code: "non_host",
      title: "Not on the same local network",
      message: "These devices are not on the same local network. ShareEngine only works locally.",
    };
  }

  if (input.connectionTimedOut) {
    return {
      code: "isolation",
      title: "Local peer connection blocked",
      message:
        "Your network may be isolating devices (guest network or AP/client isolation) or blocking local discovery. Move both devices to the main Wi-Fi, or turn off isolation in your router.",
    };
  }

  if (input.pageHidden) {
    return {
      code: "tab_hidden",
      title: "Keep tab active",
      message: "Keep the screen on and this tab open during transfers.",
    };
  }

  if (
    typeof input.measuredMbPerS === "number" &&
    input.measuredMbPerS > 0 &&
    input.measuredMbPerS < SLOW_LINK_THRESHOLD_MB_PER_S
  ) {
    return {
      code: "slow_link",
      title: "Slow local wireless link",
      message:
        "Your Wi-Fi link is slow right now. Try 5 GHz or 6 GHz, move closer to the router, or use a cable on one device.",
    };
  }

  return null;
}

