export type TransferStatus =
  | "idle"
  | "offered"
  | "accepted"
  | "transferring"
  | "paused"
  | "done"
  | "failed"
  | "canceled";

export type TransferEvent =
  | { type: "OFFER" }
  | { type: "ACCEPT" }
  | { type: "DECLINE" }
  | { type: "START" }
  | { type: "PAUSE" }
  | { type: "RESUME" }
  | { type: "COMPLETE" }
  | { type: "CANCEL" }
  | { type: "FAIL"; reason: string }
  | { type: "RESET" };

export interface TransferMachineState {
  status: TransferStatus;
  error?: string;
}

const VALID_TRANSITIONS: Record<TransferStatus, readonly TransferEvent["type"][]> = {
  idle: ["OFFER", "RESET"],
  offered: ["ACCEPT", "DECLINE", "CANCEL", "FAIL", "RESET"],
  accepted: ["START", "CANCEL", "FAIL", "RESET"],
  transferring: ["PAUSE", "COMPLETE", "CANCEL", "FAIL", "RESET"],
  paused: ["RESUME", "CANCEL", "FAIL", "RESET"],
  done: ["RESET"],
  failed: ["RESET"],
  canceled: ["RESET"],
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
    case "DECLINE":
    case "CANCEL":
      return { status: "canceled" };
    case "START":
    case "RESUME":
      return { status: "transferring" };
    case "PAUSE":
      return { status: "paused" };
    case "COMPLETE":
      return { status: "done" };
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
    status === "transferring" ||
    status === "paused"
  );
}

