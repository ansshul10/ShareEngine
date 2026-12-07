import { getIceConfigUrl } from '#lib/config.ts';
import type { ChunkTransport } from '#lib/engine/chunker.ts';
import type { ActiveRoute } from '#lib/stores/room.svelte.ts';

const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
	{ urls: 'stun:stun.l.google.com:19302' },
	{ urls: 'stun:stun.cloudflare.com:3478' }
];

const CHANNELS_PER_PC = 2; // 2 unordered channels per PC across 2-3 independent UDP/DTLS/SCTP associations
const CHANNEL_BUFFER_LOW_THRESHOLD = 512 * 1024; // 512 KB native onbufferedamountlow wakeup per channel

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
	private bufferLowListener: (() => void) | null = null;
	private callbacks: WebRtcCallbacks;
	private role: 'sender' | 'receiver';
	private iceServers: RTCIceServer[];
	private poolSize: number;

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
			} else if (state === 'failed' || state === 'disconnected' || state === 'closed') {
				this.markSlotFailed(slot);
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

	private bindDataChannel(slot: PeerSlot, dc: RTCDataChannel): void {
		dc.binaryType = 'arraybuffer';
		try {
			dc.bufferedAmountLowThreshold = CHANNEL_BUFFER_LOW_THRESHOLD;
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
			if (!this.closed) {
				this.bufferLowListener?.();
			}
		};

		dc.onmessage = (event) => {
			if (this.closed) return;
			if (event.data instanceof ArrayBuffer) {
				this.callbacks.onBinaryChunk?.(event.data);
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
		if (this.getOpenChannels().length > 0) {
			const first = this.peers.get(0)?.pc;
			if (first) await this.inspectSelectedRoute(first);
			return true;
		}

		const opened = await new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => resolve(false), timeoutMs);
			this.openWaiters.push(() => {
				clearTimeout(timer);
				resolve(true);
			});
		});

		if (!opened || this.closed) return false;

		await new Promise((r) => setTimeout(r, 150));
		const first = this.peers.get(0)?.pc;
		if (first) await this.inspectSelectedRoute(first);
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
		const open = this.getOpenChannels();
		if (open.length === 0) {
			throw new Error('No open WebRTC DataChannels.');
		}
		// Pick the least-congested open channel across all parallel RTCPeerConnections
		let chosen = open[this.cursor % open.length];
		for (let i = 1; i < open.length; i++) {
			const candidate = open[(this.cursor + i) % open.length];
			if (candidate.bufferedAmount < chosen.bufferedAmount) {
				chosen = candidate;
			}
		}
		this.cursor++;
		chosen.send(buffer);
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
		this.bufferLowListener = null;
		for (const resolve of this.openWaiters.splice(0)) {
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
