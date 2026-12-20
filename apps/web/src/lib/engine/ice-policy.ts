export interface SelectedCandidatePairInfo {
  localType?: string | undefined;
  remoteType?: string | undefined;
  localIp?: string | undefined;
  remoteIp?: string | undefined;
}

export interface CandidateVerificationResult {
  ok: boolean;
  reason?: "non-host" | "pending";
  badge: "Verified on your network" | "Router NAT path" | null;
}

/**
 * Checks whether an ICE candidate address belongs to a local/private/link-local/mDNS scope
 * rather than a public internet-routed address.
 */
export function isPrivateOrLinkLocalIp(rawIp?: string): boolean {
  if (!rawIp) return false;
  let ip = rawIp.trim().toLowerCase();
  if (!ip) return false;
  if (ip.startsWith("[") && ip.endsWith("]")) {
    ip = ip.slice(1, -1);
  }
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);

  if (ip.endsWith(".local")) return true;
  if (ip.startsWith("::ffff:")) {
    ip = ip.slice("::ffff:".length);
  }

  // IPv4 dotted quad
  const v4Match = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4Match) {
    const a = Number(v4Match[1]);
    const b = Number(v4Match[2]);
    const c = Number(v4Match[3]);
    const d = Number(v4Match[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    if (a === 10 || a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    // RFC 6598 shared carrier/tether private space (100.64.0.0/10)
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  // IPv6 loopback, link-local (fe80::/10), or unique local (fc00::/7)
  if (ip === "::1") return true;
  if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true;
  return false;
}

/**
 * Classifies selected WebRTC ICE candidate pairs strictly for LAN-only policy:
 * - TURN `relay` is always rejected.
 * - `srflx` is allowed only when the user explicitly enabled `Allow STUN`.
 * - `prflx` (direct peer-reflexive UDP) paired without `relay`/`srflx` is accepted
 *   as LAN when candidate IPs are local/private or omitted while `iceServers: []`.
 */
export function classifyCandidatePairs(
  pairs: SelectedCandidatePairInfo[],
  allowStun: boolean,
): CandidateVerificationResult {
  if (pairs.length === 0) {
    return { ok: false, reason: "pending", badge: null };
  }

  let anyPending = false;
  let anyRelay = false;
  let anySrflx = false;
  let allHost = true;
  let anyPublicPrflx = false;

  for (const pair of pairs) {
    const lType = pair.localType;
    const rType = pair.remoteType;
    if (!lType || !rType || lType === "unknown" || rType === "unknown") {
      anyPending = true;
      allHost = false;
      continue;
    }

    if (lType === "relay" || rType === "relay") anyRelay = true;
    if (lType === "srflx" || rType === "srflx") anySrflx = true;
    if (lType !== "host" || rType !== "host") allHost = false;

    for (const [t, ip] of [
      [lType, pair.localIp],
      [rType, pair.remoteIp],
    ] as const) {
      if (t === "prflx") {
        if (ip && !isPrivateOrLinkLocalIp(ip)) {
          anyPublicPrflx = true;
        }
      } else if (t !== "host" && t !== "srflx" && t !== "relay") {
        anyPending = true;
      }
    }
  }

  if (anyRelay) return { ok: false, reason: "non-host", badge: null };
  if (anySrflx && !allowStun) return { ok: false, reason: "non-host", badge: null };
  if (anyPending) return { ok: false, reason: "pending", badge: null };
  if (allHost) return { ok: true, badge: "Verified on your network" };
  if (anyPublicPrflx && !allowStun) return { ok: false, reason: "non-host", badge: null };
  if (anySrflx || anyPublicPrflx) return { ok: true, badge: "Router NAT path" };

  // Direct host/prflx UDP on local subnet (no relay, no srflx, no public prflx IP)
  return { ok: true, badge: "Verified on your network" };
}

