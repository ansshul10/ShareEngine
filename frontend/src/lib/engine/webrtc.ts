import { getIceConfigUrl } from '#lib/config.ts';
import type { ChunkTransport } from '#lib/engine/chunker.ts';
import {
	extractDtlsFingerprint,
	signDtlsBindProof,
	verifyDtlsBindProof
} from '#lib/engine/crypto.ts';
import {
	classifyIceRoute,
	extractSrflxIp,
	type IceCandidateLike
} from '#lib/engine/lanDetect.ts';
import type { ActiveRoute } from '#lib/stores/room.svelte.ts';

const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
	{ urls: 'stun:stun.l.google.com:19302' },
	{ urls: 'stun:stun.cloudflare.com:3478' }
];

const CHANNELS_PER_PC = 2; // 2 unordered channels per PC across parallel UDP/DTLS/SCTP associations
const MAX_LAN_POOL_SIZE = 3;
const WAN_CHANNEL_BUFFER_LOW_THRESHOLD = 512 * 1024; // 512 KB native wakeup on WAN/P2P
// 1.5 MB per-channel threshold on 3.5 MB/channel keeps continuous C++ onbufferedamountlow wakeups (~2 MB drain)
const LAN_CHANNEL_BUFFER_LOW_THRESHOLD = 1536 * 1024;
const WAN_PC_SLOT_MAX_BUFFERED = 5 * 1024 * 1024;
const WAN_PC_SLOT_HEADROOM_CAP = 5 * 1024 * 1024;
const LAN_PC_SLOT_MAX_BUFFERED = 6 * 1024 * 1024;
const LAN_PC_SLOT_HEADROOM_CAP = 7 * 1024 * 1024; // Proven v2.3.2 headroom cap across 3 PCs (21 MB Desktop / 14 MB Mobile)
const LAN_STATS_POLL_MS = 500;
const LAN_CHUNK_LADDER = [128 * 1024, 192 * 1024, 240 * 1024] as const;
const DTLS_BIND_PREFIX = '__se_dtls_bind:';

let cachedIceServers: RTCIceServer[] | null = null;
let cachedIceExpiresAt = 0;

export interface PeerCapabilities {
	proto: number;
	dtlsNative: boolean;
	maxPcs: number;
	sab: boolean;
}

export interface LanStatsTelemetry {
	dtlsCipher: string;
	networkType: string;
	activePcs: number;
	chunkBytes: number;
	rttMs: number;
	packetsDiscarded: number;
	intervalPacketsDiscarded?: number;
	throughputBps: number;
	totalBufferedBytes: number;
	totalHeadroomBytes: number;
	maxSlotBufferedBytes: number;
	minSlotBufferedBytes: number;
	slotDebugSummary?: string;
}

function detectEnvironment(): { isMobile: boolean; isSafari: boolean; cores: number } {
	if (typeof navigator === 'undefined') {
		return { isMobile: false, isSafari: false, cores: 4 };
	}
	const ua = navigator.userAgent;
	const isMobile =
		/Android|iPhone|iPad|iPod|Mobile/i.test(ua) ||
		(typeof window !== 'undefined' && window.innerWidth <= 767);
	const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|FxiOS|Edg/i.test(ua);
	const cores = navigator.hardwareConcurrency || 4;
	return { isMobile, isSafari, cores };
}

export function getLocalDeviceCapabilities(): PeerCapabilities {
	const { isMobile, isSafari } = detectEnvironment();
	const maxPcs = isMobile || isSafari ? 2 : 3;
	const sab =
		typeof self !== 'undefined' &&
		Boolean((self as { crossOriginIsolated?: boolean }).crossOriginIsolated);
	return {
		proto: 3,
		dtlsNative: true,
		maxPcs,
		sab
	};
}

/**
 * Fixed proven parallel RTCPeerConnection pool (3 PCs / 6 channels on Desktop, 2 on Mobile/Safari);
 * avoids mid-handshake expansion races and Wi-Fi CSMA/CA collision stalls.
 */
export function getRecommendedWebRtcPoolSize(): number {
	const { isMobile, isSafari } = detectEnvironment();
	return isMobile || isSafari ? 2 : 3;
}

/**
 * Identifies non-mDNS virtual/APIPA subnets that should be deprioritized when
 * a valid primary LAN IPv4/IPv6 host candidate is present.
 */
function isVirtualOrLinkLocalCandidate(candidate: RTCIceCandidateInit): boolean {
	const raw = `${(candidate as { address?: string }).address ?? ''} ${candidate.candidate ?? ''}`;
	if (!raw || raw.includes('.local')) return false;
	const ipMatch = raw.match(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}\b/);
	if (!ipMatch) return false;
	const a = Number(ipMatch[1]);
	const b = Number(ipMatch[2]);
	// 169.254.* APIPA link-local, 192.168.56.* VirtualBox host-only
	if (a === 169 && b === 254) return true;
	if (a === 192 && b === 168 && Number(ipMatch[3]) === 56) return true;
	// 172.17-31.* container/WSL bridges (preserve standard RFC1918 192.168.* and 10.*)
	if (a === 172 && b >= 17 && b <= 31) return true;
	return false;
}

/**
 * Fetches dynamic ICE (STUN + optional ephemeral TURN) configuration from GET /api/ice.
 */
export async function fetchIceServers(): Promise<RTCIceServer[]> {
	const now = Date.now();
	if (cachedIceServers && now < cachedIceExpiresAt) {
		return cachedIceServers;
	}

	try {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 2000);
		const res = await fetch(getIceConfigUrl(), { signal: controller.signal });
		clearTimeout(timer);
		if (!res.ok) {
			return DEFAULT_STUN_SERVERS;
		}
		const payload = (await res.json()) as {
			iceServers?: RTCIceServer[];
		};
		if (Array.isArray(payload.iceServers) && payload.iceServers.length > 0) {
			cachedIceServers = payload.iceServers;
			cachedIceExpiresAt = now + 60_000;
			return payload.iceServers;
		}
	} catch {
		// Fall back seamlessly to public STUN
	}

	return DEFAULT_STUN_SERVERS;
}

