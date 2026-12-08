import { createBLAKE3, type IHasher } from 'hash-wasm';
import {
	isCompressibleFile,
	encryptWireFrame
} from '../engine/wireFrame.ts';

const INITIAL_CHUNK_SIZE = 60 * 1024;
const P2P_MAX_CHUNK_SIZE = 240 * 1024;
const LAN_MAX_CHUNK_SIZE = 512 * 1024;
const HIGH_WATER_MARK = 8 * 1024 * 1024;
const LOW_WATER_MARK = 4 * 1024 * 1024;
const LAN_DESKTOP_HIGH_WATER_MARK = 15 * 1024 * 1024;
const LAN_DESKTOP_LOW_WATER_MARK = 11 * 1024 * 1024;
const LAN_MOBILE_HIGH_WATER_MARK = 10 * 1024 * 1024;
const LAN_MOBILE_LOW_WATER_MARK = 7 * 1024 * 1024;
const BATCH_FLUSH_TARGET_BYTES = Math.round(1.25 * 1024 * 1024);
const BATCH_FLUSH_MAX_AGE_MS = 6;
const THROUGHPUT_SCALE_THRESHOLD_BPS = 1 * 1024 * 1024;
const THROUGHPUT_SCALE_WINDOW_MS = 400;
const READ_SLAB_BYTES = 4 * 1024 * 1024;
const MAX_INFLIGHT_SLAB_BYTES = 16 * 1024 * 1024;
const PRE_ENCRYPT_DEPTH = 16;

const WT_FRAME_HELLO = 0x00;
const WT_FRAME_BINARY = 0x02;
const WT_FRAME_CLOSE = 0x03;

type ActiveRoute =
	| 'P2P DIRECT'
	| 'LOCAL LAN'
	| 'STEALTH RELAY'
	| 'WEBTRANSPORT QUIC'
	| 'SWARM MESH'
	| 'NEGOTIATING';

export interface WorkerRelayConfig {
	pin: string;
	wsBase: string;
	wtBase: string | null;
	preferWebTransport: boolean;
}

type TransferWorkerInbound =
	| {
			type: 'start';
			file: File;
			rawKeyBytes: ArrayBuffer;
			startChunkIndex: number;
			startOffset: number;
			highestHashedChunk: number;
			speedCapMBps: number;
			remotePaused?: boolean;
			remoteMaxMbps?: number | null;
			activeRoute: ActiveRoute;
			bufferedAmount: number;
			maxPlainChunkBytes?: number;
			availableHeadroomBytes?: number | null;
			recommendedChunkBytes?: number | null;
			poolCount?: number;
			hashPort?: MessagePort;
			encryptPorts?: MessagePort[];
			relayConfig?: WorkerRelayConfig | null;
			needsEncryptedCopy?: boolean;
	  }
	| {
			type: 'transport_state';
			bufferedAmount: number;
			activeRoute: ActiveRoute;
			open: boolean;
			maxPlainChunkBytes?: number;
			availableHeadroomBytes?: number | null;
			recommendedChunkBytes?: number | null;
			poolCount?: number;
	  }
	| { type: 'pause' }
	| { type: 'resume' }
	| { type: 'set_speed_cap'; mbps: number }
	| { type: 'flow_control'; remotePaused: boolean; remoteMaxMbps: number | null }
	| { type: 'abort' };

interface WorkerScope {
	onmessage: ((event: MessageEvent<TransferWorkerInbound>) => void) | null;
	postMessage(message: unknown, transfer?: Transferable[]): void;
}

interface WebTransportBiStream {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
}

interface WebTransportInstance {
	ready: Promise<void>;
	closed: Promise<{ closeCode?: number; reason?: string }>;
	createBidirectionalStream(): Promise<WebTransportBiStream>;
	close(info?: { closeCode?: number; reason?: string }): void;
}

type WebTransportCtor = new (url: string) => WebTransportInstance;

const workerSelf = self as unknown as WorkerScope;

let aborted = false;
let paused = false;
let remotePaused = false;
let transportOpen = true;
let mainBufferedAmount = 0;
let availableHeadroomBytes: number | null = null;
let recommendedChunkBytes: number | null = null;
let poolCount = 3;
let activeRoute: ActiveRoute = 'P2P DIRECT';
let maxPlainChunkBytes = P2P_MAX_CHUNK_SIZE;
let speedCapMBps = 0;
let remoteMaxMbps: number | null = null;
let wakeSignal: (() => void) | null = null;
let encryptPortsCache: MessagePort[] = [];

function isEffectivelyPaused(): boolean {
	return paused || remotePaused;
}

function getEffectiveCapMBps(): number {
	if (speedCapMBps > 0 && remoteMaxMbps && remoteMaxMbps > 0) {
		return Math.min(speedCapMBps, remoteMaxMbps);
	}
	return speedCapMBps > 0 ? speedCapMBps : (remoteMaxMbps ?? 0);
}

function getActiveWatermarks(): { high: number; low: number } {
	if (activeRoute === 'LOCAL LAN') {
		return poolCount <= 2
			? { high: LAN_MOBILE_HIGH_WATER_MARK, low: LAN_MOBILE_LOW_WATER_MARK }
			: { high: LAN_DESKTOP_HIGH_WATER_MARK, low: LAN_DESKTOP_LOW_WATER_MARK };
	}
	return { high: HIGH_WATER_MARK, low: LOW_WATER_MARK };
}

function wakeLoop(): void {
	if (wakeSignal) {
		const fn = wakeSignal;
		wakeSignal = null;
		fn();
	}
}

