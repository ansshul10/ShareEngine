import { describe, expect, it } from "vitest";
import { isTransferActive, transitionTransfer } from "./transfer-machine.js";

describe("Transfer state machine", () => {
  it("walks full Phase 2 path idle -> offered -> accepted -> probing -> transferring -> paused -> verifying -> done", () => {
    let state = transitionTransfer({ status: "idle" }, { type: "OFFER" });
    expect(state.status).toBe("offered");
    expect(isTransferActive(state.status)).toBe(true);

    state = transitionTransfer(state, { type: "ACCEPT" });
    expect(state.status).toBe("accepted");

    state = transitionTransfer(state, { type: "PROBE" });
    expect(state.status).toBe("probing");
    expect(isTransferActive(state.status)).toBe(true);

    state = transitionTransfer(state, { type: "START" });
    expect(state.status).toBe("transferring");

    state = transitionTransfer(state, { type: "PAUSE" });
    expect(state.status).toBe("paused");

    state = transitionTransfer(state, { type: "RESUME" });
    expect(state.status).toBe("transferring");

    state = transitionTransfer(state, { type: "VERIFY" });
    expect(state.status).toBe("verifying");
    expect(isTransferActive(state.status)).toBe(true);

    state = transitionTransfer(state, { type: "COMPLETE" });
    expect(state.status).toBe("done");
    expect(isTransferActive(state.status)).toBe(false);
  });

  it("supports resumable interrupt and reconnect transitions", () => {
    let state = transitionTransfer({ status: "transferring" }, { type: "INTERRUPT", reason: "Socket dropped" });
    expect(state.status).toBe("resumable");
    expect(isTransferActive(state.status)).toBe(false);

    state = transitionTransfer(state, { type: "ACCEPT" });
    expect(state.status).toBe("accepted");
  });

  it("handles decline, cancel, and fail exits cleanly", () => {
    const declined = transitionTransfer({ status: "offered" }, { type: "DECLINE" });
    expect(declined.status).toBe("canceled");

    const canceled = transitionTransfer({ status: "probing" }, { type: "CANCEL" });
    expect(canceled.status).toBe("canceled");

    const failed = transitionTransfer(
      { status: "verifying" },
      { type: "FAIL", reason: "Root BLAKE3 mismatch" },
    );
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("Root BLAKE3 mismatch");
  });

  it("rejects illegal transitions", () => {
    expect(() => transitionTransfer({ status: "idle" }, { type: "COMPLETE" })).toThrow();
    expect(() => transitionTransfer({ status: "done" }, { type: "PAUSE" })).toThrow();
    expect(() => transitionTransfer({ status: "verifying" }, { type: "PAUSE" })).toThrow();
  });
});