export interface WebRtcCallbacks {
	sendSignal: (msg: Record<string, unknown>) => void;
	onRouteDetected?: (route: 'LOCAL LAN' | 'P2P DIRECT') => void;
	onBinaryChunk?: (buffer: ArrayBuffer) => void;
	onControlText?: (text: string) => void;
	onDisconnect?: () => void;
	onDtlsSlotVerified?: (pcIndex: number, allOpenVerified: boolean) => void;
	onStatsTelemetry?: (stats: LanStatsTelemetry) => void;
}

interface PeerSlot {
	pcIndex: number;
	pc: RTCPeerConnection;
	channels: RTCDataChannel[];
	pendingCandidates: RTCIceCandidateInit[];
	deferredVirtualCandidates: RTCIceCandidateInit[];
	virtualFlushTimer: ReturnType<typeof setTimeout> | null;
	hasPrimaryLanCandidate: boolean;
	remoteDescSet: boolean;
	failed: boolean;
	localFingerprint: string;
	remoteFingerprint: string;
	dtlsBound: boolean;
	proofSent: boolean;
	pendingProofJson: string | null;
	networkType: string;
	openedAtMs: number;
}

export class WebRtcTransport implements ChunkTransport {
	private peers = new Map<number, PeerSlot>();
	private cursor = 0;
	private detectedRoute: 'LOCAL LAN' | 'P2P DIRECT' = 'P2P DIRECT';
	private closed = false;
	private everOpened = false;
	private openWaiters: (() => void)[] = [];
	private poolSettleWaiters: (() => void)[] = [];
	private bufferLowListener: (() => void) | null = null;
	private callbacks: WebRtcCallbacks;
	private role: 'sender' | 'receiver';
	private iceServers: RTCIceServer[];
	private poolSize: number;
	private maxLanPoolSize: number;
	private statsTimer: ReturnType<typeof setInterval> | null = null;
	private recommendedChunkBytes = 240 * 1024;
	private lastStatsBytesSent = 0;
	private lastStatsAt = 0;
	private emaThroughputBps = 0;
	private cleanRttStreak = 0;
	private stepDownCooldown = 0;
	private prevPacketsDiscarded = 0;
	private dtlsAuthKey: CryptoKey | null = null;
	private requireDtlsBound = false;
	private localSrflxIps = new Set<string>();
	private remoteSrflxIps = new Set<string>();

	constructor(
		role: 'sender' | 'receiver',
		callbacks: WebRtcCallbacks,
		iceServers: RTCIceServer[] = cachedIceServers ?? DEFAULT_STUN_SERVERS,
		poolSize = 2,
		maxLanPoolSize = getLocalDeviceCapabilities().maxPcs
	) {
		this.role = role;
		this.callbacks = callbacks;
		this.iceServers = iceServers;
		this.maxLanPoolSize = Math.max(1, Math.min(MAX_LAN_POOL_SIZE, Math.floor(maxLanPoolSize)));
		this.poolSize = Math.max(1, Math.min(this.maxLanPoolSize, Math.floor(poolSize)));

		if (role === 'sender') {
			for (let i = 0; i < this.poolSize; i++) {
				this.getOrCreateSlot(i);
			}
		} else {
			this.getOrCreateSlot(0);
		}
	}

	setMaxLanPoolSize(cap: number): void {
		const normalized = Math.max(1, Math.min(MAX_LAN_POOL_SIZE, Math.floor(cap)));
		this.maxLanPoolSize = normalized;
		this.poolSize = Math.min(this.poolSize, normalized);
		for (const [idx, slot] of Array.from(this.peers.entries())) {
			if (idx >= normalized && !this.everOpened && !slot.localFingerprint) {
				this.finalizeSlotTeardown(slot);
				this.peers.delete(idx);
			}
		}
	}

	setDtlsBindAuthKey(key: CryptoKey | null): void {
		this.dtlsAuthKey = key;
		if (!key) return;
		for (const slot of this.peers.values()) {
			if (slot.failed) continue;
			if (slot.channels.some((c) => c.readyState === 'open')) {
				void this.trySendDtlsBindProof(slot);
			}
			if (slot.pendingProofJson && !slot.dtlsBound) {
				const raw = slot.pendingProofJson;
				slot.pendingProofJson = null;
				void this.handleIncomingDtlsBindProof(slot, raw);
			}
		}
	}

	setRequireDtlsBound(required: boolean): void {
		this.requireDtlsBound = required;
	}

	areOpenSlotsDtlsBound(): boolean {
		let boundCount = 0;
		const now = Date.now();
		for (const slot of this.peers.values()) {
			if (slot.failed) continue;
			if (slot.channels.some((c) => c.readyState === 'open')) {
				if (slot.dtlsBound) {
					boundCount++;
				} else if (slot.openedAtMs > 0 && now - slot.openedAtMs >= 250) {
					return false;
				}
			}
		}
		return boundCount > 0;
	}

	async waitForDtlsBinding(timeoutMs = 1500): Promise<boolean> {
		if (this.closed || !this.dtlsAuthKey) return false;
		if (this.areOpenSlotsDtlsBound()) return true;
		const deadline = performance.now() + timeoutMs;
		while (!this.closed && performance.now() < deadline) {
			if (this.areOpenSlotsDtlsBound()) return true;
			await new Promise((r) => setTimeout(r, 15));
		}
		return this.areOpenSlotsDtlsBound();
	}

