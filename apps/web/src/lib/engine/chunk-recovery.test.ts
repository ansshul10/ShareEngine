import { beforeEach, describe, expect, it, vi } from "vitest";
import { canAttemptChunkRecovery } from "./chunk-recovery.js";

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe("chunk-recovery cooldown guard", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { sessionStorage: createMemoryStorage() });
    vi.stubGlobal("navigator", { onLine: true });
  });

  it("allows once immediately and blocks repeat reloads inside 15s cooldown", () => {
    expect(canAttemptChunkRecovery(10_000)).toBe(true);
    expect(canAttemptChunkRecovery(12_000)).toBe(false);
    expect(canAttemptChunkRecovery(26_000)).toBe(true);
  });

  it("does not reload when browser is offline", () => {
    vi.stubGlobal("navigator", { onLine: false });
    expect(canAttemptChunkRecovery(100_000)).toBe(false);
  });
});

