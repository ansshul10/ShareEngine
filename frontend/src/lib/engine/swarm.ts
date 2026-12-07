import type { ChunkTransport } from '#lib/engine/chunker.ts';
import type { RelayWireSocket } from '#lib/engine/transport.ts';
import { WebRtcTransport } from '#lib/engine/webrtc.ts';
import type { ActiveRoute } from '#lib/stores/room.svelte.ts';

const MAX_CACHE_CHUNKS = 64;

export class ChunkBitfield {
	private bits = new Uint8Array(128);

	private ensureCapacity(chunkIndex: number): void {
		const byteIdx = chunkIndex >> 3;
		if (byteIdx < this.bits.length) return;
		const next = new Uint8Array(Math.max(this.bits.length * 2, byteIdx + 64));
		next.set(this.bits);
		this.bits = next;
	}

	mark(chunkIndex: number): void {
		this.ensureCapacity(chunkIndex);
		this.bits[chunkIndex >> 3] |= 1 << (chunkIndex & 7);
	}

	has(chunkIndex: number): boolean {
		const byteIdx = chunkIndex >> 3;
		if (byteIdx >= this.bits.length) return false;
		return (this.bits[byteIdx] & (1 << (chunkIndex & 7))) !== 0;
	}

	clear(): void {
		this.bits.fill(0);
	}
}

/**
 * 1-to-Many Swarm Mesh Manager v2.0:
 * - Sender side: fans out encrypted frames simultaneously across all connected peer WebRTC channels.
 * - Receiver side: connects directly to sibling Swarm receivers via WebRTC DataChannels,
 *   announces `have_chunk` batches every 250ms, tracks peer chunk bitfields, and serves or requests
 *   cached chunks over true P2P mesh links (`SWARM MESH`).
 */
export class SwarmManager {
	private peers = new Map<string, WebRtcTransport>();
	private peerOwnedChunks = new Map<string, Set<number>>();
	private bitfield = new ChunkBitfield();
	private recentEncryptedCache = new Map<number, ArrayBuffer>();
	private pendingHaveBatch: number[] = [];
	private batchTimer: ReturnType<typeof setInterval> | null = null;
	private myPeerId = '';
	private iceServers?: RTCIceServer[];
	private sendSignal: (msg: Record<string, unknown>) => void;
	private onRouteUpdate?: (route: ActiveRoute) => void;
	private onBinaryChunk?: (buf: ArrayBuffer, fromPeerId?: string) => void;
	private onMissingChunkRequested?: (fromPeerId: string, chunkIndex: number) => void;

	constructor(options: {
		myPeerId?: string;
		iceServers?: RTCIceServer[];
		sendSignal: (msg: Record<string, unknown>) => void;
		onRouteUpdate?: (route: ActiveRoute) => void;
		onBinaryChunk?: (buf: ArrayBuffer, fromPeerId?: string) => void;
		onMissingChunkRequested?: (fromPeerId: string, chunkIndex: number) => void;
	}) {
		this.myPeerId = options.myPeerId ?? '';
		this.iceServers = options.iceServers;
		this.sendSignal = options.sendSignal;
		this.onRouteUpdate = options.onRouteUpdate;
		this.onBinaryChunk = options.onBinaryChunk;
		this.onMissingChunkRequested = options.onMissingChunkRequested;

		if (typeof setInterval !== 'undefined') {
			this.batchTimer = setInterval(() => {
				this.flushHaveBatch();
			}, 250);
		}
	}

	setIdentity(myPeerId: string, iceServers?: RTCIceServer[]): void {
		this.myPeerId = myPeerId;
		if (iceServers) this.iceServers = iceServers;
	}

	get peerCount(): number {
		return this.peers.size;
	}

	addSenderPeer(peerId: string): WebRtcTransport {
		const existing = this.peers.get(peerId);
		if (existing) existing.close();

		const rtc = new WebRtcTransport(
			'sender',
			{
				sendSignal: (msg) => this.sendSignal({ ...msg, target_peer_id: peerId }),
				onRouteDetected: (route) => this.onRouteUpdate?.(route),
				onDisconnect: () => {
					this.peers.delete(peerId);
					this.peerOwnedChunks.delete(peerId);
				}
			},
			this.iceServers
		);
		this.peers.set(peerId, rtc);
		void rtc.startOffer();
		return rtc;
	}