	private getOrCreateSlot(pcIndex: number): PeerSlot {
		const normalizedIdx = Math.max(0, Math.min(MAX_LAN_POOL_SIZE - 1, Math.floor(pcIndex)));
		const existing = this.peers.get(normalizedIdx);
		if (existing) {
			return existing;
		}

		const pc = new RTCPeerConnection({ iceServers: this.iceServers });
		const slot: PeerSlot = {
			pcIndex: normalizedIdx,
			pc,
			channels: [],
			pendingCandidates: [],
			deferredVirtualCandidates: [],
			virtualFlushTimer: null,
			hasPrimaryLanCandidate: false,
			remoteDescSet: false,
			failed: false,
			localFingerprint: '',
			remoteFingerprint: '',
			dtlsBound: false,
			proofSent: false,
			pendingProofJson: null,
			networkType: 'unknown',
			openedAtMs: 0
		};
		this.peers.set(normalizedIdx, slot);

		pc.onicecandidate = (event) => {
			if (!event.candidate || this.closed || slot.failed) return;
			const candJson = event.candidate.toJSON();
			const localSrflx = extractSrflxIp(candJson as IceCandidateLike);
			if (localSrflx) {
				this.localSrflxIps.add(localSrflx);
			}
			if (isVirtualOrLinkLocalCandidate(candJson)) {
				if (slot.hasPrimaryLanCandidate) {
					return;
				}
				slot.deferredVirtualCandidates.push(candJson);
				if (!slot.virtualFlushTimer) {
					slot.virtualFlushTimer = setTimeout(() => {
						slot.virtualFlushTimer = null;
						if (this.closed || slot.failed || slot.hasPrimaryLanCandidate) {
							slot.deferredVirtualCandidates = [];
							return;
						}
						for (const deferred of slot.deferredVirtualCandidates.splice(0)) {
							this.callbacks.sendSignal({
								type: 'ice_candidate',
								pcIndex: normalizedIdx,
								candidate: deferred
							});
						}
					}, 300);
				}
				return;
			}

			slot.hasPrimaryLanCandidate = true;
			if (slot.virtualFlushTimer) {
				clearTimeout(slot.virtualFlushTimer);
				slot.virtualFlushTimer = null;
				slot.deferredVirtualCandidates = [];
			}
			this.callbacks.sendSignal({
				type: 'ice_candidate',
				pcIndex: normalizedIdx,
				candidate: candJson
			});
		};

		pc.onconnectionstatechange = () => {
			if (this.closed || slot.failed) return;
			const state = pc.connectionState;
			if (state === 'connected') {
				void this.inspectSelectedRoute(pc);
			} else if (state === 'failed' || state === 'closed') {
				this.markSlotFailed(slot, true);
			} else if (state === 'disconnected') {
				setTimeout(() => {
					if (this.closed || slot.failed) return;
					if (pc.connectionState === 'disconnected') {
						this.markSlotFailed(slot, false);
					} else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
						this.markSlotFailed(slot, true);
					}
				}, 1200);
			}
		};

		pc.oniceconnectionstatechange = () => {
			if (this.closed || slot.failed) return;
			if (pc.iceConnectionState === 'failed') {
				this.markSlotFailed(slot, true);
			}
		};

		if (this.role === 'sender') {
			for (let i = 0; i < CHANNELS_PER_PC; i++) {
				// Reliable unordered SCTP channels across independent UDP/DTLS associations
				const dc = pc.createDataChannel(`shareengine-${normalizedIdx}-${i}`, { ordered: false });
				this.bindDataChannel(slot, dc);
			}
		} else {
			pc.ondatachannel = (event) => {
				this.bindDataChannel(slot, event.channel);
			};
		}

