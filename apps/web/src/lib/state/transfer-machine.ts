export type TransferStatus =
  | "idle"
  | "offered"
  | "accepted"
  | "probing"
  | "transferring"
  | "paused"
  | "verifying"
  | "done"
  | "failed"
  | "canceled"
  | "resumable";

export type TransferEvent =
  | { type: "OFFER" }
  | { type: "ACCEPT" }
  | { type: "PROBE" }
  | { type: "DECLINE" }
  | { type: "START" }
  | { type: "PAUSE" }
  | { type: "RESUME" }
  | { type: "VERIFY" }
  | { type: "COMPLETE" }
  | { type: "CANCEL" }
  | { type: "INTERRUPT"; reason?: string }
  | { type: "FAIL"; reason: string }
  | { type: "RESET" };

export interface TransferMachineState {
  status: TransferStatus;
  error?: string;
}

const VALID_TRANSITIONS: Record<TransferStatus, readonly TransferEvent["type"][]> = {
  idle: ["OFFER", "RESET"],
  offered: ["ACCEPT", "DECLINE", "CANCEL", "FAIL", "RESET"],
  accepted: ["PROBE", "START", "CANCEL", "FAIL", "INTERRUPT", "RESET"],
  probing: ["START", "CANCEL", "FAIL", "INTERRUPT", "RESET"],
  transferring: ["PAUSE", "VERIFY", "COMPLETE", "CANCEL", "FAIL", "INTERRUPT", "RESET"],
  paused: ["RESUME", "VERIFY", "COMPLETE", "CANCEL", "FAIL", "INTERRUPT", "RESET"],
  verifying: ["COMPLETE", "CANCEL", "FAIL", "RESET"],
  done: ["RESET"],
  failed: ["RESET"],
  canceled: ["RESET"],
  resumable: ["ACCEPT", "RESUME", "START", "CANCEL", "RESET"],
};

export function transitionTransfer(
  current: TransferMachineState,
  event: TransferEvent,
): TransferMachineState {
  const allowed = VALID_TRANSITIONS[current.status];
  if (!allowed.includes(event.type)) {
    throw new Error(`Invalid transfer transition: ${current.status} -> ${event.type}`);
  }

  switch (event.type) {
    case "OFFER":
      return { status: "offered" };
    case "ACCEPT":
      return { status: "accepted" };
    case "PROBE":
      return { status: "probing" };
    case "DECLINE":
    case "CANCEL":
      return { status: "canceled" };
    case "START":
    case "RESUME":
      return { status: "transferring" };
    case "PAUSE":
      return { status: "paused" };
    case "VERIFY":
      return { status: "verifying" };
    case "COMPLETE":
      return { status: "done" };
    case "INTERRUPT":
      return { status: "resumable", ...(event.reason ? { error: event.reason } : {}) };
    case "FAIL":
      return { status: "failed", error: event.reason };
    case "RESET":
      return { status: "idle" };
  }
}

export function isTransferActive(status: TransferStatus): boolean {
  return (
    status === "offered" ||
    status === "accepted" ||
    status === "probing" ||
    status === "transferring" ||
    status === "paused" ||
    status === "verifying"
  );
}