function waitForWake(timeoutMs?: number): Promise<void> {
	return new Promise((resolve) => {
		let timer: ReturnType<typeof setTimeout> | null = null;
		const finish = () => {
			if (timer) clearTimeout(timer);
			if (wakeSignal === finish) wakeSignal = null;
			resolve();
		};
		wakeSignal = finish;
		if (typeof timeoutMs === 'number') {
			timer = setTimeout(finish, timeoutMs);
		}
	});
}

/**
 * In-worker Stealth Relay Binary Pool (4 parallel WebTransport QUIC streams or 3 WebSocket lanes).
 * Sends binary file chunks directly off-main-thread so 0 encrypted bytes bounce to UI.
 */
class WorkerRelayDataSender {
	private wsSockets: WebSocket[] = [];
	private wt: WebTransportInstance | null = null;
	private wtStreams: {
		writer: WritableStreamDefaultWriter<Uint8Array>;
		chain: Promise<void>;
		buffered: number;
		slab: Uint8Array;
	}[] = [];
	private cursor = 0;
	private closed = false;
	private mode: 'wt' | 'ws' | 'none' = 'none';

	get isActive(): boolean {
		return this.mode !== 'none' && !this.closed && this.hasOpenPipe();
	}

	private hasOpenPipe(): boolean {
		if (this.mode === 'wt') return this.wtStreams.length > 0;
		if (this.mode === 'ws') return this.wsSockets.some((s) => s.readyState === WebSocket.OPEN);
		return false;
	}

	async connect(cfg: WorkerRelayConfig): Promise<boolean> {
		const wtCtor = (self as unknown as { WebTransport?: WebTransportCtor }).WebTransport;
		if (cfg.preferWebTransport && cfg.wtBase && typeof wtCtor === 'function') {
			const okWt = await this.tryConnectWebTransport(wtCtor, cfg.wtBase, cfg.pin);
			if (okWt) return true;
		}
		if (aborted || this.closed) return false;
		return this.tryConnectWebSockets(cfg.wsBase, cfg.pin);
	}

	private async tryConnectWebTransport(
		wtCtor: WebTransportCtor,
		wtBase: string,
		pin: string
	): Promise<boolean> {
		let wt: WebTransportInstance | null = null;
		try {
			wt = new wtCtor(`${wtBase}/wt/${pin}?role=sender&lane=1`);
			await Promise.race([
				wt.ready,
				new Promise((_, reject) => setTimeout(() => reject(new Error('wt_timeout')), 2500))
			]);
			if (aborted || this.closed) {
				wt.close();
				return false;
			}

			// Open 4 parallel bidirectional QUIC streams on this worker session mapped to lanes 1..4
			const streamCount = 4;
			const created = await Promise.all(
				Array.from({ length: streamCount }, async (_, idx) => {
					const bi = await wt!.createBidirectionalStream();
					const writer = bi.writable.getWriter();
					const lane = idx + 1;
					const hello =
						idx === 0
							? new Uint8Array([WT_FRAME_HELLO, 0, 0, 0, 0])
							: new Uint8Array([WT_FRAME_HELLO, 0, 0, 0, 1, lane]);
					await writer.write(hello);
					try {
						void bi.readable.cancel().catch(() => {});
					} catch {
						// ignore
					}
					return {
						writer,
						chain: Promise.resolve(),
						buffered: 0,
						slab: new Uint8Array(640 * 1024)
					};
				})
			);

			this.wt = wt;
			this.wtStreams = created;
			this.mode = 'wt';
			void wt.closed
				.then(() => {
					this.wtStreams = [];
					wakeLoop();
				})
				.catch(() => {
					this.wtStreams = [];
					wakeLoop();
				});
			return true;
		} catch {
			try {
				wt?.close();
			} catch {
				// ignore
			}
			this.wt = null;
			this.wtStreams = [];
			return false;
		}
	}

	private async tryConnectWebSockets(wsBase: string, pin: string): Promise<boolean> {
		const lanes = [1, 2, 3];
		const sockets: WebSocket[] = [];
		let resolved = false;

		return new Promise<boolean>((resolve) => {
			const doneTimer = setTimeout(() => {
				if (!resolved) {
					resolved = true;
					const anyOpen = sockets.some((s) => s.readyState === WebSocket.OPEN);
					if (anyOpen) {
						this.wsSockets = sockets;
						this.mode = 'ws';
					} else {
						for (const s of sockets) {
							try {
								s.close();
							} catch {
								// ignore
							}
						}
					}
					resolve(anyOpen);
				}
			}, 1800);

			let settledCount = 0;
			for (const lane of lanes) {
				try {
					const ws = new WebSocket(`${wsBase}/ws/${pin}?role=sender&lane=${lane}`);
					ws.binaryType = 'arraybuffer';
					sockets.push(ws);

					ws.onopen = () => {
						if (this.closed || aborted) {
							ws.close();
							return;
						}
						if (!resolved) {
							resolved = true;
							clearTimeout(doneTimer);
							this.wsSockets = sockets;
							this.mode = 'ws';
							resolve(true);
						}
						wakeLoop();
					};
					ws.onerror = () => {
						settledCount++;
						if (!resolved && settledCount >= lanes.length) {
							resolved = true;
							clearTimeout(doneTimer);
							resolve(false);
						}
					};
					ws.onclose = () => {
						wakeLoop();
					};
				} catch {
					settledCount++;
				}
			}
			if (sockets.length === 0 && !resolved) {
				resolved = true;
				clearTimeout(doneTimer);
				resolve(false);
			}
		});
	}

