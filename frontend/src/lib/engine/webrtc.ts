import { getIceConfigUrl } from '#lib/config.ts';
import type { ChunkTransport } from '#lib/engine/chunker.ts';
import type { ActiveRoute } from '#lib/stores/room.svelte.ts';

const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
	{ urls: 'stun:stun.l.google.com:19302' },
	{ urls: 'stun:stun.cloudflare.com:3478' }
];

const PARALLEL_CHANNELS = 6;
const CHANNEL_BUFFER_LOW_THRESHOLD = 512 * 1024; // 512 KB native onbufferedamountlow wakeup per channel

let cachedIceServers: RTCIceServer[] | null = null;
let cachedIceExpiresAt = 0;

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

export class WebRtcTransport implements ChunkTransport {
	private pc: RTCPeerConnection;
	private channels: RTCDataChannel[] = [];
	private cursor = 0;
	private detectedRoute: 'LOCAL LAN' | 'P2P DIRECT' = 'P2P DIRECT';
	private pendingCandidates: RTCIceCandidateInit[] = [];
	private remoteDescSet = false;
	private closed = false;
	private openWaiters: (() => void)[] = [];
	private bufferLowListener: (() => void) | null = null;
	private callbacks: WebRtcCallbacks;
	private role: 'sender' | 'receiver';

	constructor(
		role: 'sender' | 'receiver',
		callbacks: WebRtcCallbacks,
		iceServers: RTCIceServer[] = cachedIceServers ?? DEFAULT_STUN_SERVERS
	) {
		this.role = role;
		this.callbacks = callbacks;
		this.pc = new RTCPeerConnection({ iceServers });

		this.pc.onicecandidate = (event) => {
			if (event.candidate && !this.closed) {
				this.callbacks.sendSignal({
					type: 'ice_candidate',
					candidate: event.candidate.toJSON()
				});
			}
		};

		this.pc.onconnectionstatechange = () => {
			if (this.closed) return;
			const state = this.pc.connectionState;
			if (state === 'connected') {
				void this.inspectSelectedRoute();
			} else if (state === 'failed' || state === 'disconnected' || state === 'closed') {
				this.callbacks.onDisconnect?.();
			}
		};

		this.pc.oniceconnectionstatechange = () => {
			if (this.closed) return;
			if (this.pc.iceConnectionState === 'failed') {
				this.callbacks.onDisconnect?.();
			}
		};

		if (role === 'sender') {
			for (let i = 0; i < PARALLEL_CHANNELS; i++) {
				// Unordered reliable SCTP streams prevent Head-of-Line blocking; receiver reorders by chunkIndex
				const dc = this.pc.createDataChannel(`shareengine-${i}`, { ordered: false });
				this.bindDataChannel(dc);
			}
		} else {
			this.pc.ondatachannel = (event) => {
				this.bindDataChannel(event.channel);
			};
		}
	}

	private bindDataChannel(dc: RTCDataChannel): void {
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
		this.channels.push(dc);

		dc.onopen = () => {
			void this.inspectSelectedRoute();
			for (const resolve of this.openWaiters.splice(0)) {
				resolve();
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
			if (this.closed) return;
			if (this.getOpenChannels().length === 0) {
				this.callbacks.onDisconnect?.();
			}
		};
	}

	async startOffer(): Promise<void> {
		if (this.role !== 'sender' || this.closed) return;
		const offer = await this.pc.createOffer();
		await this.pc.setLocalDescription(offer);
		if (this.pc.localDescription?.sdp) {
			this.callbacks.sendSignal({
				type: 'webrtc_offer',
				sdp: this.pc.localDescription.sdp
			});
		}
	}

	async handleOffer(sdp: string): Promise<void> {
		if (this.role !== 'receiver' || this.closed) return;
		await this.pc.setRemoteDescription({ type: 'offer', sdp });
		this.remoteDescSet = true;
		await this.flushCandidates();

		const answer = await this.pc.createAnswer();
		await this.pc.setLocalDescription(answer);
		if (this.pc.localDescription?.sdp) {
			this.callbacks.sendSignal({
				type: 'webrtc_answer',
				sdp: this.pc.localDescription.sdp
			});
		}
	}

	async handleAnswer(sdp: string): Promise<void> {
		if (this.role !== 'sender' || this.closed) return;
		await this.pc.setRemoteDescription({ type: 'answer', sdp });
		this.remoteDescSet = true;
		await this.flushCandidates();
	}

	async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
		if (this.closed) return;
		if (!this.remoteDescSet) {
			this.pendingCandidates.push(candidate);
			return;
		}
		try {
			await this.pc.addIceCandidate(candidate);
		} catch {
			// Ignore late/incompatible ICE candidates
		}
	}

	private async flushCandidates(): Promise<void> {
		const queued = this.pendingCandidates.splice(0);
		for (const cand of queued) {
			try {
				await this.pc.addIceCandidate(cand);
			} catch {
				// Ignore incompatible candidate
			}
		}
	}

	private async inspectSelectedRoute(): Promise<void> {
		if (this.closed) return;
		try {
			const stats = await this.pc.getStats();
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
			await this.inspectSelectedRoute();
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
		await this.inspectSelectedRoute();
		return this.getOpenChannels().length > 0;
	}

	private getOpenChannels(): RTCDataChannel[] {
		return this.channels.filter((dc) => dc.readyState === 'open');
	}

	send(buffer: ArrayBuffer): void {
		const open = this.getOpenChannels();
		if (open.length === 0) {
			throw new Error('No open WebRTC DataChannels.');
		}
		// Pick the least-congested open channel starting at round-robin cursor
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
		const rawMax = this.pc.sctp?.maxMessageSize;
		const sctpMax =
			typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 16_384
				? rawMax
				: 262_144;
		// Reserve >=128B headroom for AES-GCM IV (12B), auth tag (16B), and compression byte (1B)
		return Math.max(16 * 1024, Math.min(sctpMax - 128, 240 * 1024));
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
		for (const dc of this.channels) {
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
		this.channels = [];
		try {
			this.pc.close();
		} catch {
			// Ignore close error
		}
	}
}
