import { describe, expect, it } from "vitest";
import { classifyCandidatePairs, isPrivateOrLinkLocalIp } from "./ice-policy.js";

describe("ICE LAN-only candidate pair policy", () => {
  it("recognizes RFC1918, link-local, loopback, IPv6 ULA, and .local mDNS addresses", () => {
    expect(isPrivateOrLinkLocalIp("192.168.43.1")).toBe(true);
    expect(isPrivateOrLinkLocalIp("10.0.0.15")).toBe(true);
    expect(isPrivateOrLinkLocalIp("172.20.10.2")).toBe(true);
    expect(isPrivateOrLinkLocalIp("169.254.12.34")).toBe(true);
    expect(isPrivateOrLinkLocalIp("::ffff:192.168.1.44")).toBe(true);
    expect(isPrivateOrLinkLocalIp("fe80::1%eth0")).toBe(true);
    expect(isPrivateOrLinkLocalIp("fd12:3456:789a::1")).toBe(true);
    expect(isPrivateOrLinkLocalIp("abcd1234.local")).toBe(true);
    expect(isPrivateOrLinkLocalIp("8.8.8.8")).toBe(false);
    expect(isPrivateOrLinkLocalIp("2001:4860:4860::8888")).toBe(false);
  });

  it("verifies host/host pairs and rejects relay or disallowed srflx", () => {
    expect(
      classifyCandidatePairs([{ localType: "host", remoteType: "host" }], false),
    ).toEqual({ ok: true, badge: "Verified on your network" });

    expect(
      classifyCandidatePairs([{ localType: "host", remoteType: "relay" }], true),
    ).toEqual({ ok: false, reason: "non-host", badge: null });

    expect(
      classifyCandidatePairs([{ localType: "host", remoteType: "srflx" }], false),
    ).toEqual({ ok: false, reason: "non-host", badge: null });

    expect(
      classifyCandidatePairs([{ localType: "host", remoteType: "srflx" }], true),
    ).toEqual({ ok: true, badge: "Router NAT path" });
  });

  it("allows direct local/hotspot prflx pairs while blocking public prflx without STUN", () => {
    expect(
      classifyCandidatePairs(
        [
          {
            localType: "host",
            localIp: "192.168.43.1",
            remoteType: "prflx",
            remoteIp: "192.168.43.128",
          },
        ],
        false,
      ),
    ).toEqual({ ok: true, badge: "Verified on your network" });

    expect(
      classifyCandidatePairs(
        [
          {
            localType: "host",
            localIp: "192.168.43.1",
            remoteType: "prflx",
            remoteIp: "198.51.100.22",
          },
        ],
        false,
      ),
    ).toEqual({ ok: false, reason: "non-host", badge: null });

    expect(
      classifyCandidatePairs(
        [
          {
            localType: "host",
            localIp: "192.168.43.1",
            remoteType: "prflx",
            remoteIp: "198.51.100.22",
          },
        ],
        true,
      ),
    ).toEqual({ ok: true, badge: "Router NAT path" });
  });
});