	send(buffer: ArrayBuffer): boolean {
		if (this.closed) return false;

		if (this.mode === 'wt' && this.wtStreams.length > 0) {
			let chosen = this.wtStreams[this.cursor % this.wtStreams.length];
			for (let i = 1; i < this.wtStreams.length; i++) {
				const cand = this.wtStreams[(this.cursor + i) % this.wtStreams.length];
				if (cand.buffered < chosen.buffered) chosen = cand;
			}
			this.cursor++;

			const frameLen = 5 + buffer.byteLength;
			chosen.buffered += frameLen;
			const src = new Uint8Array(buffer);

			chosen.chain = chosen.chain
				.then(async () => {
					try {
						const target =
							frameLen <= chosen.slab.byteLength ? chosen.slab : new Uint8Array(frameLen);
						target[0] = WT_FRAME_BINARY;
						new DataView(target.buffer, target.byteOffset, 5).setUint32(1, src.byteLength, false);
						target.set(src, 5);
						await chosen.writer.write(target.subarray(0, frameLen));
					} finally {
						chosen.buffered = Math.max(0, chosen.buffered - frameLen);
						if (chosen.buffered <= LOW_WATER_MARK) {
							wakeLoop();
						}
					}
				})
				.catch(() => {
					chosen.buffered = 0;
					wakeLoop();
				});
			return true;
		}

		if (this.mode === 'ws') {
			const open = this.wsSockets.filter((s) => s.readyState === WebSocket.OPEN);
			if (open.length === 0) return false;
			let chosen = open[this.cursor % open.length];
			for (let i = 1; i < open.length; i++) {
				const cand = open[(this.cursor + i) % open.length];
				if (cand.bufferedAmount < chosen.bufferedAmount) chosen = cand;
			}
			this.cursor++;
			chosen.send(buffer);
			return true;
		}

		return false;
	}

	getBufferedAmount(): number {
		if (this.mode === 'wt') {
			let total = 0;
			for (const s of this.wtStreams) total += s.buffered;
			return total;
		}
		if (this.mode === 'ws') {
			let total = 0;
			for (const s of this.wsSockets) {
				if (s.readyState === WebSocket.OPEN) total += s.bufferedAmount;
			}
			return total;
		}
		return 0;
	}

	async drainAndClose(): Promise<void> {
		this.closed = true;
		if (this.mode === 'wt') {
			await Promise.all(this.wtStreams.map((s) => s.chain.catch(() => {})));
			for (const s of this.wtStreams) {
				try {
					await s.writer.write(new Uint8Array([WT_FRAME_CLOSE, 0, 0, 0, 0]));
					await s.writer.close();
				} catch {
					// ignore
				}
			}
			this.wtStreams = [];
			try {
				this.wt?.close({ closeCode: 0, reason: 'worker transfer complete' });
			} catch {
				// ignore
			}
			this.wt = null;
		} else if (this.mode === 'ws') {
			const deadline = Date.now() + 10_000;
			while (Date.now() < deadline && !aborted) {
				let pending = 0;
				for (const s of this.wsSockets) {
					if (s.readyState === WebSocket.OPEN) pending += s.bufferedAmount;
				}
				if (pending === 0) break;
				await new Promise((r) => setTimeout(r, 10));
			}
			for (const s of this.wsSockets) {
				try {
					s.close(1000, 'worker data lane complete');
				} catch {
					// ignore
				}
			}
			this.wsSockets = [];
		}
		this.mode = 'none';
	}

	close(): void {
		this.closed = true;
		for (const s of this.wsSockets) {
			try {
				s.close();
			} catch {
				// ignore
			}
		}
		this.wsSockets = [];
		this.wtStreams = [];
		try {
			this.wt?.close();
		} catch {
			// ignore
		}
		this.wt = null;
		this.mode = 'none';
	}
}

