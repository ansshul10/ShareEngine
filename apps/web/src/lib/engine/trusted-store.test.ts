import { beforeEach, describe, expect, it } from "vitest";
import type { PeerInfo } from "$lib/proto/index.js";
import {
  forgetTrustedDevice,
  listTrustedDevices,
  OfferRateLimiter,
  pairTrustedDevice,
  renameTrustedDevice,
  resetTrustedMemoryForTests,
  setPeerBlocked,
  setTrustedAutoAccept,
  verifyPinnedPubKey,
} from "./trusted-store.js";

const SAMPLE_PEER: PeerInfo = {
  deviceId: "peer-1",
  name: "Workstation",
  kind: "desktop",
  browser: "Chrome",
  caps: { web: true },
  pubKey: '{"alg":"Ed25519","jwk":{"kty":"OKP","crv":"Ed25519","x":"keyA"}}',
};

describe("trusted-store & OfferRateLimiter", () => {
  beforeEach(() => {
    resetTrustedMemoryForTests();
  });

  it("enforces pairing before Always Accept, renames nicknames, and detects pinned key mismatch", async () => {
    await expect(setTrustedAutoAccept(SAMPLE_PEER.deviceId, true)).rejects.toThrow();

    await pairTrustedDevice({
      peer: SAMPLE_PEER,
      sasWords: ["amber", "cedar", "falcon", "harbor"],
    });
    expect(await verifyPinnedPubKey(SAMPLE_PEER.deviceId, SAMPLE_PEER.pubKey)).toBe("matched");
    expect(
      await verifyPinnedPubKey(
        SAMPLE_PEER.deviceId,
        '{"alg":"Ed25519","jwk":{"kty":"OKP","crv":"Ed25519","x":"rogue"}}',
      ),
    ).toBe("mismatch");

    await renameTrustedDevice(SAMPLE_PEER.deviceId, "Studio Rig");
    await setTrustedAutoAccept(SAMPLE_PEER.deviceId, true);
    const list = await listTrustedDevices();
    expect(list[0]?.nickname).toBe("Studio Rig");
    expect(list[0]?.autoAccept).toBe(true);

    await setPeerBlocked(SAMPLE_PEER, true);
    expect(await verifyPinnedPubKey(SAMPLE_PEER.deviceId, SAMPLE_PEER.pubKey)).toBe("blocked");
    const blockedRec = (await listTrustedDevices())[0]!;
    expect(blockedRec.autoAccept).toBe(false);

    await forgetTrustedDevice(SAMPLE_PEER.deviceId);
    expect(await listTrustedDevices()).toHaveLength(0);
  });

  it("rate-limits excessive offers from a single sender and recovers after cooldown", () => {
    const limiter = new OfferRateLimiter(3, 10_000, 5_000);
    expect(limiter.allow("p1", 1000)).toBe(true);
    expect(limiter.allow("p1", 2000)).toBe(true);
    expect(limiter.allow("p1", 3000)).toBe(true);
    // 4th within 10s window trips cooldown
    expect(limiter.allow("p1", 4000)).toBe(false);
    // Still inside 5s cooldown
    expect(limiter.allow("p1", 7000)).toBe(false);
    // Unrelated peer stays unaffected
    expect(limiter.allow("p2", 7000)).toBe(true);
    // Recovers after cooldown (4000 + 5000 = 9000)
    expect(limiter.allow("p1", 15_000)).toBe(true);
  });
});

