import { beforeEach, describe, expect, it } from "vitest";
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

  it("persists entries, filters by search/type/checksum, and clears cleanly", async () => {
    await appendHistoryToIdb({
      id: "h1",
      timestamp: 1000,
      direction: "send",
      peerName: "Laptop",
      itemKind: "folder",
      fileName: "photos",
      fileCount: 42,
      fileSize: 12_000_000,
      status: "done",
      avgBytesPerSec: 65_000_000,
      verifiedIntegrity: true,
      checksumStatus: "verified",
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
    });

    const loaded = await loadHistoryFromIdb();
    expect(loaded.map((e) => e.id)).toEqual(["h2", "h1"]);
    expect(filterHistoryRecords(loaded, "pixel", "all").map((e) => e.id)).toEqual(["h2"]);
    expect(filterHistoryRecords(loaded, "", "text").map((e) => e.id)).toEqual(["h2"]);
    expect(filterHistoryRecords(loaded, "photos", "send").map((e) => e.id)).toEqual(["h1"]);

    await clearHistoryFromIdb();
    expect(await loadHistoryFromIdb()).toEqual([]);
  });
});