async function runTransferLoop(msg: Extract<TransferWorkerInbound, { type: 'start' }>): Promise<void> {
	aborted = false;
	paused = false;
	remotePaused = Boolean(msg.remotePaused);
	transportOpen = true;
	mainBufferedAmount = msg.bufferedAmount;
	availableHeadroomBytes = msg.availableHeadroomBytes ?? null;
	recommendedChunkBytes = msg.recommendedChunkBytes ?? null;
	poolCount = msg.poolCount ?? 3;
	activeRoute = msg.activeRoute;
	maxPlainChunkBytes = Math.max(16 * 1024, msg.maxPlainChunkBytes ?? P2P_MAX_CHUNK_SIZE);
	speedCapMBps = msg.speedCapMBps;
	remoteMaxMbps =
		typeof msg.remoteMaxMbps === 'number' && msg.remoteMaxMbps > 0 ? msg.remoteMaxMbps : null;

	const needsEncryptedCopy = Boolean(msg.needsEncryptedCopy);
	const hashPort = msg.hashPort ?? null;
	const encryptPorts = msg.encryptPorts ?? [];
	encryptPortsCache = encryptPorts;

	const fileCompressible = isCompressibleFile(msg.file.name, msg.file.type);
	const useMultiCorePool = encryptPorts.length > 0 && hashPort !== null;

	// Attempt in-worker Stealth Relay socket connection cleanly when on Stealth Relay / WebTransport
	let workerRelay: WorkerRelayDataSender | null = null;
	if (
		msg.relayConfig &&
		(activeRoute === 'STEALTH RELAY' || activeRoute === 'WEBTRANSPORT QUIC')
	) {
		const candidate = new WorkerRelayDataSender();
		const connected = await candidate.connect(msg.relayConfig);
		if (connected && !aborted) {
			workerRelay = candidate;
		} else {
			candidate.close();
		}
	}

	const getEffectiveCeiling = (): number => {
		const isHighThroughputRoute =
			activeRoute === 'LOCAL LAN' ||
			activeRoute === 'STEALTH RELAY' ||
			activeRoute === 'WEBTRANSPORT QUIC';
		const routeCeiling = isHighThroughputRoute ? LAN_MAX_CHUNK_SIZE : P2P_MAX_CHUNK_SIZE;
		return Math.max(16 * 1024, Math.min(routeCeiling, maxPlainChunkBytes));
	};

	const getEffectiveBufferedAmount = (): number =>
		workerRelay?.isActive ? workerRelay.getBufferedAmount() : mainBufferedAmount;

	let drainMode: 'none' | 'water' | 'headroom' | 'relay' = 'none';

	const evaluateBackpressureEntry = (): 'none' | 'water' | 'headroom' | 'relay' => {
		if (workerRelay?.isActive) {
			return workerRelay.getBufferedAmount() > HIGH_WATER_MARK ? 'relay' : 'none';
		}
		const { high } = getActiveWatermarks();
		if (activeRoute === 'LOCAL LAN' && availableHeadroomBytes !== null) {
			const minPauseHeadroom = poolCount <= 2 ? 1.5 * 1024 * 1024 : 2 * 1024 * 1024;
			if (availableHeadroomBytes < minPauseHeadroom) {
				return 'headroom';
			}
			return mainBufferedAmount > high ? 'water' : 'none';
		}
		return mainBufferedAmount > high ? 'water' : 'none';
	};

	const refreshBackpressureState = (): boolean => {
		if (drainMode === 'none') {
			drainMode = evaluateBackpressureEntry();
		} else if (drainMode === 'relay') {
			if (!workerRelay?.isActive || workerRelay.getBufferedAmount() <= LOW_WATER_MARK) {
				drainMode = 'none';
			}
		} else if (drainMode === 'headroom') {
			const resumeHeadroom = poolCount <= 2 ? 4 * 1024 * 1024 : 5 * 1024 * 1024;
			const { low } = getActiveWatermarks();
			if (
				activeRoute !== 'LOCAL LAN' ||
				availableHeadroomBytes === null ||
				availableHeadroomBytes >= resumeHeadroom ||
				mainBufferedAmount <= low
			) {
				drainMode = 'none';
			}
		} else if (drainMode === 'water') {
			const { low } = getActiveWatermarks();
			if (mainBufferedAmount <= low) {
				drainMode = 'none';
			}
		}
		return drainMode !== 'none';
	};

	const startCeiling = getEffectiveCeiling();
	const isInstantMaxRoute =
		activeRoute === 'LOCAL LAN' ||
		activeRoute === 'STEALTH RELAY' ||
		activeRoute === 'WEBTRANSPORT QUIC';
	let chunkSize =
		activeRoute === 'LOCAL LAN' && speedCapMBps === 0
			? Math.max(16 * 1024, Math.min(startCeiling, recommendedChunkBytes ?? startCeiling))
			: isInstantMaxRoute && speedCapMBps === 0
				? startCeiling
				: Math.min(INITIAL_CHUNK_SIZE, startCeiling);
	let chunkIndex = msg.startChunkIndex;
	let dispatchOffset = msg.startOffset;

	// Path A: Single-read sequential 4 MB slab reader -> parallel encrypt_plain workers + workers[0] BLAKE3
	if (useMultiCorePool && hashPort) {
		for (const p of encryptPorts) {
			p.postMessage({ type: 'bind_file', file: msg.file, activeRoute });
		}

		let hashResolveFn: ((digest: string) => void) | null = null;
		let hashRejectFn: ((err: Error) => void) | null = null;
		const hashDonePromise = new Promise<string>((resolve, reject) => {
			hashResolveFn = resolve;
			hashRejectFn = reject;
		});

		hashPort.onmessage = (
			ev: MessageEvent<{ type: string; id?: number; digest?: string; message?: string }>
		) => {
			if (ev.data.type === 'hash_file_digest') {
				hashResolveFn?.(ev.data.digest ?? '');
			} else if (ev.data.type === 'error') {
				hashRejectFn?.(new Error(ev.data.message || 'BLAKE3 file hash failed.'));
			}
		};
		hashPort.postMessage({
			type: 'hash_stream_init',
			prehashFile: msg.startOffset > 0 ? msg.file : undefined,
			prehashBytes: msg.startOffset
		});

		let fileReadCursor = msg.startOffset;
		let bufferedSlabBytes = 0;
		const slabQueue: { bytes: Uint8Array; pos: number }[] = [];
		let slabReaderActive = false;
		let slabReadError: Error | null = null;

		const kickSlabReader = () => {
			if (slabReaderActive || aborted || slabReadError || fileReadCursor >= msg.file.size) {
				return;
			}
			const cap = getEffectiveCapMBps();
			const lowCap = cap > 0 && cap < 30;
			const maxSlabs = lowCap ? 1 : 4;
			const maxBuffered = lowCap ? READ_SLAB_BYTES : MAX_INFLIGHT_SLAB_BYTES;
			if (slabQueue.length >= maxSlabs || bufferedSlabBytes >= maxBuffered) {
				return;
			}
			slabReaderActive = true;
			void (async () => {
				try {
					while (!aborted && fileReadCursor < msg.file.size) {
						const curCap = getEffectiveCapMBps();
						const curLowCap = curCap > 0 && curCap < 30;
						const curMaxSlabs = curLowCap ? 1 : 4;
						const curCapBytes = curLowCap ? READ_SLAB_BYTES : MAX_INFLIGHT_SLAB_BYTES;
						if (slabQueue.length >= curMaxSlabs || bufferedSlabBytes >= curCapBytes) {
							break;
						}
						const nextEnd = Math.min(fileReadCursor + READ_SLAB_BYTES, msg.file.size);
						const slabBuf = await msg.file.slice(fileReadCursor, nextEnd).arrayBuffer();
						if (aborted) return;
						const slabHashCopy = slabBuf.slice(0);
						hashPort.postMessage(
							{ type: 'hash_stream_slab', buffer: slabHashCopy },
							[slabHashCopy]
						);
						const bytes = new Uint8Array(slabBuf);
						slabQueue.push({ bytes, pos: 0 });
						bufferedSlabBytes += bytes.byteLength;
						fileReadCursor = nextEnd;
						wakeLoop();
					}
				} catch (err) {
					slabReadError =
						err instanceof Error ? err : new Error('Sequential file slab read failed.');
					wakeLoop();
				} finally {
					slabReaderActive = false;
					wakeLoop();
				}
			})();
		};

		const consumeFromSlabs = (targetLen: number): ArrayBuffer | null => {
			if (bufferedSlabBytes < targetLen) {
				return null;
			}
			while (slabQueue.length > 0 && slabQueue[0].pos >= slabQueue[0].bytes.byteLength) {
				slabQueue.shift();
			}
			if (slabQueue.length === 0) return null;

			const out = new Uint8Array(targetLen);
			let written = 0;
			while (written < targetLen && slabQueue.length > 0) {
				const head = slabQueue[0];
				const avail = head.bytes.byteLength - head.pos;
				const take = Math.min(avail, targetLen - written);
				out.set(head.bytes.subarray(head.pos, head.pos + take), written);
				head.pos += take;
				written += take;
				bufferedSlabBytes -= take;
				if (head.pos >= head.bytes.byteLength) {
					slabQueue.shift();
				}
			}
			kickSlabReader();
			return out.buffer;
		};

		kickSlabReader();

		interface InFlightSlice {
			chunkIndex: number;
			byteOffset: number;
			plainLen: number;
			buffer: ArrayBuffer;
		}
		const pendingJobIds = new Map<
			number,
			{ resolve: (item: InFlightSlice) => void; reject: (err: Error) => void }
		>();
		let jobSeq = 1;
		let inFlightCount = 0;
		let fatalError: Error | null = null;

		const completedReady = new Map<number, InFlightSlice>();
		let nextEmitChunkIndex = msg.startChunkIndex;
		let totalPlainBytesSent = msg.startOffset;

		const outBatch: {
			chunkIndex: number;
			plainBytesInChunk: number;
			totalPlainBytesSent: number;
			chunkSize: number;
			hashedNewChunk: boolean;
			buffer: ArrayBuffer;
		}[] = [];
		let outBatchBytes = 0;
		let outBatchFirstAt = 0;
		let outBatchTimer: ReturnType<typeof setTimeout> | null = null;

		let statsChunks = 0;
		let statsLastUiAt = performance.now();
		let windowStart = performance.now();
		let windowBytes = 0;
		let bucketBytes = 0;
		let lastBucketRefill = performance.now();

		const flushWebRtcBatch = (force: boolean) => {
			if (outBatch.length === 0) {
				if (outBatchTimer) {
					clearTimeout(outBatchTimer);
					outBatchTimer = null;
				}
				return;
			}
			const cap = getEffectiveCapMBps();
			const immediateOne = (cap > 0 && cap < 30) || needsEncryptedCopy;
			const ageMs = outBatchFirstAt > 0 ? performance.now() - outBatchFirstAt : 0;
			if (
				!force &&
				!immediateOne &&
				outBatchBytes < BATCH_FLUSH_TARGET_BYTES &&
				ageMs < BATCH_FLUSH_MAX_AGE_MS
			) {
				if (!outBatchTimer) {
					outBatchTimer = setTimeout(() => {
						outBatchTimer = null;
						flushWebRtcBatch(true);
					}, BATCH_FLUSH_MAX_AGE_MS);
				}
				return;
			}
			if (outBatchTimer) {
				clearTimeout(outBatchTimer);
				outBatchTimer = null;
			}
			const batch = outBatch.splice(0, outBatch.length);
			outBatchBytes = 0;
			outBatchFirstAt = 0;
			const transfers = batch.map((b) => b.buffer);
			workerSelf.postMessage(
				{
					type: 'chunks_batch',
					items: batch
				},
				transfers
			);
		};

		let capBlockedWaitMs = 0;
		let lastBucketCap = getEffectiveCapMBps();
		const tryConsumeEmitCap = (plainLen: number): number => {
			const cap = getEffectiveCapMBps();
			if (cap !== lastBucketCap) {
				lastBucketCap = cap;
				lastBucketRefill = performance.now();
				bucketBytes = cap > 0 ? Math.min(bucketBytes, cap * 1024 * 1024 * 0.25) : 0;
			}
			if (cap <= 0) return 0;
			const limitBps = cap * 1024 * 1024;
			const bucketMax = Math.max(limitBps * 0.25, P2P_MAX_CHUNK_SIZE);
			const now = performance.now();
			const elapsed = Math.max(0, (now - lastBucketRefill) / 1000);
			lastBucketRefill = now;
			bucketBytes = Math.min(bucketMax, bucketBytes + elapsed * limitBps);
			if (bucketBytes >= plainLen) {
				bucketBytes -= plainLen;
				return 0;
			}
			const deficit = plainLen - bucketBytes;
			return Math.max(2, Math.min(40, Math.ceil((deficit / limitBps) * 1000)));
		};

		const emitReadySlices = () => {
			capBlockedWaitMs = 0;
			while (completedReady.has(nextEmitChunkIndex)) {
				if (isEffectivelyPaused() || refreshBackpressureState()) {
					break;
				}
				const candidate = completedReady.get(nextEmitChunkIndex)!;
				const capWait = tryConsumeEmitCap(candidate.plainLen);
				if (capWait > 0) {
					capBlockedWaitMs = capWait;
					break;
				}
				completedReady.delete(nextEmitChunkIndex);
				nextEmitChunkIndex++;
				const item = candidate;

				totalPlainBytesSent = Math.max(totalPlainBytesSent, item.byteOffset + item.plainLen);
				windowBytes += item.plainLen;

				if (workerRelay?.isActive) {
					const sent = workerRelay.send(item.buffer);
					if (sent) {
						statsChunks++;
						const now = performance.now();
						if (now - statsLastUiAt >= 50 || totalPlainBytesSent >= msg.file.size) {
							statsLastUiAt = now;
							const c = statsChunks;
							statsChunks = 0;
							workerSelf.postMessage({
								type: 'stats_progress',
								chunksDelta: c,
								totalPlainBytesSent,
								chunkSize
							});
						}
						continue;
					}
					workerRelay.close();
					workerRelay = null;
				}

				mainBufferedAmount += item.buffer.byteLength;
				if (outBatch.length === 0) {
					outBatchFirstAt = performance.now();
				}
				outBatchBytes += item.buffer.byteLength;
				outBatch.push({
					chunkIndex: item.chunkIndex,
					plainBytesInChunk: item.plainLen,
					totalPlainBytesSent,
					chunkSize,
					hashedNewChunk: true,
					buffer: item.buffer
				});
				flushWebRtcBatch(false);
			}
		};

		for (let idx = 0; idx < encryptPorts.length; idx++) {
			const port = encryptPorts[idx];
			port.onmessage = (
				ev: MessageEvent<{
					type: string;
					id: number;
					chunkIndex?: number;
					byteOffset?: number;
					plainLen?: number;
					buffer?: ArrayBuffer;
					message?: string;
				}>
			) => {
				const d = ev.data;
				const job = pendingJobIds.get(d.id);
				if (job) {
					pendingJobIds.delete(d.id);
					inFlightCount = Math.max(0, inFlightCount - 1);
					if (d.type === 'error' || !d.buffer) {
						const err = new Error(d.message || 'Multi-core encrypt failed.');
						fatalError = err;
						job.reject(err);
					} else {
						const sliceRes: InFlightSlice = {
							chunkIndex: d.chunkIndex ?? 0,
							byteOffset: d.byteOffset ?? 0,
							plainLen: d.plainLen ?? 0,
							buffer: d.buffer
						};
						completedReady.set(sliceRes.chunkIndex, sliceRes);
						emitReadySlices();
						job.resolve(sliceRes);
					}
					wakeLoop();
				}
			};
		}

		const maxPoolPipeline = Math.min(encryptPorts.length * 3, 24);
		let portCursor = 0;
		let backpressureWaitSent = false;

		const syncBackpressureSignal = (active: boolean) => {
			if (workerRelay?.isActive) return;
			if (active !== backpressureWaitSent) {
				backpressureWaitSent = active;
				workerSelf.postMessage({ type: 'backpressure_wait', active });
			}
		};

		try {
			while (dispatchOffset < msg.file.size || inFlightCount > 0 || completedReady.size > 0) {
				if (fatalError) throw fatalError;
				if (slabReadError) throw slabReadError;
				if (aborted) {
					slabQueue.length = 0;
					bufferedSlabBytes = 0;
					syncBackpressureSignal(false);
					hashPort.postMessage({ type: 'hash_stream_abort' });
					workerRelay?.close();
					workerSelf.postMessage({ type: 'aborted' });
					return;
				}
				if (!transportOpen) {
					throw new Error('Transport closed before transfer completed.');
				}

				while (isEffectivelyPaused() && !aborted) {
					flushWebRtcBatch(true);
					syncBackpressureSignal(false);
					await waitForWake(100);
					lastBucketRefill = performance.now();
					bucketBytes = 0;
				}
				if (aborted) {
					slabQueue.length = 0;
					bufferedSlabBytes = 0;
					syncBackpressureSignal(false);
					hashPort.postMessage({ type: 'hash_stream_abort' });
					workerRelay?.close();
					workerSelf.postMessage({ type: 'aborted' });
					return;
				}

				emitReadySlices();

				const bpPaused = refreshBackpressureState();
				if (bpPaused) {
					flushWebRtcBatch(true);
					syncBackpressureSignal(true);
				} else {
					syncBackpressureSignal(false);
				}

				const effectiveCeiling = getEffectiveCeiling();
				if (activeRoute === 'LOCAL LAN' && speedCapMBps === 0) {
					chunkSize = Math.max(
						16 * 1024,
						Math.min(effectiveCeiling, recommendedChunkBytes ?? effectiveCeiling)
					);
				} else if (
					((activeRoute === 'STEALTH RELAY' || activeRoute === 'WEBTRANSPORT QUIC') &&
						speedCapMBps === 0) ||
					chunkSize > effectiveCeiling
				) {
					chunkSize = effectiveCeiling;
				}

				const now = performance.now();
				const elapsedMs = now - windowStart;
				if (elapsedMs >= THROUGHPUT_SCALE_WINDOW_MS) {
					const bps = (windowBytes / elapsedMs) * 1000;
					if (
						bps > THROUGHPUT_SCALE_THRESHOLD_BPS &&
						getEffectiveBufferedAmount() <= HIGH_WATER_MARK &&
						chunkSize < effectiveCeiling
					) {
						chunkSize = Math.min(chunkSize * 2, effectiveCeiling);
					}
					windowStart = now;
					windowBytes = 0;
				}

				const cap = getEffectiveCapMBps();
				const lowManualCap = cap > 0 && cap < 30;
				const maxActive = lowManualCap ? 1 : maxPoolPipeline;
				// Allow up to PRE_ENCRYPT_DEPTH (16) chunks pre-encrypted behind backpressure for 0ms restart latency
				const bufferedCryptoRoom =
					bpPaused || capBlockedWaitMs > 0
						? Math.max(0, PRE_ENCRYPT_DEPTH - (completedReady.size + inFlightCount))
						: Math.max(0, maxActive - inFlightCount);

				if (dispatchOffset < msg.file.size && bufferedCryptoRoom > 0 && inFlightCount < maxActive) {
					const sliceLen = Math.min(chunkSize, msg.file.size - dispatchOffset);
					if (bufferedSlabBytes < sliceLen) {
						kickSlabReader();
						await waitForWake(capBlockedWaitMs > 0 ? capBlockedWaitMs : 8);
						continue;
					}

					let dispatched = 0;
					while (
						dispatchOffset < msg.file.size &&
						inFlightCount < maxActive &&
						dispatched < bufferedCryptoRoom
					) {
						const nextLen = Math.min(chunkSize, msg.file.size - dispatchOffset);
						const plainBuffer = consumeFromSlabs(nextLen);
						if (!plainBuffer) break;

						const id = jobSeq++;
						const targetPort = encryptPorts[portCursor % encryptPorts.length];
						portCursor++;
						inFlightCount++;
						dispatched++;

						void new Promise<InFlightSlice>((resolve, reject) => {
							pendingJobIds.set(id, { resolve, reject });
							targetPort.postMessage(
								{
									type: 'encrypt_plain',
									id,
									chunkIndex,
									byteOffset: dispatchOffset,
									plainBuffer
								},
								[plainBuffer]
							);
						}).catch(() => {});

						dispatchOffset += nextLen;
						chunkIndex++;
						if (lowManualCap) break;
					}
				} else {
					flushWebRtcBatch(bpPaused);
					const waitMs =
						capBlockedWaitMs > 0
							? capBlockedWaitMs
							: bpPaused
								? (workerRelay?.isActive ? 8 : 10)
								: 8;
					await waitForWake(waitMs);
					if (!transportOpen) throw new Error('Transport closed while waiting to send.');
				}
			}

			emitReadySlices();
			flushWebRtcBatch(true);
			syncBackpressureSignal(false);

			if (statsChunks > 0) {
				const c = statsChunks;
				statsChunks = 0;
				workerSelf.postMessage({
					type: 'stats_progress',
					chunksDelta: c,
					totalPlainBytesSent: msg.file.size,
					chunkSize
				});
			}

			if (workerRelay) {
				await workerRelay.drainAndClose();
			}

			hashPort.postMessage({ type: 'hash_stream_finish', id: 1 });
			const digest = await hashDonePromise;
			workerSelf.postMessage({
				type: 'completed',
				totalChunks: chunkIndex,
				blake3Hash: digest
			});
			return;
		} catch (err) {
			slabQueue.length = 0;
			bufferedSlabBytes = 0;
			if (outBatchTimer) {
				clearTimeout(outBatchTimer);
				outBatchTimer = null;
			}
			hashPort.postMessage({ type: 'hash_stream_abort' });
			workerRelay?.close();
			throw err;
		} finally {
			syncBackpressureSignal(false);
			if (outBatchTimer) {
				clearTimeout(outBatchTimer);
				outBatchTimer = null;
			}
		}
	}

	// Fallback Path B (no MessagePort pool): v2.2 zero-copy AAD single-worker read-ahead
	const key = await crypto.subtle.importKey(
		'raw',
		msg.rawKeyBytes,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt']
	);
	const hasher: IHasher = await createBLAKE3(256);
	hasher.init();

	let offset = msg.startOffset;
	let highestHashed = msg.highestHashedChunk;

	if (offset > 0) {
		const PREHASH_SLAB = 4 * 1024 * 1024;
		let prePos = 0;
		while (prePos < offset && !aborted) {
			const sliceEnd = Math.min(prePos + PREHASH_SLAB, offset);
			const buf = await msg.file.slice(prePos, sliceEnd).arrayBuffer();
			hasher.update(new Uint8Array(buf));
			prePos = sliceEnd;
		}
		highestHashed = Math.max(highestHashed, chunkIndex - 1);
	}

	let windowStart = performance.now();
	let windowBytes = 0;
	let bucketBytes = 0;
	let lastBucketRefill = performance.now();

	while (offset < msg.file.size) {
		if (aborted) {
			workerRelay?.close();
			workerSelf.postMessage({ type: 'aborted' });
			return;
		}
		if (!transportOpen) {
			throw new Error('Transport closed before transfer completed.');
		}
		while (isEffectivelyPaused() && !aborted) {
			await waitForWake(100);
			lastBucketRefill = performance.now();
			bucketBytes = 0;
		}
		if (aborted) {
			workerRelay?.close();
			workerSelf.postMessage({ type: 'aborted' });
			return;
		}
		if (refreshBackpressureState()) {
			if (!workerRelay?.isActive) {
				workerSelf.postMessage({ type: 'backpressure_wait', active: true });
			}
			try {
				while (refreshBackpressureState() && transportOpen && !aborted) {
					await waitForWake(workerRelay?.isActive ? 8 : 10);
				}
			} finally {
				if (!workerRelay?.isActive) {
					workerSelf.postMessage({ type: 'backpressure_wait', active: false });
				}
			}
			if (!transportOpen) throw new Error('Transport closed while draining send buffer.');
		}

		const effectiveCeiling = getEffectiveCeiling();
		if (activeRoute === 'LOCAL LAN' && speedCapMBps === 0) {
			chunkSize = Math.max(
				16 * 1024,
				Math.min(effectiveCeiling, recommendedChunkBytes ?? effectiveCeiling)
			);
		} else if (
			((activeRoute === 'STEALTH RELAY' || activeRoute === 'WEBTRANSPORT QUIC') &&
				speedCapMBps === 0) ||
			chunkSize > effectiveCeiling
		) {
			chunkSize = effectiveCeiling;
		}

		const now = performance.now();
		if (now - windowStart >= THROUGHPUT_SCALE_WINDOW_MS) {
			const bps = (windowBytes / (now - windowStart)) * 1000;
			if (
				bps > THROUGHPUT_SCALE_THRESHOLD_BPS &&
				getEffectiveBufferedAmount() <= HIGH_WATER_MARK &&
				chunkSize < effectiveCeiling
			) {
				chunkSize = Math.min(chunkSize * 2, effectiveCeiling);
			}
			windowStart = now;
			windowBytes = 0;
		}

		const end = Math.min(offset + chunkSize, msg.file.size);
		const plainBuf = await msg.file.slice(offset, end).arrayBuffer();
		const plainLen = plainBuf.byteLength;

		const pathBCap = getEffectiveCapMBps();
		if (pathBCap > 0) {
			const bucketMax = Math.max(pathBCap * 1024 * 1024 * 0.5, P2P_MAX_CHUNK_SIZE);
			while (!aborted && !isEffectivelyPaused() && getEffectiveCapMBps() > 0) {
				const liveCap = getEffectiveCapMBps();
				const t = performance.now();
				const elapsedSec = Math.max(0, (t - lastBucketRefill) / 1000);
				lastBucketRefill = t;
				bucketBytes = Math.min(bucketMax, bucketBytes + elapsedSec * (liveCap * 1024 * 1024));
				if (bucketBytes >= plainLen) {
					bucketBytes -= plainLen;
					break;
				}
				await waitForWake(
					Math.max(4, Math.min(100, Math.ceil(((plainLen - bucketBytes) / (liveCap * 1024 * 1024)) * 1000)))
				);
			}
		}

		let hashedNew = false;
		if (chunkIndex > highestHashed) {
			hasher.update(new Uint8Array(plainBuf));
			highestHashed = chunkIndex;
			hashedNew = true;
		}

		const allowCompression = fileCompressible && activeRoute !== 'LOCAL LAN';
		const encryptedBuffer = await encryptWireFrame(
			key,
			chunkIndex,
			offset,
			plainBuf,
			allowCompression
		);
		offset = end;
		windowBytes += plainLen;

		if (workerRelay?.isActive && workerRelay.send(encryptedBuffer)) {
			workerSelf.postMessage({
				type: 'stats_progress',
				chunksDelta: 1,
				totalPlainBytesSent: offset,
				chunkSize
			});
		} else {
			mainBufferedAmount += encryptedBuffer.byteLength;
			workerSelf.postMessage(
				{
					type: 'chunks_batch',
					items: [
						{
							chunkIndex,
							plainBytesInChunk: plainLen,
							totalPlainBytesSent: offset,
							chunkSize,
							hashedNewChunk: hashedNew,
							buffer: encryptedBuffer
						}
					]
				},
				[encryptedBuffer]
			);
		}
		chunkIndex++;
	}

	if (workerRelay) {
		await workerRelay.drainAndClose();
	}

	const digest = hasher.digest('hex');
	workerSelf.postMessage({
		type: 'completed',
		totalChunks: chunkIndex,
		blake3Hash: digest
	});
}

