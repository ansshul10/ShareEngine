import { afterEach, describe, expect, it } from "vitest";
import { formatRoomCountdown, formatSixDigitCode } from "./format.js";
import {
  clearRoomNotice,
  expireRoomCodeIfNeeded,
  signalStateStore,
} from "./stores.js";

afterEach(() => {
  signalStateStore.set({
    connected: false,
    sessionId: null,
    roomCode: null,
    roomCodeExpiresAt: null,
    roomAction: "idle",
    roomNotice: null,
    error: null,
  });
});

describe("room-code formatting", () => {
  it("formats 6-digit codes with a clean middle space", () => {
    expect(formatSixDigitCode("482910")).toBe("482 910");
    expect(formatSixDigitCode("48-29-10")).toBe("482 910");
    expect(formatSixDigitCode("  1234 ")).toBe("1234");
  });

  it("formats active countdowns and returns null on expiry", () => {
    expect(formatRoomCountdown(null, 1000)).toBeNull();
    expect(formatRoomCountdown(1000, 1000)).toBeNull();
    expect(formatRoomCountdown(500, 1000)).toBeNull();
    expect(formatRoomCountdown(65_000, 1000)).toBe("1:04");
    expect(formatRoomCountdown(301_000, 1000)).toBe("5:00");
  });
});

describe("room pairing store helpers", () => {
  it("clears room notices only when idle", () => {
    signalStateStore.set({
      connected: true,
      sessionId: "s1",
      roomCode: null,
      roomCodeExpiresAt: null,
      roomAction: "idle",
      roomNotice: { kind: "error", text: "Code invalid" },
      error: "Code invalid",
    });
    clearRoomNotice();
    expect(signalStateStore.get().roomNotice).toBeNull();
    expect(signalStateStore.get().error).toBeNull();

    signalStateStore.update((s) => ({
      ...s,
      roomAction: "joining",
      roomNotice: { kind: "info", text: "Joining..." },
    }));
    clearRoomNotice();
    expect(signalStateStore.get().roomNotice?.text).toBe("Joining...");
  });

  it("expires past-due room codes with an informative notice while leaving active codes alone", () => {
    signalStateStore.set({
      connected: true,
      sessionId: "s1",
      roomCode: "482910",
      roomCodeExpiresAt: Date.now() + 60_000,
      roomAction: "idle",
      roomNotice: null,
      error: null,
    });
    expireRoomCodeIfNeeded();
    expect(signalStateStore.get().roomCode).toBe("482910");

    signalStateStore.update((s) => ({
      ...s,
      roomCodeExpiresAt: Date.now() - 10,
    }));
    expireRoomCodeIfNeeded();
    expect(signalStateStore.get().roomCode).toBeNull();
    expect(signalStateStore.get().roomCodeExpiresAt).toBeNull();
    expect(signalStateStore.get().roomNotice?.kind).toBe("info");
    expect(signalStateStore.get().roomNotice?.text).toContain("expired");
  });
});