	/**
	 * Establishes deterministic full-mesh P2P DataChannels between sibling receivers.
	 */
	ensureMeshPeer(siblingPeerId: string): void {
		if (!siblingPeerId || siblingPeerId === 'sender' || siblingPeerId === this.myPeerId) {
			return;
		}
		if (this.peers.has(siblingPeerId)) return;

		// Deterministic lexical tie-breaker prevents glare (only lower peer ID initiates offer)
		if (this.myPeerId && this.myPeerId < siblingPeerId) {
			const rtc = new WebRtcTransport(
				'sender',
				{
					sendSignal: (msg) => this.sendSignal({ ...msg, target_peer_id: siblingPeerId }),
					onRouteDetected: () => this.onRouteUpdate?.('SWARM MESH'),
					onBinaryChunk: (buf) => {
						this.onRouteUpdate?.('SWARM MESH');
						this.onBinaryChunk?.(buf, siblingPeerId);
					},
					onDisconnect: () => {
						this.peers.delete(siblingPeerId);
						this.peerOwnedChunks.delete(siblingPeerId);
					}
				},
				this.iceServers
			);
			this.peers.set(siblingPeerId, rtc);
			void rtc.startOffer();
		}
	}

	async handleOfferFromPeer(fromPeerId: string, sdp: string): Promise<void> {
		const existing = this.peers.get(fromPeerId);
		if (existing) existing.close();

		const rtc = new WebRtcTransport(
			'receiver',
			{
				sendSignal: (msg) => this.sendSignal({ ...msg, target_peer_id: fromPeerId }),
				onRouteDetected: (route) => {
					if (fromPeerId === 'sender') {
						this.onRouteUpdate?.(route);
					} else {
						this.onRouteUpdate?.('SWARM MESH');
					}
				},
				onBinaryChunk: (buf) => {
					if (fromPeerId !== 'sender') {
						this.onRouteUpdate?.('SWARM MESH');
					}
					this.onBinaryChunk?.(buf, fromPeerId);
				},
				onDisconnect: () => {
					this.peers.delete(fromPeerId);
					this.peerOwnedChunks.delete(fromPeerId);
				}
			},
			this.iceServers
		);
		this.peers.set(fromPeerId, rtc);
		await rtc.handleOffer(sdp);
	}

	async handleAnswerFromPeer(fromPeerId: string, sdp: string): Promise<void> {
		const rtc = this.peers.get(fromPeerId);
		if (rtc) {
			await rtc.handleAnswer(sdp);
		}
	}

	async handleIceFromPeer(fromPeerId: string, candidate: RTCIceCandidateInit): Promise<void> {
		const rtc = this.peers.get(fromPeerId);
		if (rtc) {
			await rtc.addIceCandidate(candidate);
		}
	}

	removePeer(peerId: string): void {
		const rtc = this.peers.get(peerId);
		if (rtc) {
			rtc.close();
			this.peers.delete(peerId);
		}
		this.peerOwnedChunks.delete(peerId);
	}

	recordPeerHave(fromPeerId: string, chunks: number[]): void {
		let owned = this.peerOwnedChunks.get(fromPeerId);
		if (!owned) {
			owned = new Set<number>();
			this.peerOwnedChunks.set(fromPeerId, owned);
		}
		for (const idx of chunks) {
			if (Number.isInteger(idx) && idx >= 0) {
				owned.add(idx);
			}
		}
	}

	findMeshPeerWithChunk(chunkIndex: number): string | null {
		for (const [peerId, owned] of this.peerOwnedChunks.entries()) {
			const rtc = this.peers.get(peerId);
			if (owned.has(chunkIndex) && rtc?.isOpen()) {
				return peerId;
			}
		}
		return null;
	}

