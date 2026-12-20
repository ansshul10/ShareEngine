import { describe, expect, it } from "vitest";
import {
  deriveSasDigestHex,
  deriveSasWords,
  extractSafeHttpUrl,
  formatPubKeyShortFp,
  formatSasWords,
  SAS_WORDS,
} from "./sas.js";

describe("Short Authentication String (SAS) & safe URL helpers", () => {
  it("uses exactly 256 unique unambiguous lowercase words", () => {
    expect(SAS_WORDS.length).toBe(256);
    expect(new Set(SAS_WORDS).size).toBe(256);
  });

  it("derives identical 4-word SAS regardless of peer argument order", async () => {
    const fpA = "a=fingerprint:sha-256 AA:BB:CC:11:22";
    const fpB = "a=fingerprint:sha-256 DD:EE:FF:33:44";
    const wordsAB = await deriveSasWords(fpA, fpB);
    const wordsBA = await deriveSasWords(fpB, fpA);
    expect(wordsAB.length).toBe(4);
    expect(wordsAB).toEqual(wordsBA);
    expect(formatSasWords(wordsAB)).toBe(wordsAB.join(" · "));

    const digAB = await deriveSasDigestHex(fpA, fpB);
    const digBA = await deriveSasDigestHex(fpB, fpA);
    expect(digAB).toBe(digBA);
    expect(digAB.length).toBe(64);
  });

  it("formats short public key thumbprint deterministically", async () => {
    const fp = await formatPubKeyShortFp('{"alg":"Ed25519","jwk":{"x":"abc"}}');
    expect(fp).toMatch(/^[0-9A-F]{4}( [0-9A-F]{4}){3}$/);
    expect(await formatPubKeyShortFp("")).toBe("Unverified");
  });

  it("allows only valid http/https URLs and rejects unsafe protocols", () => {
    expect(extractSafeHttpUrl("https://share.example.com/j/123456")).toBe(
      "https://share.example.com/j/123456",
    );
    expect(extractSafeHttpUrl("  http://192.168.1.10:5173/test  ")).toBe(
      "http://192.168.1.10:5173/test",
    );
    expect(extractSafeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(extractSafeHttpUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(extractSafeHttpUrl("hello world not a link")).toBeNull();
  });
});

