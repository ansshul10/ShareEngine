import { describe, expect, it } from "vitest";
import {
  extractSdpFingerprints,
  generateEphemeralIdentity,
  signText,
  verifyText,
} from "./identity.js";

describe("device identity signing and strict verification", () => {
  it("signs and verifies DTLS fingerprints with primary key and rejects tampered offers", async () => {
    const id = await generateEphemeralIdentity(false);
    const sdp =
      "v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:BB:CC:DD\r\n";
    const fp = extractSdpFingerprints(sdp);
    const sig = await signText(id, fp);

    expect(await verifyText(id.pubKey, fp, sig)).toBe(true);
    // Reject tampered fingerprint
    expect(await verifyText(id.pubKey, "a=fingerprint:sha-256 11:22:33:44", sig)).toBe(false);
    // Reject missing pubKey or missing signature (fail-closed)
    expect(await verifyText("", fp, sig)).toBe(false);
    expect(await verifyText(id.pubKey, fp, "")).toBe(false);
  });

  it("supports ECDSA P-256 fallback keypair generation, signing, and verification", async () => {
    const id = await generateEphemeralIdentity(true);
    expect(id.alg).toBe("ECDSA");
    const fp = "a=fingerprint:sha-256 99:88:77:66";
    const sig = await signText(id, fp);
    expect(await verifyText(id.pubKey, fp, sig)).toBe(true);
  });
});