	recordReceivedChunk(chunkIndex: number, encryptedFrame: ArrayBuffer): void {
		this.bitfield.mark(chunkIndex);
		this.recentEncryptedCache.set(chunkIndex, encryptedFrame);
		if (this.recentEncryptedCache.size > MAX_CACHE_CHUNKS) {
			const oldestKey = this.recentEncryptedCache.keys().next().value;
			if (typeof oldestKey === 'number') {
				this.recentEncryptedCache.delete(oldestKey);
			}
		}

		this.pendingHaveBatch.push(chunkIndex);
		if (this.pendingHaveBatch.length >= 16) {
			this.flushHaveBatch();
		}
	}

	flushHaveBatch(): void {
		if (this.pendingHaveBatch.length === 0) return;
		const chunks = this.pendingHaveBatch.splice(0);
		this.sendSignal({ type: 'have_chunk', chunks });
	}

	hasChunk(chunkIndex: number): boolean {
		return this.bitfield.has(chunkIndex);
	}

	handleChunkRequest(fromPeerId: string, chunkIndex: number): void {
		const cached = this.recentEncryptedCache.get(chunkIndex);
		const target = this.peers.get(fromPeerId);
		if (cached && target && target.isOpen()) {
			target.send(cached.slice(0));
			return;
		}
		this.onMissingChunkRequested?.(fromPeerId, chunkIndex);
	}

	sendToPeer(peerId: string, buffer: ArrayBuffer, relayFallback?: RelayWireSocket): boolean {
		const target = this.peers.get(peerId);
		if (target && target.isOpen()) {
			target.send(buffer);
			return true;
		}
		if (relayFallback && relayFallback.isOpen()) {
			relayFallback.sendBinary(buffer);
			return true;
		}
		return false;
	}

	/**
	 * Creates a unified ChunkTransport that broadcasts encrypted chunks to all open P2P peers
	 * and falls back cleanly to WebTransport/WebSocket relay for any peer without open WebRTC channels.
	 */
	createFanoutTransport(relayFallback: RelayWireSocket): ChunkTransport {
		return {
			send: (buffer: ArrayBuffer) => {
				let sentViaRelay = false;
				for (const rtc of this.peers.values()) {
					if (rtc.isOpen()) {
						rtc.send(buffer.slice(0));
					} else if (!sentViaRelay && relayFallback.isOpen()) {
						relayFallback.sendBinary(buffer);
						sentViaRelay = true;
					}
				}
				if (this.peers.size === 0 && relayFallback.isOpen()) {
					relayFallback.sendBinary(buffer);
				}
			},
			getBufferedAmount: () => {
				let max = relayFallback.getBufferedAmount();
				for (const rtc of this.peers.values()) {
					if (rtc.isOpen()) {
						max = Math.max(max, rtc.getBufferedAmount());
					}
				}
				return max;
			},
			isOpen: () => {
				if (relayFallback.isOpen()) return true;
				for (const rtc of this.peers.values()) {
					if (rtc.isOpen()) return true;
				}
				return false;
			},
			getActiveRoute: (): ActiveRoute => {
				for (const rtc of this.peers.values()) {
					if (rtc.isOpen()) return rtc.getActiveRoute();
				}
				return relayFallback.getActiveRoute();
			},
			getMaxPlainChunkBytes: (): number => {
				let minMax = relayFallback.getMaxPlainChunkBytes();
				for (const rtc of this.peers.values()) {
					if (rtc.isOpen()) {
						minMax = Math.min(minMax, rtc.getMaxPlainChunkBytes());
					}
				}
				return minMax;
			}
		};
	}

	async waitForAnyOpen(timeoutMs = 5000): Promise<boolean> {
		const peers = Array.from(this.peers.values());
		if (peers.length === 0) return false;
		const results = await Promise.all(peers.map((rtc) => rtc.waitUntilOpen(timeoutMs)));
		return results.some(Boolean);
	}

	close(): void {
		if (this.batchTimer) {
			clearInterval(this.batchTimer);
			this.batchTimer = null;
		}
		for (const rtc of this.peers.values()) {
			rtc.close();
		}
		this.peers.clear();
		this.peerOwnedChunks.clear();
		this.recentEncryptedCache.clear();
		this.pendingHaveBatch = [];
		this.bitfield.clear();
	}
}
