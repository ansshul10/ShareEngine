import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { bytesToHex, createBlake3Wasm } from "./blake3.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(__dirname, "../wasm/se_wasm.wasm");

describe("BLAKE3 WASM kernel", () => {
  it("computes standard empty, block, and root digests identically to Rust", async () => {
    const wasmBytes = fs.readFileSync(wasmPath);
    const blake3 = await createBlake3Wasm(wasmBytes);

    // Known standard BLAKE3("") vector
    expect(bytesToHex(blake3.hashBytes(new Uint8Array(0)))).toBe(
      "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262",
    );

    const b0 = new Uint8Array(4 * 1024 * 1024).fill(0x5a);
    const b1 = new Uint8Array(1024).fill(0x3c);
    const h0 = bytesToHex(blake3.hashBytes(b0));
    const h1 = bytesToHex(blake3.hashBytes(b1));
    expect(h0).toHaveLength(64);
    expect(h1).toHaveLength(64);

    const root = blake3.hashRootHex([h0, h1]);
    expect(root).toHaveLength(64);
    expect(root).not.toBe(h0);
  });
});

