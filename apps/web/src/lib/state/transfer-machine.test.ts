import { describe, expect, it } from "vitest";
import { isTransferActive, transitionTransfer } from "./transfer-machine.js";

describe("Transfer state machine", () => {
  it("walks happy path idle -> offered -> accepted -> transferring -> paused -> transferring -> done", () => {
    let state = transitionTransfer({ status: "idle" }, { type: "OFFER" });
    expect(state.status).toBe("offered");
    expect(isTransferActive(state.status)).toBe(true);

    state = transitionTransfer(state, { type: "ACCEPT" });
    expect(state.status).toBe("accepted");

    state = transitionTransfer(state, { type: "START" });
    expect(state.status).toBe("transferring");

    state = transitionTransfer(state, { type: "PAUSE" });
    expect(state.status).toBe("paused");

    state = transitionTransfer(state, { type: "RESUME" });
    expect(state.status).toBe("transferring");

    state = transitionTransfer(state, { type: "COMPLETE" });
    expect(state.status).toBe("done");
    expect(isTransferActive(state.status)).toBe(false);
  });

  it("handles decline, cancel, and fail exits cleanly", () => {
    const declined = transitionTransfer({ status: "offered" }, { type: "DECLINE" });
    expect(declined.status).toBe("canceled");

    const canceled = transitionTransfer({ status: "transferring" }, { type: "CANCEL" });
    expect(canceled.status).toBe("canceled");

    const failed = transitionTransfer(
      { status: "accepted" },
      { type: "FAIL", reason: "Non-host ICE pair" },
    );
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("Non-host ICE pair");
  });

  it("rejects illegal transitions", () => {
    expect(() => transitionTransfer({ status: "idle" }, { type: "COMPLETE" })).toThrow();
    expect(() => transitionTransfer({ status: "done" }, { type: "PAUSE" })).toThrow();
  });
});

