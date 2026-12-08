import { getIceConfigUrl } from '#lib/config.ts';
import type { ChunkTransport } from '#lib/engine/chunker.ts';
import type { ActiveRoute } from '#lib/stores/room.svelte.ts';

const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
	{ urls: 'stun:stun.l.google.com:19302' },
	{ urls: 'stun:stun.cloudflare.com:3478' }
];

const CHANNELS_PER_PC = 2; // 2 unordered channels per PC across 2-3 independent UDP/DTLS/SCTP associations
const WAN_CHANNEL_BUFFER_LOW_THRESHOLD = 512 * 1024; // 512 KB native wakeup on WAN/P2P
const LAN_CHANNEL_BUFFER_LOW_THRESHOLD = 1536 * 1024; // 1.5 MB wakeup threshold on LOCAL LAN
const PC_SLOT_MAX_BUFFERED = 6 * 1024 * 1024; // Per-PC 6 MB isolation ceiling
const PC_SLOT_HEADROOM_CAP = 7 * 1024 * 1024; // Per-PC headroom cap (21 MB across 3 PCs / 14 MB across 2 PCs)
const LAN_STATS_POLL_MS = 600;
const LAN_CHUNK_LADDER = [128 * 1024, 192 * 1024, 240 * 1024] as const;

let cachedIceServers: RTCIceServer[] | null = null;
let cachedIceExpiresAt = 0;

/**
 * Selects safe parallel RTCPeerConnection striping count:
 * - Desktop Chrome/Edge/Firefox: 3 independent PCs (6 SCTP channels across 3 congestion windows)
 * - Mobile & Safari/WebKit: 2 independent PCs (4 SCTP channels, respecting iOS/WebKit socket quotas)
 */
export function getRecommendedWebRtcPoolSize(): number {
	if (typeof navigator === 'undefined') return 2;
	const ua = navigator.userAgent;
	const isMobile =
		/Android|iPhone|iPad|iPod|Mobile/i.test(ua) ||
		(typeof window !== 'undefined' && window.innerWidth <= 767);
	const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|FxiOS|Edg/i.test(ua);
	return isMobile || isSafari ? 2 : 3;
}