		return slot;
	}

	private finalizeSlotTeardown(slot: PeerSlot): void {
		for (const dc of slot.channels) {
			dc.onopen = null;
			dc.onmessage = null;
			dc.onbufferedamountlow = null;
			dc.onclose = null;
			try {
				dc.close();
			} catch {
				// ignore
			}
		}
		slot.channels = [];
		try {
			slot.pc.close();
		} catch {
			// ignore
		}
	}

	private markSlotFailed(slot: PeerSlot, fatal = false): void {
		if (slot.failed || this.closed) return;
		slot.failed = true;
		if (slot.virtualFlushTimer) {
			clearTimeout(slot.virtualFlushTimer);
			slot.virtualFlushTimer = null;
		}
		slot.deferredVirtualCandidates = [];

		const pcFatal =
			fatal ||
			slot.pc.connectionState === 'failed' ||
			slot.pc.connectionState === 'closed';
		const hasBufferedData = slot.channels.some(
			(dc) => dc.readyState === 'open' && dc.bufferedAmount > 0
		);

		if (!pcFatal && hasBufferedData) {
			// Allow already-queued in-flight chunks to finish draining before closing DataChannels
			const deadline = performance.now() + 3000;
			const drainAndClose = () => {
				if (this.closed) return;
				const stillOpenAndBuffered = slot.channels.some(
					(dc) => dc.readyState === 'open' && dc.bufferedAmount > 0
				);
				if (
					!stillOpenAndBuffered ||
					slot.pc.connectionState === 'failed' ||
					slot.pc.connectionState === 'closed' ||
					performance.now() >= deadline
				) {
					this.finalizeSlotTeardown(slot);
					return;
				}
				setTimeout(drainAndClose, 25);
			};
			setTimeout(drainAndClose, 25);
		} else {
			this.finalizeSlotTeardown(slot);
		}

		const hasRemainingHealthy = Array.from(this.peers.values()).some((s) => !s.failed);
		if (
			!hasRemainingHealthy ||
			(this.everOpened && this.getOpenChannels().length === 0 && !hasRemainingHealthy)
		) {
			this.callbacks.onDisconnect?.();
		}
	}

	private getChannelLowThreshold(): number {
		return this.detectedRoute === 'LOCAL LAN'
			? LAN_CHANNEL_BUFFER_LOW_THRESHOLD
			: WAN_CHANNEL_BUFFER_LOW_THRESHOLD;
	}

	private getSlotMaxBuffered(): number {
		return this.detectedRoute === 'LOCAL LAN'
			? LAN_PC_SLOT_MAX_BUFFERED
			: WAN_PC_SLOT_MAX_BUFFERED;
	}

	getPerSlotHeadroomCap(): number {
		return this.detectedRoute === 'LOCAL LAN'
			? LAN_PC_SLOT_HEADROOM_CAP
			: WAN_PC_SLOT_HEADROOM_CAP;
	}

	private applyChannelLowThresholds(): void {
		const threshold = this.getChannelLowThreshold();
		for (const slot of this.peers.values()) {
			if (slot.failed) continue;
			for (const dc of slot.channels) {
				try {
					dc.bufferedAmountLowThreshold = threshold;
				} catch {
					// Ignore on environments with read-only threshold
				}
			}
		}
	}

	private getSlotBufferedAmount(slot: PeerSlot): number {
		let total = 0;
		for (const dc of slot.channels) {
			if (dc.readyState === 'open') {
				total += dc.bufferedAmount;
			}
		}
		return total;
	}

	private hasAllPoolSlotsOpen(): boolean {
		let openSlots = 0;
		for (const slot of this.peers.values()) {
			if (slot.failed) continue;
			if (slot.channels.some((c) => c.readyState === 'open')) {
				openSlots++;
			}
		}
		return openSlots >= this.poolSize;
	}

	private async trySendDtlsBindProof(slot: PeerSlot): Promise<void> {
		if (this.closed || slot.failed || slot.proofSent || !this.dtlsAuthKey) return;
		if (!slot.localFingerprint || !slot.remoteFingerprint) return;
		const openChannel = slot.channels.find((dc) => dc.readyState === 'open');
		if (!openChannel) return;

		slot.proofSent = true;
		const fpSender = this.role === 'sender' ? slot.localFingerprint : slot.remoteFingerprint;
		const fpReceiver = this.role === 'sender' ? slot.remoteFingerprint : slot.localFingerprint;
		try {
			const mac = await signDtlsBindProof(this.dtlsAuthKey, slot.pcIndex, fpSender, fpReceiver);
			if (this.closed || slot.failed || openChannel.readyState !== 'open') return;
			openChannel.send(
				DTLS_BIND_PREFIX +
					JSON.stringify({
						pcIndex: slot.pcIndex,
						fpSender,
						fpReceiver,
						mac
					})
			);
		} catch {
			slot.proofSent = false;
		}
	}

	private async handleIncomingDtlsBindProof(slot: PeerSlot, rawJson: string): Promise<void> {
		if (this.closed || slot.failed) return;
		if (!this.dtlsAuthKey || !slot.localFingerprint || !slot.remoteFingerprint) {
			slot.pendingProofJson = rawJson;
			return;
		}
		try {
			const payload = JSON.parse(rawJson) as {
				pcIndex?: number;
				fpSender?: string;
				fpReceiver?: string;
				mac?: string;
			};
			if (payload.pcIndex !== slot.pcIndex || !payload.mac) return;
			const expectedSender =
				this.role === 'sender' ? slot.localFingerprint : slot.remoteFingerprint;
			const expectedReceiver =
				this.role === 'sender' ? slot.remoteFingerprint : slot.localFingerprint;
			if (payload.fpSender !== expectedSender || payload.fpReceiver !== expectedReceiver) {
				this.markSlotFailed(slot, true);
				return;
			}
			const ok = await verifyDtlsBindProof(
				this.dtlsAuthKey,
				slot.pcIndex,
				expectedSender,
				expectedReceiver,
				payload.mac
			);
			if (!ok) {
				this.markSlotFailed(slot, true);
				return;
			}
			slot.dtlsBound = true;
			this.callbacks.onDtlsSlotVerified?.(slot.pcIndex, this.areOpenSlotsDtlsBound());
		} catch {
			// Ignore malformed proof frame
		}
	}

	private hasMatchingPublicNatIp(): boolean {
		for (const ip of this.localSrflxIps) {
			if (this.remoteSrflxIps.has(ip)) return true;
		}
		return false;
	}

	private startStatsPoller(): void {
		if (this.closed || this.statsTimer) {
			return;
		}
		this.lastStatsAt = performance.now();
		this.lastStatsBytesSent = 0;
		this.statsTimer = setInterval(() => {
			void this.sampleStats();
		}, LAN_STATS_POLL_MS);
	}

	async verifyLanFastPathReady(): Promise<boolean> {
		if (this.closed) return false;
		if (this.detectedRoute !== 'LOCAL LAN') {
			const inspectPromises: Promise<void>[] = [];
			for (const slot of this.peers.values()) {
				if (!slot.failed && slot.channels.some((c) => c.readyState === 'open')) {
					inspectPromises.push(this.inspectSelectedRoute(slot.pc));
				}
			}
			if (inspectPromises.length > 0) {
				await Promise.all(inspectPromises);
			}
		}
		if (this.detectedRoute !== 'LOCAL LAN') return false;
		return this.waitForDtlsBinding(1200);
	}

	private stopStatsPoller(): void {
		if (this.statsTimer) {
			clearInterval(this.statsTimer);
			this.statsTimer = null;
		}
	}

	private async sampleStats(): Promise<void> {
		if (this.closed) {
			return;
		}
		try {
			const activeSlots = Array.from(this.peers.values()).filter(
				(s) => !s.failed && s.channels.some((c) => c.readyState === 'open')
			);
			if (activeSlots.length === 0) return;

			const reports = await Promise.all(activeSlots.map((s) => s.pc.getStats()));
			let totalBytesSent = 0;
			let maxRttSec = 0;
			let packetsDiscarded = 0;
			let dtlsCipher = '';
			const netTypes = new Set<string>();
			let maxSlotBuf = 0;
			let minSlotBuf = Number.POSITIVE_INFINITY;
			const slotDebugParts: string[] = [];

			for (let idx = 0; idx < activeSlots.length; idx++) {
				const slot = activeSlots[idx];
				const stats = reports[idx];
				let selectedPair: Record<string, unknown> | null = null;
				let dcBytes = 0;

				stats.forEach((report) => {
					if (report.type === 'transport') {
						const t = report as unknown as {
							selectedCandidatePairId?: string;
							dtlsCipher?: string;
						};
						if (!dtlsCipher && typeof t.dtlsCipher === 'string') {
							dtlsCipher = t.dtlsCipher;
						}
						if (t.selectedCandidatePairId) {
							const pair = stats.get(t.selectedCandidatePairId) as
								| Record<string, unknown>
								| undefined;
							if (pair) selectedPair = pair;
						}
					} else if (report.type === 'data-channel') {
						const val =
							this.role === 'sender'
								? (report as { bytesSent?: number }).bytesSent
								: (report as { bytesReceived?: number }).bytesReceived;
						if (typeof val === 'number') dcBytes += val;
					}
				});

				if (!selectedPair) {
					stats.forEach((report) => {
						if (
							report.type === 'candidate-pair' &&
							report.state === 'succeeded' &&
							report.nominated
						) {
							selectedPair = report as unknown as Record<string, unknown>;
						}
					});
				}

				if (dcBytes > 0) {
					totalBytesSent += dcBytes;
				} else if (selectedPair && typeof (selectedPair as { bytesSent?: number }).bytesSent === 'number') {
					totalBytesSent += (selectedPair as { bytesSent: number }).bytesSent;
				}

				if (selectedPair) {
					const pairRec = selectedPair as {
						currentRoundTripTime?: number;
						packetsDiscardedOnSend?: number;
						localCandidateId?: string;
					};
					if (
						typeof pairRec.currentRoundTripTime === 'number' &&
						Number.isFinite(pairRec.currentRoundTripTime) &&
						pairRec.currentRoundTripTime > maxRttSec
					) {
						maxRttSec = pairRec.currentRoundTripTime;
					}
					if (typeof pairRec.packetsDiscardedOnSend === 'number') {
						packetsDiscarded += pairRec.packetsDiscardedOnSend;
					}
					if (pairRec.localCandidateId) {
						const localCand = stats.get(pairRec.localCandidateId) as
							| { networkType?: string }
							| undefined;
						if (localCand?.networkType) {
							slot.networkType = localCand.networkType;
							netTypes.add(localCand.networkType);
						}
					}
				}

				const slotBuf = this.getSlotBufferedAmount(slot);
				if (slotBuf > maxSlotBuf) maxSlotBuf = slotBuf;
				if (slotBuf < minSlotBuf) minSlotBuf = slotBuf;
				const p = selectedPair as { localCandidateId?: string; remoteCandidateId?: string; currentRoundTripTime?: number; packetsDiscardedOnSend?: number } | null;
				const lc = p?.localCandidateId ? (stats.get(p.localCandidateId) as { candidateType?: string; address?: string } | undefined) : undefined;
				const rc = p?.remoteCandidateId ? (stats.get(p.remoteCandidateId) as { candidateType?: string; address?: string } | undefined) : undefined;
				slotDebugParts.push(
					`pc${slot.pcIndex}[bound=${slot.dtlsBound ? 1 : 0},buf=${Math.round(slotBuf / 1024)}K,sent=${Math.round(dcBytes / 1024)}K,rtt=${Math.round((p?.currentRoundTripTime ?? 0) * 1000)},disc=${p?.packetsDiscardedOnSend ?? 0},${lc?.candidateType ?? '?'}:${lc?.address ?? '?'}->${rc?.candidateType ?? '?'}]`
				);
			}

			const now = performance.now();
			const dtSec = (now - this.lastStatsAt) / 1000;
			const deltaBytes =
				this.lastStatsBytesSent > 0 && totalBytesSent >= this.lastStatsBytesSent
					? totalBytesSent - this.lastStatsBytesSent
					: 0;
			this.lastStatsBytesSent = totalBytesSent;
			this.lastStatsAt = now;

			const intervalBps = dtSec >= 0.2 ? deltaBytes / dtSec : 0;
			const totalBuffered = this.getBufferedAmount();
			const totalHeadroom = this.getAvailableHeadroomBytes();
			const deltaDiscarded = Math.max(0, packetsDiscarded - this.prevPacketsDiscarded);
			this.prevPacketsDiscarded = packetsDiscarded;

			this.callbacks.onStatsTelemetry?.({
				dtlsCipher: dtlsCipher || 'DTLS-AES-GCM',
				networkType:
					netTypes.size > 0
						? Array.from(netTypes).join('+').toUpperCase()
						: this.detectedRoute === 'LOCAL LAN'
							? 'LAN HOST'
							: 'P2P ICE',
				activePcs: activeSlots.length,
				chunkBytes: this.getRecommendedChunkBytes(),
				rttMs: Math.round(maxRttSec * 1000 * 10) / 10,
				packetsDiscarded,
				intervalPacketsDiscarded: deltaDiscarded,
				throughputBps: intervalBps,
				totalBufferedBytes: totalBuffered,
				totalHeadroomBytes: totalHeadroom,
				maxSlotBufferedBytes: maxSlotBuf,
				minSlotBufferedBytes: Number.isFinite(minSlotBuf) ? minSlotBuf : 0,
				slotDebugSummary: slotDebugParts.join(' ')
			});

			if (this.detectedRoute !== 'LOCAL LAN' || this.role !== 'sender' || dtSec < 0.2 || deltaBytes === 0) {
				return;
			}
			if (this.stepDownCooldown > 0) this.stepDownCooldown--;

			const currentIdx = LAN_CHUNK_LADDER.indexOf(
				this.recommendedChunkBytes as (typeof LAN_CHUNK_LADDER)[number]
			);
			const ladderIdx = currentIdx >= 0 ? currentIdx : LAN_CHUNK_LADDER.length - 1;
			let nextChunkBytes = this.recommendedChunkBytes;

			const throughputDropped =
				this.emaThroughputBps > 20 * 1024 * 1024 &&
				totalBuffered >= 8 * 1024 * 1024 &&
				intervalBps > 2 * 1024 * 1024 &&
				intervalBps < this.emaThroughputBps * 0.45;

			if ((maxRttSec > 0.045 || throughputDropped || deltaDiscarded > 5) && this.stepDownCooldown === 0) {
				this.cleanRttStreak = 0;
				if (ladderIdx > 0) {
					nextChunkBytes = LAN_CHUNK_LADDER[ladderIdx - 1];
					this.stepDownCooldown = 1;
				}
			} else if (maxRttSec >= 0 && maxRttSec < 0.030 && !throughputDropped && deltaDiscarded <= 5) {
				this.cleanRttStreak++;
				if (this.cleanRttStreak >= 2 && ladderIdx < LAN_CHUNK_LADDER.length - 1) {
					nextChunkBytes = LAN_CHUNK_LADDER[ladderIdx + 1];
					this.cleanRttStreak = 0;
				}
			} else if (maxRttSec >= 0.030) {
				this.cleanRttStreak = 0;
			}

			this.emaThroughputBps =
				this.emaThroughputBps === 0
					? intervalBps
					: this.emaThroughputBps * 0.65 + intervalBps * 0.35;

			if (nextChunkBytes !== this.recommendedChunkBytes) {
				this.recommendedChunkBytes = nextChunkBytes;
				this.bufferLowListener?.();
			}
		} catch {
			// Ignore transient stats read error
		}
	}

	private bindDataChannel(slot: PeerSlot, dc: RTCDataChannel): void {
		dc.binaryType = 'arraybuffer';
		try {
			dc.bufferedAmountLowThreshold = this.getChannelLowThreshold();
		} catch {
			// Ignore on environments with read-only threshold
		}
		dc.onbufferedamountlow = () => {
			if (!this.closed) {
				this.bufferLowListener?.();
			}
		};
		slot.channels.push(dc);

		dc.onopen = () => {
			this.everOpened = true;
			if (slot.openedAtMs === 0) {
				slot.openedAtMs = Date.now();
			}
			void this.inspectSelectedRoute(slot.pc);
			void this.trySendDtlsBindProof(slot);
			for (const resolve of this.openWaiters.splice(0)) {
				resolve();
			}
			if (this.hasAllPoolSlotsOpen()) {
				for (const resolve of this.poolSettleWaiters.splice(0)) {
					resolve();
				}
			}
			if (!this.closed) {
				this.bufferLowListener?.();
			}
		};

		dc.onmessage = (event) => {
			if (this.closed) return;
			if (event.data instanceof ArrayBuffer) {
				this.callbacks.onBinaryChunk?.(event.data);
			} else if (typeof event.data === 'string') {
				if (event.data.startsWith(DTLS_BIND_PREFIX)) {
					void this.handleIncomingDtlsBindProof(slot, event.data.slice(DTLS_BIND_PREFIX.length));
					return;
				}
				this.callbacks.onControlText?.(event.data);
			} else if (event.data instanceof Blob) {
				void event.data.arrayBuffer().then((buf) => {
					if (!this.closed) this.callbacks.onBinaryChunk?.(buf);
				});
			}
		};

		dc.onclose = () => {
			if (this.closed || slot.failed) return;
			const openOnSlot = slot.channels.some((c) => c.readyState === 'open');
			if (!openOnSlot && slot.pc.connectionState !== 'new' && slot.pc.connectionState !== 'connecting') {
				this.markSlotFailed(slot);
			}
		};
	}

	private async startOfferForSlot(slot: PeerSlot): Promise<void> {
		if (this.closed || slot.failed) return;
		const offer = await slot.pc.createOffer();
		await slot.pc.setLocalDescription(offer);
		const sdp = slot.pc.localDescription?.sdp;
		if (sdp && !this.closed && !slot.failed) {
			slot.localFingerprint = extractDtlsFingerprint(sdp);
			this.callbacks.sendSignal({
				type: 'webrtc_offer',
				pcIndex: slot.pcIndex,
				sdp
			});
		}
	}

	async startOffer(): Promise<void> {
		if (this.role !== 'sender' || this.closed) return;
		const limit = Math.min(this.poolSize, this.maxLanPoolSize);
		const activeSlots = Array.from(this.peers.values())
			.filter((s) => s.pcIndex < limit && !s.failed)
			.sort((a, b) => a.pcIndex - b.pcIndex);
		await Promise.all(activeSlots.map((slot) => this.startOfferForSlot(slot)));
	}

	async handleOffer(sdp: string, pcIndex = 0): Promise<void> {
		if (this.role !== 'receiver' || this.closed) return;
		const slot = this.getOrCreateSlot(pcIndex);
		if (slot.failed) return;
		slot.remoteFingerprint = extractDtlsFingerprint(sdp);
		await slot.pc.setRemoteDescription({ type: 'offer', sdp });
		slot.remoteDescSet = true;
		await this.flushCandidates(slot);

		const answer = await slot.pc.createAnswer();
		await slot.pc.setLocalDescription(answer);
		const answerSdp = slot.pc.localDescription?.sdp;
		if (answerSdp && !this.closed) {
			slot.localFingerprint = extractDtlsFingerprint(answerSdp);
			this.callbacks.sendSignal({
				type: 'webrtc_answer',
				pcIndex: slot.pcIndex,
				sdp: answerSdp
			});
			if (slot.channels.some((c) => c.readyState === 'open')) {
				void this.trySendDtlsBindProof(slot);
			}
		}
	}

	async handleAnswer(sdp: string, pcIndex = 0): Promise<void> {
		if (this.role !== 'sender' || this.closed) return;
		const slot = this.peers.get(pcIndex);
		if (!slot || slot.failed) return;
		slot.remoteFingerprint = extractDtlsFingerprint(sdp);
		await slot.pc.setRemoteDescription({ type: 'answer', sdp });
		slot.remoteDescSet = true;
		await this.flushCandidates(slot);
		if (slot.channels.some((c) => c.readyState === 'open')) {
			void this.trySendDtlsBindProof(slot);
		}
		if (slot.pendingProofJson && !slot.dtlsBound) {
			const raw = slot.pendingProofJson;
			slot.pendingProofJson = null;
			void this.handleIncomingDtlsBindProof(slot, raw);
		}
	}

	async addIceCandidate(candidate: RTCIceCandidateInit, pcIndex = 0): Promise<void> {
		if (this.closed) return;
		const remoteSrflx = extractSrflxIp(candidate as IceCandidateLike);
		if (remoteSrflx) {
			this.remoteSrflxIps.add(remoteSrflx);
		}
		const slot = this.role === 'receiver' ? this.getOrCreateSlot(pcIndex) : this.peers.get(pcIndex);
		if (!slot || slot.failed) return;
		if (!slot.remoteDescSet) {
			slot.pendingCandidates.push(candidate);
			return;
		}
		try {
			await slot.pc.addIceCandidate(candidate);
		} catch {
			// Ignore late/incompatible ICE candidates
		}
	}

	private async flushCandidates(slot: PeerSlot): Promise<void> {
		const queued = slot.pendingCandidates.splice(0);
		for (const cand of queued) {
			try {
				await slot.pc.addIceCandidate(cand);
			} catch {
				// Ignore incompatible candidate
			}
		}
	}

	private auditSlotNetworkParity(): void {
		let hasFastNic = false;
		const slots = Array.from(this.peers.values()).filter((s) => !s.failed);
		for (const s of slots) {
			if (s.networkType === 'ethernet' || s.networkType === 'wifi') {
				hasFastNic = true;
				break;
			}
		}
		if (!hasFastNic) return;
		const healthyCount = slots.filter(
			(s) => s.channels.some((c) => c.readyState === 'open') && s.networkType !== 'vpn' && s.networkType !== 'cellular'
		).length;
		if (healthyCount === 0) return;

		for (const s of slots) {
			if (s.networkType === 'vpn' || s.networkType === 'cellular') {
				this.markSlotFailed(s);
			}
		}
	}

	private async inspectSelectedRoute(pc: RTCPeerConnection): Promise<void> {
		if (this.closed) return;
		try {
			const stats = await pc.getStats();
			let selectedPair: Record<string, unknown> | null = null;

			stats.forEach((report) => {
				if (report.type === 'local-candidate') {
					const ip = extractSrflxIp(report as IceCandidateLike);
					if (ip) this.localSrflxIps.add(ip);
				} else if (report.type === 'remote-candidate') {
					const ip = extractSrflxIp(report as IceCandidateLike);
					if (ip) this.remoteSrflxIps.add(ip);
				} else if (report.type === 'transport' && report.selectedCandidatePairId) {
					const pair = stats.get(report.selectedCandidatePairId) as
						| Record<string, unknown>
						| undefined;
					if (pair) selectedPair = pair;
				}
			});

			if (!selectedPair) {
				stats.forEach((report) => {
					if (
						report.type === 'candidate-pair' &&
						report.state === 'succeeded' &&
						report.nominated
					) {
						selectedPair = report as unknown as Record<string, unknown>;
					}
				});
			}

			if (!selectedPair) return;

			const pair = selectedPair as Record<string, unknown>;
			const local = stats.get(pair.localCandidateId as string) as
				| { candidateType?: string; networkType?: string }
				| undefined;
			const remote = stats.get(pair.remoteCandidateId as string) as
				| { candidateType?: string }
				| undefined;

			for (const slot of this.peers.values()) {
				if (slot.pc === pc && local?.networkType) {
					slot.networkType = local.networkType;
				}
			}

			const localType = local?.candidateType;
			const remoteType = remote?.candidateType;
			const nextRoute = classifyIceRoute({
				localType,
				remoteType,
				samePublicNat: this.hasMatchingPublicNatIp()
			});

			if (nextRoute === 'LOCAL LAN') {
				this.auditSlotNetworkParity();
			}

			if (nextRoute !== this.detectedRoute || this.isOpen()) {
				this.detectedRoute = nextRoute;
				this.applyChannelLowThresholds();
				this.startStatsPoller();
				this.callbacks.onRouteDetected?.(nextRoute);
				if (!this.closed) {
					this.bufferLowListener?.();
				}
			}
		} catch {
			// Keep default P2P DIRECT if stats API is unavailable
		}
	}

	async waitUntilOpen(timeoutMs = 5000): Promise<boolean> {
		if (this.closed) return false;
		if (this.getOpenChannels().length === 0) {
			const opened = await new Promise<boolean>((resolve) => {
				const timer = setTimeout(() => resolve(false), timeoutMs);
				this.openWaiters.push(() => {
					clearTimeout(timer);
					resolve(true);
				});
			});

			if (!opened || this.closed) return false;
		}

		// Allow parallel bootstrap PCs up to 250ms to open so channels share load evenly from chunk 0
		if (!this.hasAllPoolSlotsOpen()) {
			await new Promise<void>((resolve) => {
				let done = false;
				const finish = () => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					resolve();
				};
				const timer = setTimeout(finish, 250);
				this.poolSettleWaiters.push(finish);
			});
		}
		if (this.closed) return false;

		const inspectPromises: Promise<void>[] = [];
		for (const slot of this.peers.values()) {
			if (!slot.failed && slot.channels.some((c) => c.readyState === 'open')) {
				inspectPromises.push(this.inspectSelectedRoute(slot.pc));
			}
		}
		if (inspectPromises.length > 0) {
			await Promise.all(inspectPromises);
		} else {
			const first = this.peers.get(0)?.pc;
			if (first) await this.inspectSelectedRoute(first);
		}
		return this.getOpenChannels().length > 0;
	}

	private getOpenChannels(): RTCDataChannel[] {
		const open: RTCDataChannel[] = [];
		for (const slot of this.peers.values()) {
			if (slot.failed) continue;
			for (const dc of slot.channels) {
				if (dc.readyState === 'open') {
					open.push(dc);
				}
			}
		}
		return open;
	}

	send(buffer: ArrayBuffer | ArrayBufferView<ArrayBuffer>): void {
		const healthyChannels: RTCDataChannel[] = [];
		const fallbackChannels: RTCDataChannel[] = [];
		const slotMax = this.getSlotMaxBuffered();

		for (const slot of this.peers.values()) {
			if (slot.failed) continue;
			if (this.requireDtlsBound && !slot.dtlsBound) continue;
			const slotOpen: RTCDataChannel[] = [];
			let slotBuf = 0;
			for (const dc of slot.channels) {
				if (dc.readyState === 'open') {
					slotOpen.push(dc);
					fallbackChannels.push(dc);
					slotBuf += dc.bufferedAmount;
				}
			}
			if (slotOpen.length > 0 && slotBuf < slotMax) {
				for (const dc of slotOpen) healthyChannels.push(dc);
			}
		}

		const candidates = healthyChannels.length > 0 ? healthyChannels : fallbackChannels;
		if (candidates.length === 0) {
			throw new Error('No open verified WebRTC DataChannels.');
		}
		let chosen = candidates[this.cursor % candidates.length];
		for (let i = 1; i < candidates.length; i++) {
			const cand = candidates[(this.cursor + i) % candidates.length];
			if (cand.bufferedAmount < chosen.bufferedAmount) {
				chosen = cand;
			}
		}
		this.cursor++;
		chosen.send(buffer as ArrayBuffer);
	}

	sendControlText(text: string): boolean {
		const open = this.getOpenChannels();
		if (open.length === 0) return false;
		let chosen = open[0];
		for (let i = 1; i < open.length; i++) {
			if (open[i].bufferedAmount < chosen.bufferedAmount) {
				chosen = open[i];
			}
		}
		try {
			chosen.send(text);
			return true;
		} catch {
			return false;
		}
	}

	getAvailableHeadroomBytes(): number {
		let headroom = 0;
		const cap = this.getPerSlotHeadroomCap();
		for (const slot of this.peers.values()) {
			if (slot.failed) continue;
			if (this.requireDtlsBound && !slot.dtlsBound) continue;
			const hasOpen = slot.channels.some((dc) => dc.readyState === 'open');
			if (!hasOpen) continue;
			const slotBuf = this.getSlotBufferedAmount(slot);
			if (slotBuf < cap) {
				headroom += cap - slotBuf;
			}
		}
		return headroom;
	}

	getRecommendedChunkBytes(): number {
		return this.detectedRoute === 'LOCAL LAN'
			? Math.min(this.recommendedChunkBytes, this.getMaxPlainChunkBytes())
			: this.getMaxPlainChunkBytes();
	}

	getPoolCount(): number {
		let count = 0;
		for (const slot of this.peers.values()) {
			if (!slot.failed && (!this.requireDtlsBound || slot.dtlsBound) && slot.channels.some((dc) => dc.readyState === 'open')) {
				count++;
			}
		}
		return count > 0 ? count : this.poolSize;
	}

	getMaxPlainChunkBytes(): number {
		let minSctpMax = 262_144;
		for (const slot of this.peers.values()) {
			if (slot.failed) continue;
			const rawMax = slot.pc.sctp?.maxMessageSize;
			if (typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 16_384) {
				minSctpMax = Math.min(minSctpMax, rawMax);
			}
		}
		// Reserve >=128B headroom for 21B AES-GCM or 13B DTLS-Native header + tag
		return Math.max(16 * 1024, Math.min(minSctpMax - 128, 240 * 1024));
	}

	setBufferLowListener(cb: (() => void) | null): void {
		this.bufferLowListener = cb;
	}

	getBufferedAmount(): number {
		let totalBuffered = 0;
		for (const slot of this.peers.values()) {
			if (slot.failed) continue;
			if (this.requireDtlsBound && !slot.dtlsBound) continue;
			for (const dc of slot.channels) {
				if (dc.readyState === 'open') {
					totalBuffered += dc.bufferedAmount;
				}
			}
		}
		return totalBuffered;
	}

	isOpen(): boolean {
		return !this.closed && this.getOpenChannels().length > 0;
	}

	getActiveRoute(): ActiveRoute {
		return this.detectedRoute;
	}

	close(): void {
		this.closed = true;
		this.stopStatsPoller();
		this.bufferLowListener = null;
		for (const resolve of this.openWaiters.splice(0)) {
			resolve();
		}
		for (const resolve of this.poolSettleWaiters.splice(0)) {
			resolve();
		}
		for (const slot of this.peers.values()) {
			if (slot.virtualFlushTimer) {
				clearTimeout(slot.virtualFlushTimer);
				slot.virtualFlushTimer = null;
			}
			slot.deferredVirtualCandidates = [];
			for (const dc of slot.channels) {
				dc.onopen = null;
				dc.onmessage = null;
				dc.onbufferedamountlow = null;
				dc.onclose = null;
				try {
					dc.close();
				} catch {
					// Ignore close error
				}
			}
			slot.channels = [];
			try {
				slot.pc.close();
			} catch {
				// Ignore close error
			}
		}
		this.peers.clear();
	}
}
