import type { ActiveRoute } from '#lib/stores/room.svelte.ts';

export interface IceCandidateLike {
	candidate?: string;
	address?: string;
	ip?: string;
	candidateType?: string;
}

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isRoutablePublicIp(ip: string): boolean {
	const clean = ip.trim();
	if (!clean || clean.endsWith('.local')) return false;
	if (IPV4_RE.test(clean)) {
		if (clean.startsWith('127.') || clean.startsWith('0.') || clean.startsWith('169.254.')) {
			return false;
		}
		if (clean.startsWith('10.') || clean.startsWith('192.168.')) return false;
		const octets = clean.split('.');
		const second = Number(octets[1]);
		if (octets[0] === '172' && second >= 16 && second <= 31) return false;
		return true;
	}
	const lower = clean.toLowerCase();
	if (
		lower === '::1' ||
		lower.startsWith('fe80:') ||
		lower.startsWith('fc') ||
		lower.startsWith('fd')
	) {
		return false;
	}
	return lower.includes(':');
}

/**
 * Extracts a peer's public server-reflexive (`srflx`) IP from either an
 * `RTCStatsReport` candidate dictionary or a trickle `RTCIceCandidateInit`.
 */
export function extractSrflxIp(cand: IceCandidateLike): string | null {
	if (cand.candidateType === 'srflx') {
		const raw = (cand.address || cand.ip || '').trim();
		return isRoutablePublicIp(raw) ? raw : null;
	}
	const line = cand.candidate;
	if (typeof line !== 'string' || !line.includes(' typ srflx')) {
		return null;
	}
	// SDP format: candidate:<foundation> <component> <proto> <prio> <ip> <port> typ srflx ...
	const parts = line.trim().split(/\s+/);
	if (parts.length < 8 || parts[6] !== 'typ' || parts[7] !== 'srflx') {
		return null;
	}
	const ip = parts[4];
	return isRoutablePublicIp(ip) ? ip : null;
}

/**
 * Classifies the selected WebRTC candidate pair as `LOCAL LAN` when both peers
 * are direct host endpoints OR share the same public NAT IP over a non-relay
 * candidate pair (recovering iOS Safari mDNS `.local` -> `prflx`/`srflx` hairpins).
 */
export function classifyIceRoute(params: {
	localType?: string;
	remoteType?: string;
	samePublicNat: boolean;
}): Extract<ActiveRoute, 'LOCAL LAN' | 'P2P DIRECT'> {
	if (
		typeof window !== 'undefined' &&
		new URLSearchParams(window.location.search).get('benchRoute') === 'p2p'
	) {
		return 'P2P DIRECT';
	}
	const { localType, remoteType, samePublicNat } = params;
	if (localType === 'host' && remoteType === 'host') {
		return 'LOCAL LAN';
	}
	if (
		samePublicNat &&
		Boolean(localType) &&
		Boolean(remoteType) &&
		localType !== 'relay' &&
		remoteType !== 'relay'
	) {
		return 'LOCAL LAN';
	}
	return 'P2P DIRECT';
}