/**
 * Fetches dynamic ICE (STUN + optional ephemeral TURN) configuration from GET /api/ice.
 * Falls back cleanly to public STUN if TURN is not configured or the API is offline.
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
}

interface PeerSlot {
	pcIndex: number;
	pc: RTCPeerConnection;
	channels: RTCDataChannel[];
	pendingCandidates: RTCIceCandidateInit[];
	remoteDescSet: boolean;
	failed: boolean;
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
	private statsTimer: ReturnType<typeof setInterval> | null = null;
	private recommendedChunkBytes = 240 * 1024;
	private lastStatsBytesSent = 0;
	private lastStatsAt = 0;
	private emaThroughputBps = 0;
	private cleanRttStreak = 0;
	private stepDownCooldown = 0;

	constructor(
		role: 'sender' | 'receiver',
		callbacks: WebRtcCallbacks,
		iceServers: RTCIceServer[] = cachedIceServers ?? DEFAULT_STUN_SERVERS,
		poolSize = 1
	) {
		this.role = role;
		this.callbacks = callbacks;
		this.iceServers = iceServers;
		this.poolSize = Math.max(1, Math.min(4, Math.floor(poolSize)));

		if (role === 'sender') {
			for (let i = 0; i < this.poolSize; i++) {
				this.getOrCreateSlot(i);
			}
		} else {
			this.getOrCreateSlot(0);
		}
	}

	private getOrCreateSlot(pcIndex: number): PeerSlot {
		const normalizedIdx = Math.max(0, Math.min(3, Math.floor(pcIndex)));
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
			remoteDescSet: false,
			failed: false
		};
		this.peers.set(normalizedIdx, slot);

		pc.onicecandidate = (event) => {
			if (event.candidate && !this.closed && !slot.failed) {
				this.callbacks.sendSignal({
					type: 'ice_candidate',
					pcIndex: normalizedIdx,
					candidate: event.candidate.toJSON()
				});
			}
		};

		pc.onconnectionstatechange = () => {
			if (this.closed || slot.failed) return;
			const state = pc.connectionState;
			if (state === 'connected') {
				void this.inspectSelectedRoute(pc);
			} else if (state === 'failed' || state === 'closed') {
				this.markSlotFailed(slot);
			} else if (state === 'disconnected') {
				// Allow transient Wi-Fi micro-disconnects ~1.2s to self-recover before failing the PC slot
				setTimeout(() => {
					if (this.closed || slot.failed) return;
					if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
						this.markSlotFailed(slot);
					}
				}, 1200);
			}
		};

		pc.oniceconnectionstatechange = () => {
			if (this.closed || slot.failed) return;
			if (pc.iceConnectionState === 'failed') {
				this.markSlotFailed(slot);
			}
		};

		if (this.role === 'sender') {
			for (let i = 0; i < CHANNELS_PER_PC; i++) {
				// Unordered reliable SCTP streams across independent DTLS/UDP sockets eliminate single-cwnd & HOL bottlenecks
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

	private markSlotFailed(slot: PeerSlot): void {
		if (slot.failed || this.closed) return;
		slot.failed = true;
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

		const hasRemainingHealthy = Array.from(this.peers.values()).some((s) => !s.failed);
		if (!hasRemainingHealthy || (this.everOpened && this.getOpenChannels().length === 0 && !hasRemainingHealthy)) {
			this.callbacks.onDisconnect?.();
		}
	}

	private getChannelLowThreshold(): number {
		return this.detectedRoute === 'LOCAL LAN'
			? LAN_CHANNEL_BUFFER_LOW_THRESHOLD
			: WAN_CHANNEL_BUFFER_LOW_THRESHOLD;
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

	private startLanStatsPoller(): void {
		if (this.role !== 'sender' || this.detectedRoute !== 'LOCAL LAN' || this.closed || this.statsTimer) {
			return;
		}
		this.lastStatsAt = performance.now();
		this.lastStatsBytesSent = 0;
		this.statsTimer = setInterval(() => {
			void this.sampleLanStats();
		}, LAN_STATS_POLL_MS);
	}

	private stopLanStatsPoller(): void {
		if (this.statsTimer) {
			clearInterval(this.statsTimer);
			this.statsTimer = null;
		}
	}

	private async sampleLanStats(): Promise<void> {
		if (this.closed || this.detectedRoute !== 'LOCAL LAN' || this.role !== 'sender') {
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

			for (const stats of reports) {
				let selectedPair: Record<string, unknown> | null = null;
				let dcBytes = 0;

				stats.forEach((report) => {
					if (report.type === 'transport' && report.selectedCandidatePairId) {
						const pair = stats.get(report.selectedCandidatePairId) as
							| Record<string, unknown>
							| undefined;
						if (pair) selectedPair = pair;
					} else if (report.type === 'data-channel' && typeof report.bytesSent === 'number') {
						dcBytes += report.bytesSent;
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
					const rtt = (selectedPair as { currentRoundTripTime?: number }).currentRoundTripTime;
					if (typeof rtt === 'number' && Number.isFinite(rtt) && rtt > maxRttSec) {
						maxRttSec = rtt;
					}
				}
			}

			const now = performance.now();
			const dtSec = (now - this.lastStatsAt) / 1000;
			const deltaBytes =
				this.lastStatsBytesSent > 0 && totalBytesSent >= this.lastStatsBytesSent
					? totalBytesSent - this.lastStatsBytesSent
					: 0;
			this.lastStatsBytesSent = totalBytesSent;
			this.lastStatsAt = now;

			if (dtSec < 0.2 || deltaBytes === 0) return;
			const intervalBps = deltaBytes / dtSec;
			const totalBuffered = this.getBufferedAmount();
			if (this.stepDownCooldown > 0) this.stepDownCooldown--;

			const currentIdx = LAN_CHUNK_LADDER.indexOf(
				this.recommendedChunkBytes as (typeof LAN_CHUNK_LADDER)[number]
			);
			const ladderIdx = currentIdx >= 0 ? currentIdx : LAN_CHUNK_LADDER.length - 1;
			let nextChunkBytes = this.recommendedChunkBytes;

			const throughputDropped =
				this.emaThroughputBps > 15 * 1024 * 1024 &&
				totalBuffered >= 6 * 1024 * 1024 &&
				intervalBps > 2 * 1024 * 1024 &&
				intervalBps < this.emaThroughputBps * 0.55;

			if ((maxRttSec > 0.025 || throughputDropped) && this.stepDownCooldown === 0) {
				this.cleanRttStreak = 0;
				if (ladderIdx > 0) {
					nextChunkBytes = LAN_CHUNK_LADDER[ladderIdx - 1];
					this.stepDownCooldown = 1;
				}
			} else if (maxRttSec > 0 && maxRttSec < 0.018 && !throughputDropped) {
				this.cleanRttStreak++;
				if (this.cleanRttStreak >= 2 && ladderIdx < LAN_CHUNK_LADDER.length - 1) {
					nextChunkBytes = LAN_CHUNK_LADDER[ladderIdx + 1];
					this.cleanRttStreak = 0;
				}
			} else if (maxRttSec >= 0.018) {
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
			void this.inspectSelectedRoute(slot.pc);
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

	async startOffer(): Promise<void> {
		if (this.role !== 'sender' || this.closed) return;
		const activeSlots = Array.from(this.peers.values()).sort((a, b) => a.pcIndex - b.pcIndex);
		await Promise.all(
			activeSlots.map(async (slot) => {
				if (this.closed || slot.failed) return;
				const offer = await slot.pc.createOffer();
				await slot.pc.setLocalDescription(offer);
				if (slot.pc.localDescription?.sdp && !this.closed) {
					this.callbacks.sendSignal({
						type: 'webrtc_offer',
						pcIndex: slot.pcIndex,
						sdp: slot.pc.localDescription.sdp
					});
				}
			})
		);
	}

	async handleOffer(sdp: string, pcIndex = 0): Promise<void> {
		if (this.role !== 'receiver' || this.closed) return;
		const slot = this.getOrCreateSlot(pcIndex);
		if (slot.failed) return;
		await slot.pc.setRemoteDescription({ type: 'offer', sdp });
		slot.remoteDescSet = true;
		await this.flushCandidates(slot);

		const answer = await slot.pc.createAnswer();
		await slot.pc.setLocalDescription(answer);
		if (slot.pc.localDescription?.sdp && !this.closed) {
			this.callbacks.sendSignal({
				type: 'webrtc_answer',
				pcIndex: slot.pcIndex,
				sdp: slot.pc.localDescription.sdp
			});
		}
	}

	async handleAnswer(sdp: string, pcIndex = 0): Promise<void> {
		if (this.role !== 'sender' || this.closed) return;
		const slot = this.peers.get(pcIndex);
		if (!slot || slot.failed) return;
		await slot.pc.setRemoteDescription({ type: 'answer', sdp });
		slot.remoteDescSet = true;
		await this.flushCandidates(slot);
	}

	async addIceCandidate(candidate: RTCIceCandidateInit, pcIndex = 0): Promise<void> {
		if (this.closed) return;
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

	private async inspectSelectedRoute(pc: RTCPeerConnection): Promise<void> {
		if (this.closed) return;
		try {
			const stats = await pc.getStats();
			let selectedPair: Record<string, unknown> | null = null;

			stats.forEach((report) => {
				if (report.type === 'transport' && report.selectedCandidatePairId) {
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
				| { candidateType?: string }
				| undefined;
			const remote = stats.get(pair.remoteCandidateId as string) as
				| { candidateType?: string }
				| undefined;

			const localType = local?.candidateType;
			const remoteType = remote?.candidateType;
			const nextRoute: 'LOCAL LAN' | 'P2P DIRECT' =
				localType === 'host' && remoteType === 'host' ? 'LOCAL LAN' : 'P2P DIRECT';

			if (nextRoute !== this.detectedRoute || this.isOpen()) {
				this.detectedRoute = nextRoute;
				this.applyChannelLowThresholds();
				if (nextRoute === 'LOCAL LAN') {
					this.startLanStatsPoller();
				} else {
					this.stopLanStatsPoller();
				}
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

		// Allow parallel PeerConnections up to 300ms to open so pc[0..2] share load evenly from chunk 0
		if (!this.hasAllPoolSlotsOpen()) {
			await new Promise<void>((resolve) => {
				let done = false;
				const finish = () => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					resolve();
				};
				const timer = setTimeout(finish, 300);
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

	send(buffer: ArrayBuffer): void {
		const healthyChannels: RTCDataChannel[] = [];
		const allOpen: RTCDataChannel[] = [];
		for (const slot of this.peers.values()) {
			if (slot.failed) continue;
			const slotOpen: RTCDataChannel[] = [];
			let slotBuf = 0;
			for (const dc of slot.channels) {
				if (dc.readyState === 'open') {
					slotOpen.push(dc);
					allOpen.push(dc);
					slotBuf += dc.bufferedAmount;
				}
			}
			if (slotOpen.length > 0 && slotBuf < PC_SLOT_MAX_BUFFERED) {
				for (const dc of slotOpen) healthyChannels.push(dc);
			}
		}

		const candidates = healthyChannels.length > 0 ? healthyChannels : allOpen;
		if (candidates.length === 0) {
			throw new Error('No open WebRTC DataChannels.');
		}
		let chosen = candidates[this.cursor % candidates.length];
		for (let i = 1; i < candidates.length; i++) {
			const cand = candidates[(this.cursor + i) % candidates.length];
			if (cand.bufferedAmount < chosen.bufferedAmount) {
				chosen = cand;
			}
		}
		this.cursor++;
		chosen.send(buffer);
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
		for (const slot of this.peers.values()) {
			if (slot.failed) continue;
			const hasOpen = slot.channels.some((dc) => dc.readyState === 'open');
			if (!hasOpen) continue;
			const slotBuf = this.getSlotBufferedAmount(slot);
			if (slotBuf < PC_SLOT_HEADROOM_CAP) {
				headroom += PC_SLOT_HEADROOM_CAP - slotBuf;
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
			if (!slot.failed && slot.channels.some((dc) => dc.readyState === 'open')) {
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
		// Reserve >=128B headroom for v2.2 21-byte header + 16-byte GCM tag
		return Math.max(16 * 1024, Math.min(minSctpMax - 128, 240 * 1024));
	}

	setBufferLowListener(cb: (() => void) | null): void {
		this.bufferLowListener = cb;
	}

	getBufferedAmount(): number {
		const open = this.getOpenChannels();
		let totalBuffered = 0;
		for (const dc of open) {
			totalBuffered += dc.bufferedAmount;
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
		this.stopLanStatsPoller();
		this.bufferLowListener = null;
		for (const resolve of this.openWaiters.splice(0)) {
			resolve();
		}
		for (const resolve of this.poolSettleWaiters.splice(0)) {
			resolve();
		}
		for (const slot of this.peers.values()) {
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