workerSelf.onmessage = (event: MessageEvent<TransferWorkerInbound>) => {
	const msg = event.data;

	if (msg.type === 'transport_state') {
		mainBufferedAmount = msg.bufferedAmount;
		if (msg.availableHeadroomBytes !== undefined) {
			availableHeadroomBytes = msg.availableHeadroomBytes;
		}
		if (msg.recommendedChunkBytes !== undefined) {
			recommendedChunkBytes = msg.recommendedChunkBytes;
		}
		if (typeof msg.poolCount === 'number' && msg.poolCount > 0) {
			poolCount = msg.poolCount;
		}
		activeRoute = msg.activeRoute;
		transportOpen = msg.open;
		if (typeof msg.maxPlainChunkBytes === 'number' && msg.maxPlainChunkBytes >= 16_384) {
			maxPlainChunkBytes = msg.maxPlainChunkBytes;
		}
		for (const p of encryptPortsCache) {
			try {
				p.postMessage({ type: 'set_route', activeRoute: msg.activeRoute });
			} catch {
				// ignore
			}
		}
		wakeLoop();
		return;
	}

	if (msg.type === 'pause') {
		paused = true;
		wakeLoop();
		return;
	}

	if (msg.type === 'resume') {
		paused = false;
		wakeLoop();
		return;
	}

	if (msg.type === 'set_speed_cap') {
		speedCapMBps = msg.mbps;
		wakeLoop();
		return;
	}

	if (msg.type === 'flow_control') {
		remotePaused = msg.remotePaused;
		remoteMaxMbps =
			typeof msg.remoteMaxMbps === 'number' && msg.remoteMaxMbps > 0 ? msg.remoteMaxMbps : null;
		wakeLoop();
		return;
	}

	if (msg.type === 'abort') {
		aborted = true;
		paused = false;
		remotePaused = false;
		wakeLoop();
		return;
	}

	if (msg.type === 'start') {
		void runTransferLoop(msg).catch((err) => {
			workerSelf.postMessage({
				type: 'error',
				message: err instanceof Error ? err.message : 'Background transfer worker failed.'
			});
		});
	}
};
