import { beforeEach, describe, expect, it } from "vitest";
import { formatDuration, resolveRecordDurationMs } from "$lib/state/format.js";
import {
  appendHistoryToIdb,
  clearHistoryFromIdb,
  filterHistoryRecords,
  loadHistoryFromIdb,
  resetHistoryMemoryForTests,
} from "./history-store.js";

describe("history-store", () => {
  beforeEach(() => {
    resetHistoryMemoryForTests();
  });

  it("persists entries with duration/transport details, filters cleanly, and formats durations", async () => {
    await appendHistoryToIdb({
      id: "h1",
      timestamp: 1000,
      direction: "send",
      peerDeviceId: "peer-123",
      peerName: "Laptop",
      itemKind: "folder",
      fileName: "photos",
      fileCount: 42,
      fileSize: 12_000_000,
      status: "done",
      avgBytesPerSec: 65_000_000,
      verifiedIntegrity: true,
      checksumStatus: "verified",
      durationMs: 1840,
      mode: "web",
      transportLabel: "WebRTC (2 connections)",
      pathBadge: "Verified on your network",
      rootHashHex: "ab".repeat(32),
    });
    await appendHistoryToIdb({
      id: "h2",
      timestamp: 2000,
      direction: "receive",
      peerName: "Pixel 9",
      itemKind: "text",
      fileName: "Shared link",
      fileCount: 1,
      fileSize: 48,
      status: "done",
      avgBytesPerSec: null,
      verifiedIntegrity: true,
      checksumStatus: "verified",
      durationMs: 420,
    });

    const loaded = await loadHistoryFromIdb();
    expect(loaded.map((e) => e.id)).toEqual(["h2", "h1"]);
    expect(loaded[0]?.durationMs).toBe(420);
    expect(loaded[1]?.durationMs).toBe(1840);
    expect(loaded[1]?.transportLabel).toBe("WebRTC (2 connections)");
    expect(filterHistoryRecords(loaded, "pixel", "all").map((e) => e.id)).toEqual(["h2"]);
    expect(filterHistoryRecords(loaded, "", "text").map((e) => e.id)).toEqual(["h2"]);
    expect(filterHistoryRecords(loaded, "photos", "send").map((e) => e.id)).toEqual(["h1"]);

    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(420)).toBe("420 ms");
    expect(formatDuration(1840)).toBe("1.84 s");
    expect(formatDuration(18_600)).toBe("18.6 s");
    expect(formatDuration(74_000)).toBe("1m 14s");

    expect(
      resolveRecordDurationMs({
        status: "done",
        durationMs: null,
        fileSize: 100_000_000,
        avgBytesPerSec: 50_000_000,
      }),
    ).toBe(2000);
    expect(
      resolveRecordDurationMs({
        status: "done",
        durationMs: null,
        fileSize: 128,
        avgBytesPerSec: null,
      }),
    ).toBe(1);
    expect(
      resolveRecordDurationMs({
        status: "failed",
        durationMs: null,
        fileSize: 128,
        avgBytesPerSec: null,
      }),
    ).toBeNull();

    await clearHistoryFromIdb();
    expect(await loadHistoryFromIdb()).toEqual([]);
  });
});

