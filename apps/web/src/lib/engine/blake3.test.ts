import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { bytesToHex, createBlake3Wasm, supportsWasmSimd } from "./blake3.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(__dirname, "../wasm/se_wasm.wasm");
const simdWasmPath = path.resolve(__dirname, "../wasm/se_wasm_simd.wasm");

describe("BLAKE3 WASM kernel", () => {
  it("computes standard empty, block, and root digests identically across scalar & SIMD128", async () => {
    const scalarBytes = fs.readFileSync(wasmPath);
    const scalar = await createBlake3Wasm(scalarBytes);

    // Known standard BLAKE3("") vector
    const emptyExpected = "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262";
    expect(bytesToHex(scalar.hashBytes(new Uint8Array(0)))).toBe(emptyExpected);

    const b0 = new Uint8Array(4 * 1024 * 1024).fill(0x5a);
    const b1 = new Uint8Array(1024).fill(0x3c);
    const h0 = bytesToHex(scalar.hashBytes(b0));
    const h1 = bytesToHex(scalar.hashBytes(b1));
    expect(h0).toHaveLength(64);
    expect(h1).toHaveLength(64);

    const root = scalar.hashRootHex([h0, h1]);
    expect(root).toHaveLength(64);
    expect(root).not.toBe(h0);

    // Verify reusable linear-memory view hashing matches hashBytes byte-for-byte
    const directView = scalar.acquireInputView(b1.byteLength);
    directView.set(b1);
    expect(bytesToHex(scalar.hashAcquiredInput(b1.byteLength))).toBe(h1);

    if (supportsWasmSimd() && fs.existsSync(simdWasmPath)) {
      const simd = await createBlake3Wasm(fs.readFileSync(simdWasmPath));
      expect(bytesToHex(simd.hashBytes(new Uint8Array(0)))).toBe(emptyExpected);
      expect(bytesToHex(simd.hashBytes(b0))).toBe(h0);
      expect(bytesToHex(simd.hashBytes(b1))).toBe(h1);
      expect(simd.hashRootHex([h0, h1])).toBe(root);
    }
  });
});

