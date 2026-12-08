/**
 * Pure device-identity formatting helpers for Nearby LAN discovery.
 * Maps any legacy browser-tagged server names (e.g. `CHROME-WIN-42`)
 * deterministically to unique hardware callsigns (`FALCON · WINDOWS`),
 * while preserving native server-assigned callsigns verbatim.
 */

export const NEARBY_CALLSIGNS = [
	'APEX',
	'ATLAS',
	'BOLT',
	'CIPHER',
	'COBALT',
	'COMET',
	'DELTA',
	'DRIFT',
	'ECHO',
	'EMBER',
	'FALCON',
	'FLUX',
	'HORIZON',
	'IGNITE',
	'ION',
	'KINETIC',
	'LYNX',
	'MERCURY',
	'METEOR',
	'NEBULA',
	'NEXUS',
	'NITRO',
	'NOVA',
	'ORBIT',
	'ORION',
	'PHANTOM',
	'PRISM',
	'PULSE',
	'QUARTZ',
	'RAPTOR',
	'SIGNAL',
	'SPARK',
	'STRIDE',
	'TITAN',
	'VECTOR',
	'VORTEX'
] as const;

const LEGACY_DEVICE_NAME_RE = /^(CHROME|SAFARI|FIREFOX|EDGE|DEVICE)-([A-Z0-9]+)-(\d+)$/;

const LEGACY_OS_LABELS: Record<string, string> = {
	WIN: 'WINDOWS',
	IOS: 'IPHONE',
	ANDROID: 'ANDROID',
	MAC: 'MAC',
	LINUX: 'LINUX',
	WEB: 'DEVICE'
};

export interface RawPeerIdentity {
	peer_id: string;
	device_name: string;
}

function fnv1a32(input: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

function mapLegacyPlatform(osCode: string): string {
	return LEGACY_OS_LABELS[osCode] ?? osCode;
}

/**
 * Resolves consistent, group-unique display names across all peers in a room.
 * Preserves modern `CALLSIGN · PLATFORM` names sent by v3+ backends and upgrades
 * legacy `BROWSER-OS-NN` names deterministically across every client in the group.
 */
export function resolveNearbyDisplayNames(
	entries: readonly RawPeerIdentity[]
): Map<string, string> {
	const result = new Map<string, string>();
	const usedHeads = new Set<string>();
	const legacyEntries: { peerId: string; platform: string }[] = [];

	for (const entry of entries) {
		const raw = (entry.device_name || '').trim();
		const match = LEGACY_DEVICE_NAME_RE.exec(raw);
		if (!match) {
			const clean = raw || 'DEVICE';
			result.set(entry.peer_id, clean);
			const head = clean.split(' · ')[0]?.trim();
			if (head) usedHeads.add(head);
			continue;
		}
		legacyEntries.push({
			peerId: entry.peer_id,
			platform: mapLegacyPlatform(match[2])
		});
	}

	// Deterministic lexical order guarantees every peer assigns identical names.
	legacyEntries.sort((a, b) => a.peerId.localeCompare(b.peerId));
	const total = NEARBY_CALLSIGNS.length;

	for (const entry of legacyEntries) {
		const startIdx = fnv1a32(entry.peerId) % total;
		let head: string | null = null;
		for (let offset = 0; offset < total; offset++) {
			const candidate = NEARBY_CALLSIGNS[(startIdx + offset) % total];
			if (!usedHeads.has(candidate)) {
				head = candidate;
				break;
			}
		}
		if (!head) {
			const base = NEARBY_CALLSIGNS[startIdx];
			let suffix = 2;
			while (usedHeads.has(`${base} #${suffix}`)) {
				suffix += 1;
			}
			head = `${base} #${suffix}`;
		}
		usedHeads.add(head);
		result.set(entry.peerId, `${head} · ${entry.platform}`);
	}

	return result;
}

