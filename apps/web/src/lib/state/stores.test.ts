import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INITIAL_TRANSFER_VIEW,
  loadSettings,
  settingsStore,
  updateSettings,
} from "./stores.js";

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe("Settings & STUN defaults", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("defaults allowStun to true when storage is empty or omits allowStun", () => {
    expect(loadSettings().allowStun).toBe(true);

    localStorage.setItem("se_settings", JSON.stringify({ deviceName: "Laptop", unit: "Mbps" }));
    expect(loadSettings().allowStun).toBe(true);
  });

  it("preserves explicit allowStun = false in persisted settings", () => {
    localStorage.setItem("se_settings", JSON.stringify({ allowStun: false }));
    expect(loadSettings().allowStun).toBe(false);

    updateSettings({ allowStun: false });
    expect(settingsStore.get().allowStun).toBe(false);
    expect(JSON.parse(localStorage.getItem("se_settings") ?? "{}").allowStun).toBe(false);

    updateSettings({ allowStun: true });
    expect(settingsStore.get().allowStun).toBe(true);
  });

  it("initializes STUN recovery flags on INITIAL_TRANSFER_VIEW to false", () => {
    expect(INITIAL_TRANSFER_VIEW.senderAllowStun).toBe(false);
    expect(INITIAL_TRANSFER_VIEW.canRetryWithStun).toBe(false);
  });
});

