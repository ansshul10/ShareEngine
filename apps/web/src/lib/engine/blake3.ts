import seWasmUrl from "../wasm/se_wasm.wasm?url";
import seWasmSimdUrl from "../wasm/se_wasm_simd.wasm?url";

// Minimal valid WASM SIMD128 module (`() -> v128`: `i32.const 0; i32x4.splat; end`).
const WASM_SIMD_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b, 0x03,
  0x02, 0x01, 0x00, 0x0a, 0x0a, 0x01, 0x08, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0xfd, 0x62, 0x0b,
]);

let cachedSimdSupport: boolean | null = null;

export function supportsWasmSimd(): boolean {
  if (cachedSimdSupport !== null) return cachedSimdSupport;
  try {
    cachedSimdSupport =
      typeof WebAssembly !== "undefined" &&
      typeof WebAssembly.validate === "function" &&
      WebAssembly.validate(WASM_SIMD_PROBE);
  } catch {
    cachedSimdSupport = false;
  }
  return cachedSimdSupport;
}

export function selectBlake3WasmUrl(): string {
  return supportsWasmSimd() ? seWasmSimdUrl : seWasmUrl;
}

export interface Blake3WasmInstance {
  readonly simdEnabled: boolean;
  hashBytes: (data: Uint8Array) => Uint8Array;
  hashRootHex: (blockHashesHex: string[]) => string;
  /** Returns a direct view inside reusable WASM linear memory for zero-extra-copy writes. */
  acquireInputView: (len: number) => Uint8Array;
  /** Hashes `len` bytes previously written into `acquireInputView(len)` without extra copies. */
  hashAcquiredInput: (len: number) => Uint8Array;
}

interface SeWasmExports {
  memory: WebAssembly.Memory;
  se_alloc: (len: number) => number;
  se_dealloc: (ptr: number, len: number) => void;
  se_blake3_hash: (inputPtr: number, inputLen: number, outPtr: number) => number;
}

let cachedInstancePromise: Promise<Blake3WasmInstance> | null = null;

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0) throw new Error("Invalid hex digest length");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function createBlake3Wasm(
  explicitBytes?: BufferSource,
): Promise<Blake3WasmInstance> {
  const useSimd = !explicitBytes && supportsWasmSimd();
  let instance: WebAssembly.Instance;
  if (explicitBytes) {
    const mod = await WebAssembly.instantiate(explicitBytes, {});
    instance = mod.instance;
  } else {
    const wasmUrl = useSimd ? seWasmSimdUrl : seWasmUrl;
    const resp = await fetch(wasmUrl, { credentials: "same-origin" });
    if (!resp.ok) {
      throw new Error(`Failed to load BLAKE3 WASM: ${resp.status}`);
    }
    if (typeof WebAssembly.instantiateStreaming === "function") {
      try {
        const streamed = await WebAssembly.instantiateStreaming(resp.clone(), {});
        instance = streamed.instance;
      } catch {
        const buf = await resp.arrayBuffer();
        instance = (await WebAssembly.instantiate(buf, {})).instance;
      }
    } else {
      const buf = await resp.arrayBuffer();
      instance = (await WebAssembly.instantiate(buf, {})).instance;
    }
  }

  const exports = instance.exports as unknown as SeWasmExports;
  const outPtr = exports.se_alloc(32);
  if (!outPtr) throw new Error("WASM outPtr allocation failed");

  let scratchPtr = 0;
  let scratchCap = 0;

  const ensureScratch = (needed: number): number => {
    if (needed === 0) return 0;
    if (needed <= scratchCap && scratchPtr !== 0) return scratchPtr;
    if (scratchPtr !== 0) {
      exports.se_dealloc(scratchPtr, scratchCap);
    }
    const nextPtr = exports.se_alloc(needed);
    if (!nextPtr) throw new Error(`WASM input alloc(${needed}) failed`);
    scratchPtr = nextPtr;
    scratchCap = needed;
    return scratchPtr;
  };

  const hashAcquiredInput = (len: number): Uint8Array => {
    const ptr = len === 0 ? 0 : scratchPtr;
    const rc = exports.se_blake3_hash(ptr, len, outPtr);
    if (rc !== 0) {
      throw new Error(`se_blake3_hash returned error code ${rc}`);
    }
    return new Uint8Array(exports.memory.buffer.slice(outPtr, outPtr + 32));
  };

  const acquireInputView = (len: number): Uint8Array => {
    const inPtr = ensureScratch(len);
    if (len === 0) return new Uint8Array(0);
    return new Uint8Array(exports.memory.buffer, inPtr, len);
  };

  const hashBytes = (data: Uint8Array): Uint8Array => {
    const inPtr = ensureScratch(data.byteLength);
    if (data.byteLength > 0) {
      new Uint8Array(exports.memory.buffer, inPtr, data.byteLength).set(data);
    }
    const rc = exports.se_blake3_hash(inPtr, data.byteLength, outPtr);
    if (rc !== 0) {
      throw new Error(`se_blake3_hash returned error code ${rc}`);
    }
    return new Uint8Array(exports.memory.buffer.slice(outPtr, outPtr + 32));
  };

  const hashRootHex = (blockHashesHex: string[]): string => {
    const combined = new Uint8Array(blockHashesHex.length * 32);
    for (let i = 0; i < blockHashesHex.length; i++) {
      combined.set(hexToBytes(blockHashesHex[i] ?? ""), i * 32);
    }
    return bytesToHex(hashBytes(combined));
  };

  return {
    simdEnabled: useSimd,
    hashBytes,
    hashRootHex,
    acquireInputView,
    hashAcquiredInput,
  };
}

export function getBlake3Wasm(): Promise<Blake3WasmInstance> {
  if (!cachedInstancePromise) {
    cachedInstancePromise = createBlake3Wasm();
  }
  return cachedInstancePromise;
}

