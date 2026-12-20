import { describe, expect, it } from "vitest";
import { buildSendPlan, PackUnpackStream, readPackSlice } from "./pack.js";
import type { CollectedFileEntry } from "./file-collector.js";

describe("Small-file packer & streaming unpacker", () => {
  it("packs thousands of small files into <= 8 MiB virtual packs and unpacks losslessly", async () => {
    const count = 1200;
    const entries: CollectedFileEntry[] = [];
    for (let i = 0; i < count; i++) {
      const text = `entry-${i}-payload-${"x".repeat(i % 97)}`;
      const blob = new File([text], `file-${i}.txt`, { lastModified: 1700000000000 + i });
      entries.push({
        file: blob,
        relativePath: `dir-${Math.floor(i / 100)}/file-${i}.txt`,
        size: blob.size,
        mtimeMs: blob.lastModified,
        mime: "text/plain",
      });
    }

    const plan = buildSendPlan(entries);
    expect(plan.largeEntries).toHaveLength(0);
    expect(plan.smallFileCount).toBe(count);
    expect(plan.packs.length).toBeGreaterThanOrEqual(1);
    for (const pack of plan.packs) {
      expect(pack.totalBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    }

    const decoded: Array<{ path: string; text: string }> = [];
    const td = new TextDecoder();
    for (const pack of plan.packs) {
      let curPath = "";
      let parts: Uint8Array[] = [];
      const unpacker = new PackUnpackStream({
        onEntryStart(relPath) {
          curPath = relPath;
          parts = [];
        },
        onEntryData(chunk) {
          parts.push(new Uint8Array(chunk));
        },
        onEntryEnd() {
          const total = parts.reduce((a, b) => a + b.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const p of parts) {
            merged.set(p, off);
            off += p.byteLength;
          }
          decoded.push({ path: curPath, text: td.decode(merged) });
        },
      });

      // Read in awkward unaligned chunks to prove streaming robustness
      for (let off = 0; off < pack.totalBytes; off += 4093) {
        const slice = await readPackSlice(pack, off, 4093);
        await unpacker.push(slice);
      }
    }

    expect(decoded).toHaveLength(count);
    expect(decoded[0]?.path).toBe("dir-0/file-0.txt");
    expect(decoded[1199]?.path).toBe("dir-11/file-1199.txt");
    expect(decoded[77]?.text).toBe(`entry-77-payload-${"x".repeat(77)}`);
  });
});

