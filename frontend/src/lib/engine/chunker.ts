import type { CryptoWorkerPool } from '#lib/engine/crypto.ts';
import type { WorkerRelayConfig } from '#lib/workers/transfer.worker.ts';
import type { ZipInputEntry } from '#lib/workers/zip.worker.ts';
import type { ActiveRoute } from '#lib/stores/room.svelte.ts';

export const INITIAL_CHUNK_SIZE = 60 * 1024; // 60 KB start (safe even for 64 KB SCTP maxMessageSize)
export const P2P_MAX_CHUNK_SIZE = 240 * 1024; // 240 KB max plaintext (fits <256 KB SCTP after AES-GCM overhead)
export const LAN_MAX_CHUNK_SIZE = 512 * 1024; // 512 KB max over non-SCTP sockets
const HIGH_WATER_MARK = 8 * 1024 * 1024; // 8 MB sliding window across channels
const LOW_WATER_MARK = 4 * 1024 * 1024; // 4 MB drain threshold
const THROUGHPUT_SCALE_THRESHOLD_BPS = 1 * 1024 * 1024; // 1 MB/s
const THROUGHPUT_SCALE_WINDOW_MS = 400;

export interface ChunkTransport {
	send(buffer: ArrayBuffer | ArrayBufferView<ArrayBuffer>): void;
	getBufferedAmount(): number;
	isOpen(): boolean;
	getActiveRoute(): ActiveRoute;
	getMaxPlainChunkBytes?: () => number;
	getAvailableHeadroomBytes?: () => number;
	getRecommendedChunkBytes?: () => number;
	getPoolCount?: () => number;
	getPerSlotHeadroomCap?: () => number;
	setBufferLowListener?: (cb: (() => void) | null) => void;
}

function getTransportMaxPlainChunkBytes(transport: ChunkTransport): number {
	const route = transport.getActiveRoute();
	const isHighThroughputRoute =
		route === 'LOCAL LAN' || route === 'STEALTH RELAY' || route === 'WEBTRANSPORT QUIC';
	const routeCap = isHighThroughputRoute ? LAN_MAX_CHUNK_SIZE : P2P_MAX_CHUNK_SIZE;
	const peerCap = transport.getMaxPlainChunkBytes?.() ?? P2P_MAX_CHUNK_SIZE;
	return Math.max(16 * 1024, Math.min(routeCap, peerCap));
}

export type WorkerControllerCmd =
	| { type: 'pause' | 'resume' }
	| { type: 'set_speed_cap'; mbps: number }
	| { type: 'flow_control'; remotePaused: boolean; remoteMaxMbps: number | null };

export class TransferController {
	private _paused = false;
	private _remotePaused = false;
	private _speedCapMBps = 0;
	private _remoteMaxMbps: number | null = null;
	private listeners = new Set<() => void>();
	private workerHooks = new Set<(cmd: WorkerControllerCmd) => void>();
	private bucketBytes = 0;
	private lastRefillTime = typeof performance !== 'undefined' ? performance.now() : Date.now();

	get paused(): boolean {
		return this._paused;
	}

	get remotePaused(): boolean {
		return this._remotePaused;
	}

	get speedCapMBps(): number {
		return this._speedCapMBps;
	}

	get remoteMaxMbps(): number | null {
		return this._remoteMaxMbps;
	}

	get effectiveCapMBps(): number {
		if (this._speedCapMBps > 0 && this._remoteMaxMbps && this._remoteMaxMbps > 0) {
			return Math.min(this._speedCapMBps, this._remoteMaxMbps);
		}
		return this._speedCapMBps > 0 ? this._speedCapMBps : (this._remoteMaxMbps ?? 0);
	}

	pause(): void {
		this._paused = true;
		for (const hook of this.workerHooks) hook({ type: 'pause' });
		this.notify();
	}

	resume(): void {
		this._paused = false;
		this.lastRefillTime = performance.now();
		this.bucketBytes = 0;
		for (const hook of this.workerHooks) hook({ type: 'resume' });
		this.notify();
	}

	setSpeedCapMBps(mbps: number): void {
		this._speedCapMBps = Math.max(0, mbps);
		this.lastRefillTime = performance.now();
		this.bucketBytes = 0;
		for (const hook of this.workerHooks) hook({ type: 'set_speed_cap', mbps: this._speedCapMBps });
		this.notify();
	}

	setRemoteFlowControl(opts: { paused?: boolean; maxMbps?: number | null }): void {
		const nextPaused = Boolean(opts.paused);
		const nextMaxMbps =
			typeof opts.maxMbps === 'number' && opts.maxMbps > 0 ? opts.maxMbps : null;
		if (nextPaused === this._remotePaused && nextMaxMbps === this._remoteMaxMbps) {
			return;
		}
		this._remotePaused = nextPaused;
		this._remoteMaxMbps = nextMaxMbps;
		this.lastRefillTime = performance.now();
		this.bucketBytes = 0;
		for (const hook of this.workerHooks) {
			hook({
				type: 'flow_control',
				remotePaused: this._remotePaused,
				remoteMaxMbps: this._remoteMaxMbps
			});
		}
		this.notify();
	}

	attachWorkerHook(fn: (cmd: WorkerControllerCmd) => void): () => void {
		this.workerHooks.add(fn);
		return () => this.workerHooks.delete(fn);
	}

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private notify(): void {
		for (const fn of this.listeners) fn();
	}

	async waitIfPaused(signal?: AbortSignal): Promise<void> {
		while (this._paused || this._remotePaused) {
			if (signal?.aborted) {
				throw new DOMException('Transfer aborted', 'AbortError');
			}
			await new Promise<void>((resolve) => {
				let resolved = false;
				const finish = () => {
					if (resolved) return;
					resolved = true;
					unsub();
					signal?.removeEventListener('abort', finish);
					clearTimeout(timer);
					resolve();
				};
				const unsub = this.subscribe(finish);
				signal?.addEventListener('abort', finish, { once: true });
				const timer = setTimeout(finish, 200);
			});
			this.lastRefillTime = performance.now();
			this.bucketBytes = 0;
		}
	}

	async consumeBandwidth(bytes: number, signal?: AbortSignal): Promise<void> {
		while (this.effectiveCapMBps > 0 && !this._paused && !this._remotePaused) {
			if (signal?.aborted) {
				throw new DOMException('Transfer aborted', 'AbortError');
			}
			const limitBps = this.effectiveCapMBps * 1024 * 1024;
			const bucketMax = Math.max(limitBps * 0.5, P2P_MAX_CHUNK_SIZE);
			const now = performance.now();
			const elapsed = Math.max(0, (now - this.lastRefillTime) / 1000);
			this.lastRefillTime = now;
			this.bucketBytes = Math.min(bucketMax, this.bucketBytes + elapsed * limitBps);
			if (this.bucketBytes >= bytes) {
				this.bucketBytes -= bytes;
				return;
			}
			const deficit = bytes - this.bucketBytes;
			const waitMs = Math.max(4, Math.min(100, Math.ceil((deficit / limitBps) * 1000)));
			await new Promise((r) => setTimeout(r, waitMs));
		}
	}
}

export interface StreamChunksOptions {
	file: File;
	cryptoPool: CryptoWorkerPool;
	rawKeyBytes?: ArrayBuffer;
	transport: ChunkTransport;
	controller?: TransferController;
	startChunkIndex?: number;
	startOffset?: number;
	highestHashedChunk?: number;
	needsEncryptedCopy?: boolean;
	dtlsNative?: boolean;
	relayConfig?: WorkerRelayConfig | null;
	signal?: AbortSignal;
	onChunkSent: (info: {
		chunkIndex: number;
		plainBytesInChunk: number;
		totalPlainBytesSent: number;
		chunkSize: number;
		hashedNewChunk: boolean;
		encryptedCopy?: ArrayBuffer;
	}) => void;
	onStatsProgress?: (info: {
		chunksDelta: number;
		totalPlainBytesSent: number;
		chunkSize: number;
		telemetry?: {
			diskReadMs: number;
			cryptoMs: number;
			backpressureStallMs: number;
			allocMode: 'SAB RING' | 'POOL ZERO-GC';
		};
	}) => void;
	onWorkerTelemetry?: (telemetry: {
		diskReadMs: number;
		cryptoMs: number;
		backpressureStallMs: number;
		allocMode: 'SAB RING' | 'POOL ZERO-GC';
	}) => void;
}

export interface FolderDropScan {
	entries: ZipInputEntry[];
	totalRawBytes: number;
	isDirectory: boolean;
	rootName: string;
}

interface WebKitFileSystemEntry {
	isFile: boolean;
	isDirectory: boolean;
	name: string;
	fullPath: string;
}

interface WebKitFileEntry extends WebKitFileSystemEntry {
	file(success: (file: File) => void, error?: (err: unknown) => void): void;
}

interface WebKitDirectoryEntry extends WebKitFileSystemEntry {
	createReader(): {
		readEntries(
			success: (entries: WebKitFileSystemEntry[]) => void,
			error?: (err: unknown) => void
		): void;
	};
}

async function readAllDirectoryEntries(dir: WebKitDirectoryEntry): Promise<WebKitFileSystemEntry[]> {
	const reader = dir.createReader();
	const collected: WebKitFileSystemEntry[] = [];
	while (true) {
		const batch = await new Promise<WebKitFileSystemEntry[]>((resolve, reject) => {
			reader.readEntries(resolve, reject);
		});
		if (batch.length === 0) break;
		collected.push(...batch);
	}
	return collected;
}

async function walkEntry(
	entry: WebKitFileSystemEntry,
	prefix: string,
	out: ZipInputEntry[]
): Promise<void> {
	if (entry.isFile) {
		const file = await new Promise<File>((resolve, reject) => {
			(entry as WebKitFileEntry).file(resolve, reject);
		});
		const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
		out.push({ path: relPath, file });
		return;
	}

	if (entry.isDirectory) {
		const children = await readAllDirectoryEntries(entry as WebKitDirectoryEntry);
		const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
		for (const child of children) {
			await walkEntry(child, nextPrefix, out);
		}
	}
}

export async function collectFolderEntriesFromDrop(
	dataTransfer: DataTransfer | null
): Promise<FolderDropScan | null> {
	if (!dataTransfer) return null;

	// Capture webkit entries synchronously before the browser clears DataTransferItemList
	const rawEntries: WebKitFileSystemEntry[] = [];
	if (dataTransfer.items && dataTransfer.items.length > 0) {
		for (let i = 0; i < dataTransfer.items.length; i++) {
			const item = dataTransfer.items[i] as DataTransferItem & {
				webkitGetAsEntry?: () => WebKitFileSystemEntry | null;
			};
			if (typeof item.webkitGetAsEntry === 'function') {
				const entry = item.webkitGetAsEntry();
				if (entry) rawEntries.push(entry);
			}
		}
	}

	if (rawEntries.length > 0) {
		const hasDirectory = rawEntries.some((e) => e.isDirectory);
		if (!hasDirectory && rawEntries.length === 1 && dataTransfer.files.length === 1) {
			const file = dataTransfer.files[0];
			return {
				entries: [{ path: file.name, file }],
				totalRawBytes: file.size,
				isDirectory: false,
				rootName: file.name
			};
		}

		const collected: ZipInputEntry[] = [];
		for (const entry of rawEntries) {
			await walkEntry(entry, '', collected);
		}
		const totalRawBytes = collected.reduce((sum, item) => sum + item.file.size, 0);
		const rootName =
			rawEntries.length === 1 ? rawEntries[0].name : `shareengine-${collected.length}-items`;
		return {
			entries: collected,
			totalRawBytes,
			isDirectory: hasDirectory || collected.length > 1,
			rootName
		};
	}

	if (dataTransfer.files && dataTransfer.files.length > 0) {
		return entriesFromFileList(dataTransfer.files);
	}

	return null;
}

export function entriesFromFileList(files: FileList): FolderDropScan {
	const list = Array.from(files);
	const entries: ZipInputEntry[] = list.map((file) => ({
		path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
		file
	}));
	const totalRawBytes = list.reduce((sum, f) => sum + f.size, 0);
	const firstPath = entries[0]?.path ?? 'archive';
	const slashIdx = firstPath.indexOf('/');
	const rootName =
		slashIdx > 0
			? firstPath.slice(0, slashIdx)
			: list.length === 1
				? list[0].name
				: `shareengine-${list.length}-files`;
	return {
		entries,
		totalRawBytes,
		isDirectory: list.length > 1 || slashIdx > 0,
		rootName
	};
}

async function waitForBufferDrain(
	transport: ChunkTransport,
	signal?: AbortSignal
): Promise<void> {
	while (transport.getBufferedAmount() > LOW_WATER_MARK) {
		if (signal?.aborted) {
			throw new DOMException('Transfer aborted', 'AbortError');
		}
		if (!transport.isOpen()) {
			throw new Error('Transport closed while draining send buffer.');
		}
		await new Promise((resolve) => setTimeout(resolve, 8));
	}
}

export async function streamFileEncrypted(options: StreamChunksOptions): Promise<number> {
	const {
		file,
		cryptoPool,
		transport,
		controller,
		startChunkIndex = 0,
		startOffset,
		highestHashedChunk = -1,
		signal,
		onChunkSent
	} = options;

	if (file.size === 0) {
		return 0;
	}

	let chunkSize = Math.min(INITIAL_CHUNK_SIZE, getTransportMaxPlainChunkBytes(transport));
	let chunkIndex = startChunkIndex;
	if (
		startChunkIndex > 0 &&
		(typeof startOffset !== 'number' || !Number.isFinite(startOffset) || startOffset < 0)
	) {
		throw new Error('Adaptive resume requires an explicit byteOffset.');
	}
	let offset =
		typeof startOffset === 'number' && startOffset >= 0
			? startOffset
			: 0;

	if (offset >= file.size) {
		return chunkIndex;
	}

	let windowStartTime = performance.now();
	let windowBytes = 0;

	while (offset < file.size) {
		if (signal?.aborted) {
			throw new DOMException('Transfer aborted', 'AbortError');
		}
		if (controller) {
			await controller.waitIfPaused(signal);
		}
		if (!transport.isOpen()) {
			throw new Error('Transport closed before transfer completed.');
		}

		if (transport.getBufferedAmount() > HIGH_WATER_MARK) {
			await waitForBufferDrain(transport, signal);
		}

		const maxForRoute = getTransportMaxPlainChunkBytes(transport);
		if (chunkSize > maxForRoute) {
			chunkSize = maxForRoute;
		}
		const now = performance.now();
		const windowElapsedMs = now - windowStartTime;
		if (windowElapsedMs >= THROUGHPUT_SCALE_WINDOW_MS) {
			const bps = (windowBytes / windowElapsedMs) * 1000;

			if (
				bps > THROUGHPUT_SCALE_THRESHOLD_BPS &&
				transport.getBufferedAmount() <= HIGH_WATER_MARK &&
				chunkSize < maxForRoute
			) {
				chunkSize = Math.min(chunkSize * 2, maxForRoute);
			}
			windowStartTime = now;
			windowBytes = 0;
		}

		const end = Math.min(offset + chunkSize, file.size);
		const plainBuffer = await file.slice(offset, end).arrayBuffer();
		const plainLen = plainBuffer.byteLength;

		if (controller) {
			await controller.consumeBandwidth(plainLen, signal);
			await controller.waitIfPaused(signal);
		}

		let hashedNewChunk = false;
		if (chunkIndex > highestHashedChunk) {
			await cryptoPool.updateHash(plainBuffer.slice(0));
			hashedNewChunk = true;
		}

		const encryptedBuffer = await cryptoPool.encryptChunk(chunkIndex, plainBuffer, offset);

		if (signal?.aborted) {
			throw new DOMException('Transfer aborted', 'AbortError');
		}
		if (!transport.isOpen()) {
			throw new Error('Transport closed during encryption.');
		}

		const encryptedCopy = options.needsEncryptedCopy ? encryptedBuffer.slice(0) : undefined;
		transport.send(encryptedBuffer);

		offset = end;
		windowBytes += plainLen;

		onChunkSent({
			chunkIndex,
			plainBytesInChunk: plainLen,
			totalPlainBytesSent: offset,
			chunkSize,
			hashedNewChunk,
			encryptedCopy
		});
		chunkIndex++;
	}

	return chunkIndex;
}

/**
 * Worker-driven transfer pump that prevents background/minimized tab timer clamping
 * by keeping slicing, adaptive chunk scaling, throttling, and encryption inside a Dedicated Worker.
 */
export async function streamFileEncryptedViaWorker(
	options: StreamChunksOptions
): Promise<{ totalChunks: number; blake3Hash: string | null }> {
	const {
		file,
		cryptoPool,
		rawKeyBytes,
		transport,
		controller,
		startChunkIndex = 0,
		startOffset = 0,
		highestHashedChunk = -1,
		signal,
		onChunkSent
	} = options;

	if (file.size === 0) {
		return { totalChunks: 0, blake3Hash: null };
	}

	if (typeof Worker === 'undefined' || !rawKeyBytes) {
		const totalChunks = await streamFileEncrypted(options);
		return { totalChunks, blake3Hash: null };
	}

	const worker = new Worker(new URL('../workers/transfer.worker.ts', import.meta.url), {
		type: 'module'
	});

	let detachHook: (() => void) | null = null;
	let pollTimer: ReturnType<typeof setInterval> | null = null;
	let safetyPollTimer: ReturnType<typeof setInterval> | null = null;
	let activeWaitPollTimer: ReturnType<typeof setInterval> | null = null;

	return new Promise((resolve, reject) => {
		let settled = false;
		const stopActiveWaitPoll = () => {
			if (activeWaitPollTimer) {
				clearInterval(activeWaitPollTimer);
				activeWaitPollTimer = null;
			}
		};
		const cleanup = () => {
			stopActiveWaitPoll();
			if (pollTimer) {
				clearInterval(pollTimer);
				pollTimer = null;
			}
			if (safetyPollTimer) {
				clearInterval(safetyPollTimer);
				safetyPollTimer = null;
			}
			pendingBatchItems.length = 0;
			pendingBatchBytes = 0;
			transport.setBufferLowListener?.(null);
			detachHook?.();
			signal?.removeEventListener('abort', onAbort);
			worker.terminate();
		};

		const onAbort = () => {
			if (settled) return;
			settled = true;
			try {
				worker.postMessage({ type: 'abort' });
			} catch {
				// ignore
			}
			cleanup();
			reject(new DOMException('Transfer aborted', 'AbortError'));
		};

		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener('abort', onAbort, { once: true });

		if (controller) {
			detachHook = controller.attachWorkerHook((cmd) => {
				if (cmd.type === 'set_speed_cap') {
					worker.postMessage({ type: 'set_speed_cap', mbps: cmd.mbps });
				} else if (cmd.type === 'flow_control') {
					worker.postMessage({
						type: 'flow_control',
						remotePaused: cmd.remotePaused,
						remoteMaxMbps: cmd.remoteMaxMbps
					});
				} else {
					worker.postMessage({ type: cmd.type });
				}
			});
			if (controller.paused) {
				worker.postMessage({ type: 'pause' });
			}
			if (controller.remotePaused || controller.remoteMaxMbps) {
				worker.postMessage({
					type: 'flow_control',
					remotePaused: controller.remotePaused,
					remoteMaxMbps: controller.remoteMaxMbps
				});
			}
		}

		const TX_CHUNK_SLOTS = 128;
		const TX_CHUNK_SLOT_BYTES = 256 * 1024;
		const TX_CHUNK_DATA_BASE = 8192;
		let txChunkCtrl: Int32Array | null = null;
		let txChunkU8: Uint8Array | null = null;
		let txChunkReadSlot = 0;
		let maxReportedPlainBytesSent = startOffset;
		// Strictly non-shared single reusable 256 KB staging buffer for synchronous dc.send()
		let dcStaging: Uint8Array<ArrayBuffer> | null = null;

		const pendingBatchItems: {
			chunkIndex: number;
			plainBytesInChunk: number;
			totalPlainBytesSent: number;
			chunkSize: number;
			hashedNewChunk: boolean;
			buffer: ArrayBuffer;
			byteLength: number;
			pooled: boolean;
			encryptedCopy?: ArrayBuffer;
		}[] = [];
		let pendingBatchBytes = 0;

		const computeWireFlushedBytes = (rawTotalPlainBytesSent: number): number => {
			const flushed = Math.max(0, rawTotalPlainBytesSent - transport.getBufferedAmount());
			maxReportedPlainBytesSent = Math.max(
				maxReportedPlainBytesSent,
				Math.min(file.size, flushed)
			);
			return maxReportedPlainBytesSent;
		};

		const getQueuedTxChunkSabBytes = (): number => {
			if (!txChunkCtrl) return 0;
			let queued = 0;
			for (let i = 0; i < TX_CHUNK_SLOTS; i++) {
				const slot = (txChunkReadSlot + i) % TX_CHUNK_SLOTS;
				if (Atomics.load(txChunkCtrl, slot) !== 1) break;
				queued += txChunkCtrl[128 + slot];
			}
			return queued;
		};

		const drainPendingBatchItems = (): number => {
			if (settled || pendingBatchItems.length === 0 || !transport.isOpen()) return 0;
			const isLan = transport.getActiveRoute() === 'LOCAL LAN';
			const recycledBuffers: ArrayBuffer[] = [];
			const emitted: {
				chunkIndex: number;
				plainBytesInChunk: number;
				totalPlainBytesSent: number;
				chunkSize: number;
				hashedNewChunk: boolean;
				encryptedCopy?: ArrayBuffer;
			}[] = [];

			while (!settled && pendingBatchItems.length > 0 && transport.isOpen()) {
				const next = pendingBatchItems[0];
				if (isLan) {
					const headroom = transport.getAvailableHeadroomBytes?.() ?? 10 * 1024 * 1024;
					if (headroom < next.byteLength) break;
				}
				pendingBatchItems.shift();
				pendingBatchBytes = Math.max(0, pendingBatchBytes - next.byteLength);
				try {
					if (next.byteLength < next.buffer.byteLength) {
						transport.send(new Uint8Array(next.buffer, 0, next.byteLength));
					} else {
						transport.send(next.buffer);
					}
					if (next.pooled && !options.needsEncryptedCopy) {
						recycledBuffers.push(next.buffer);
					}
					emitted.push({
						chunkIndex: next.chunkIndex,
						plainBytesInChunk: next.plainBytesInChunk,
						totalPlainBytesSent: next.totalPlainBytesSent,
						chunkSize: next.chunkSize,
						hashedNewChunk: next.hashedNewChunk,
						encryptedCopy: next.encryptedCopy
					});
				} catch (err) {
					settled = true;
					cleanup();
					reject(err instanceof Error ? err : new Error('Transport send failed.'));
					return emitted.length;
				}
			}

			if (recycledBuffers.length > 0) {
				worker.postMessage({ type: 'recycle_buffers', buffers: recycledBuffers }, recycledBuffers);
			}
			for (let i = 0; i < emitted.length; i++) {
				const item = emitted[i];
				onChunkSent({
					chunkIndex: item.chunkIndex,
					plainBytesInChunk: item.plainBytesInChunk,
					totalPlainBytesSent: computeWireFlushedBytes(item.totalPlainBytesSent),
					chunkSize: item.chunkSize,
					hashedNewChunk: item.hashedNewChunk,
					encryptedCopy: item.encryptedCopy
				});
			}
			return emitted.length;
		};

		const drainSabTxRing = (): number => {
			if (settled || !txChunkCtrl || !txChunkU8 || !transport.isOpen()) return 0;
			if (!dcStaging) {
				dcStaging = new Uint8Array(new ArrayBuffer(TX_CHUNK_SLOT_BYTES));
			}
			let sentCount = 0;
			const isLan = transport.getActiveRoute() === 'LOCAL LAN';
			while (!settled && transport.isOpen()) {
				const slot = txChunkReadSlot % TX_CHUNK_SLOTS;
				if (Atomics.load(txChunkCtrl, slot) !== 1) break;
				const frameLen = txChunkCtrl[128 + slot];
				if (isLan) {
					const headroom = transport.getAvailableHeadroomBytes?.() ?? 10 * 1024 * 1024;
					if (headroom < frameLen) break;
				}
				const srcOffset = TX_CHUNK_DATA_BASE + slot * TX_CHUNK_SLOT_BYTES;
				dcStaging.set(txChunkU8.subarray(srcOffset, srcOffset + frameLen), 0);
				try {
					transport.send(dcStaging.subarray(0, frameLen));
				} catch (err) {
					settled = true;
					cleanup();
					reject(err instanceof Error ? err : new Error('Transport send failed.'));
					return sentCount;
				}
				Atomics.store(txChunkCtrl, slot, 0);
				Atomics.notify(txChunkCtrl, slot, 1);
				txChunkReadSlot++;
				sentCount++;
			}
			if (sentCount > 0) {
				worker.postMessage({ type: 'sab_tx_consumed' });
			}
			return sentCount;
		};

		const pushTransportState = () => {
			if (settled) return;
			drainSabTxRing();
			drainPendingBatchItems();
			const bufferedAmount = transport.getBufferedAmount();
			const route = transport.getActiveRoute();
			const rawHeadroom = transport.getAvailableHeadroomBytes?.() ?? null;
			const queuedSabBytes = getQueuedTxChunkSabBytes();
			const totalQueuedMainBytes = queuedSabBytes + pendingBatchBytes;
			const availableHeadroomBytes =
				rawHeadroom !== null ? Math.max(0, rawHeadroom - totalQueuedMainBytes) : null;
			const poolCount = transport.getPoolCount?.() ?? 3;
			const hasQueuedSabSlots = queuedSabBytes > 0;
			if (
				activeWaitPollTimer &&
				!hasQueuedSabSlots &&
				pendingBatchBytes === 0 &&
				bufferedAmount <= LOW_WATER_MARK
			) {
				stopActiveWaitPoll();
			}
			worker.postMessage({
				type: 'transport_state',
				bufferedAmount: bufferedAmount + totalQueuedMainBytes,
				activeRoute: route,
				open: transport.isOpen(),
				maxPlainChunkBytes: getTransportMaxPlainChunkBytes(transport),
				availableHeadroomBytes,
				recommendedChunkBytes: transport.getRecommendedChunkBytes?.() ?? null,
				poolCount
			});
		};

		const setActiveWaitPolling = (active: boolean) => {
			if (settled) return;
			if (active) {
				if (!activeWaitPollTimer && typeof transport.setBufferLowListener === 'function') {
					activeWaitPollTimer = setInterval(pushTransportState, 8);
					pushTransportState();
				}
			} else {
				stopActiveWaitPoll();
			}
		};

		if (typeof transport.setBufferLowListener === 'function') {
			transport.setBufferLowListener(pushTransportState);
			// Gentle 250ms missed-wakeup safety net if a browser/WebKit omits onbufferedamountlow
			safetyPollTimer = setInterval(() => {
				if (!settled && !activeWaitPollTimer && transport.getBufferedAmount() > 0) {
					pushTransportState();
				}
			}, 250);
		} else {
			// Fallback lightweight poll ONLY for transports without native onbufferedamountlow (WebSocket / WebTransport)
			pollTimer = setInterval(pushTransportState, 50);
		}

		worker.onmessage = (
			event: MessageEvent<{
				type: string;
				active?: boolean;
				txChunkSab?: SharedArrayBuffer;
				chunkIndex?: number;
				plainBytesInChunk?: number;
				totalPlainBytesSent?: number;
				chunkSize?: number;
				hashedNewChunk?: boolean;
				telemetry?: {
					diskReadMs: number;
					cryptoMs: number;
					backpressureStallMs: number;
					allocMode: 'SAB RING' | 'POOL ZERO-GC';
				};
				buffer?: ArrayBuffer;
				items?: {
					chunkIndex: number;
					plainBytesInChunk: number;
					totalPlainBytesSent: number;
					chunkSize: number;
					hashedNewChunk: boolean;
					buffer: ArrayBuffer;
					byteLength?: number;
					pooled?: boolean;
				}[];
				chunksDelta?: number;
				totalChunks?: number;
				blake3Hash?: string;
				message?: string;
			}>
		) => {
			if (settled) return;
			const msg = event.data;

			if (msg.type === 'sab_tx_init' && msg.txChunkSab) {
				txChunkCtrl = new Int32Array(msg.txChunkSab, 0, 1024);
				txChunkU8 = new Uint8Array(msg.txChunkSab);
				txChunkReadSlot = 0;
				return;
			}

			if (msg.type === 'sab_tx_wake') {
				drainSabTxRing();
				if (txChunkCtrl && Atomics.load(txChunkCtrl, txChunkReadSlot % TX_CHUNK_SLOTS) === 1) {
					setActiveWaitPolling(true);
				}
				pushTransportState();
				return;
			}

			if (msg.type === 'backpressure_wait') {
				setActiveWaitPolling(Boolean(msg.active));
				return;
			}

			if (msg.type === 'stats_telemetry' && msg.telemetry) {
				options.onWorkerTelemetry?.(msg.telemetry);
				return;
			}

			if (msg.type === 'stats_progress') {
				if (msg.telemetry) {
					options.onWorkerTelemetry?.(msg.telemetry);
				}
				const flushedBytes = computeWireFlushedBytes(msg.totalPlainBytesSent ?? 0);
				if (options.onStatsProgress) {
					options.onStatsProgress({
						chunksDelta: msg.chunksDelta ?? 0,
						totalPlainBytesSent: flushedBytes,
						chunkSize: msg.chunkSize ?? INITIAL_CHUNK_SIZE,
						telemetry: msg.telemetry
					});
				} else {
					onChunkSent({
						chunkIndex: 0,
						plainBytesInChunk: 0,
						totalPlainBytesSent: flushedBytes,
						chunkSize: msg.chunkSize ?? INITIAL_CHUNK_SIZE,
						hashedNewChunk: true
					});
				}
				return;
			}

			if (msg.type === 'chunks_batch' && Array.isArray(msg.items)) {
				if (!transport.isOpen()) {
					settled = true;
					cleanup();
					reject(new Error('Transport closed while sending encrypted chunk.'));
					return;
				}
				for (const item of msg.items) {
					const frameLen =
						typeof item.byteLength === 'number'
							? item.byteLength
							: item.buffer.byteLength;
					pendingBatchItems.push({
						chunkIndex: item.chunkIndex,
						plainBytesInChunk: item.plainBytesInChunk,
						totalPlainBytesSent: item.totalPlainBytesSent,
						chunkSize: item.chunkSize,
						hashedNewChunk: item.hashedNewChunk,
						buffer: item.buffer,
						byteLength: frameLen,
						pooled: Boolean(item.pooled),
						encryptedCopy: options.needsEncryptedCopy ? item.buffer.slice(0) : undefined
					});
					pendingBatchBytes += frameLen;
				}
				drainPendingBatchItems();
				if (pendingBatchItems.length > 0) {
					setActiveWaitPolling(true);
				}
				pushTransportState();
				return;
			}

			if (msg.type === 'chunk_ready' && msg.buffer) {
				if (!transport.isOpen()) {
					settled = true;
					cleanup();
					reject(new Error('Transport closed while sending encrypted chunk.'));
					return;
				}
				const encryptedCopy = options.needsEncryptedCopy ? msg.buffer.slice(0) : undefined;
				try {
					transport.send(msg.buffer);
				} catch (err) {
					settled = true;
					cleanup();
					reject(err instanceof Error ? err : new Error('Transport send failed.'));
					return;
				}
				pushTransportState();
				onChunkSent({
					chunkIndex: msg.chunkIndex ?? 0,
					plainBytesInChunk: msg.plainBytesInChunk ?? 0,
					totalPlainBytesSent: computeWireFlushedBytes(msg.totalPlainBytesSent ?? 0),
					chunkSize: msg.chunkSize ?? INITIAL_CHUNK_SIZE,
					hashedNewChunk: Boolean(msg.hashedNewChunk),
					encryptedCopy
				});
				return;
			}

			if (msg.type === 'completed') {
				const finishCompleted = async () => {
					while (
						!settled &&
						transport.isOpen() &&
						((txChunkCtrl && Atomics.load(txChunkCtrl, txChunkReadSlot % TX_CHUNK_SLOTS) === 1) ||
							pendingBatchItems.length > 0)
					) {
						drainSabTxRing();
						drainPendingBatchItems();
						const sabHasMore =
							txChunkCtrl !== null &&
							Atomics.load(txChunkCtrl, txChunkReadSlot % TX_CHUNK_SLOTS) === 1;
						if (!sabHasMore && pendingBatchItems.length === 0) break;
						await new Promise((r) => setTimeout(r, 8));
					}
					const drainDeadline = performance.now() + 15_000;
					while (
						!settled &&
						transport.isOpen() &&
						transport.getBufferedAmount() > 0 &&
						performance.now() < drainDeadline
					) {
						const wireFlushed = computeWireFlushedBytes(file.size);
						options.onStatsProgress?.({
							chunksDelta: 0,
							totalPlainBytesSent: wireFlushed,
							chunkSize: transport.getRecommendedChunkBytes?.() ?? INITIAL_CHUNK_SIZE
						});
						await new Promise((r) => setTimeout(r, 20));
					}
					if (!settled && transport.getBufferedAmount() === 0) {
						options.onStatsProgress?.({
							chunksDelta: 0,
							totalPlainBytesSent: file.size,
							chunkSize: transport.getRecommendedChunkBytes?.() ?? INITIAL_CHUNK_SIZE
						});
					}
					if (settled) return;
					settled = true;
					cleanup();
					resolve({
						totalChunks: msg.totalChunks ?? 0,
						blake3Hash: msg.blake3Hash ?? null
					});
				};
				void finishCompleted();
				return;
			}

			if (msg.type === 'aborted') {
				settled = true;
				cleanup();
				reject(new DOMException('Transfer aborted', 'AbortError'));
				return;
			}

			if (msg.type === 'error') {
				settled = true;
				cleanup();
				reject(new Error(msg.message || 'Transfer worker failed.'));
			}
		};

		worker.onerror = (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(new Error(err.message || 'Transfer worker crashed.'));
		};

		const keyCopy = rawKeyBytes.slice(0);
		const senderPorts = cryptoPool.createSenderPorts();
		const transfers: Transferable[] = [keyCopy];
		if (senderPorts) {
			transfers.push(senderPorts.hashPort, ...senderPorts.encryptPorts);
		}
		worker.postMessage(
			{
				type: 'start',
				file,
				rawKeyBytes: keyCopy,
				startChunkIndex,
				startOffset,
				highestHashedChunk,
				speedCapMBps: controller?.speedCapMBps ?? 0,
				remotePaused: controller?.remotePaused ?? false,
				remoteMaxMbps: controller?.remoteMaxMbps ?? null,
				activeRoute: transport.getActiveRoute(),
				bufferedAmount: transport.getBufferedAmount(),
				maxPlainChunkBytes: getTransportMaxPlainChunkBytes(transport),
				availableHeadroomBytes: transport.getAvailableHeadroomBytes?.() ?? null,
				recommendedChunkBytes: transport.getRecommendedChunkBytes?.() ?? null,
				poolCount: transport.getPoolCount?.() ?? 3,
				hashPort: senderPorts?.hashPort,
				encryptPorts: senderPorts?.encryptPorts,
				relayConfig: options.relayConfig ?? null,
				needsEncryptedCopy: Boolean(options.needsEncryptedCopy),
				dtlsNative: Boolean(options.dtlsNative)
			},
			transfers
		);
	});
}

export interface StreamZipOptions {
	entries: ZipInputEntry[];
	cryptoPool: CryptoWorkerPool;
	transport: ChunkTransport;
	controller?: TransferController;
	signal?: AbortSignal;
	onChunkSent: (info: {
		chunkIndex: number;
		zipBytesInChunk: number;
		totalZipBytesSent: number;
	}) => void;
}

export async function streamZipEncrypted(
	options: StreamZipOptions
): Promise<{ totalChunks: number; totalZipBytes: number }> {
	const { entries, cryptoPool, transport, controller, signal, onChunkSent } = options;

	const zipWorker = new Worker(new URL('../workers/zip.worker.ts', import.meta.url), {
		type: 'module'
	});

	const chunkQueue: ArrayBuffer[] = [];
	let zipEnded = false;
	let zipError: Error | null = null;
	let queuePaused = false;
	let notifyConsumer: (() => void) | null = null;

	const wakeConsumer = () => {
		if (notifyConsumer) {
			const fn = notifyConsumer;
			notifyConsumer = null;
			fn();
		}
	};

	const abortListener = () => {
		zipWorker.postMessage({ type: 'abort' });
		wakeConsumer();
	};
	signal?.addEventListener('abort', abortListener, { once: true });

	zipWorker.onmessage = (event: MessageEvent<{ type: string; buffer?: ArrayBuffer; message?: string }>) => {
		const msg = event.data;
		if (msg.type === 'chunk' && msg.buffer) {
			chunkQueue.push(msg.buffer);
			if (chunkQueue.length >= 8 && !queuePaused) {
				queuePaused = true;
				zipWorker.postMessage({ type: 'pause' });
			}
			wakeConsumer();
		} else if (msg.type === 'end') {
			zipEnded = true;
			wakeConsumer();
		} else if (msg.type === 'error') {
			zipError = new Error(msg.message || 'Folder zip error.');
			wakeConsumer();
		}
	};

	zipWorker.onerror = (err) => {
		zipError = new Error(err.message || 'Zip worker crashed.');
		wakeConsumer();
	};

	zipWorker.postMessage({ type: 'start', entries });

	let chunkIndex = 0;
	let totalZipBytes = 0;

	try {
		while (true) {
			if (signal?.aborted) {
				throw new DOMException('Transfer aborted', 'AbortError');
			}
			if (zipError) throw zipError;

			if (chunkQueue.length === 0) {
				if (zipEnded) break;
				await new Promise<void>((resolve) => {
					notifyConsumer = resolve;
				});
				continue;
			}

			const rawZipBuf = chunkQueue.shift()!;
			if (queuePaused && chunkQueue.length <= 2) {
				queuePaused = false;
				zipWorker.postMessage({ type: 'resume' });
			}

			// Slice emitted ZIP buffer into max 256 KB network frames
			let pos = 0;
			while (pos < rawZipBuf.byteLength) {
				if (signal?.aborted) {
					throw new DOMException('Transfer aborted', 'AbortError');
				}
				if (controller) {
					await controller.waitIfPaused(signal);
				}
				if (!transport.isOpen()) {
					throw new Error('Transport closed during folder stream.');
				}
				if (transport.getBufferedAmount() > HIGH_WATER_MARK) {
					await waitForBufferDrain(transport, signal);
				}

				const zipSliceCap = getTransportMaxPlainChunkBytes(transport);
				const sliceEnd = Math.min(pos + zipSliceCap, rawZipBuf.byteLength);
				const part = rawZipBuf.slice(pos, sliceEnd);
				const partLen = part.byteLength;

				if (controller) {
					await controller.consumeBandwidth(partLen, signal);
					await controller.waitIfPaused(signal);
				}

				await cryptoPool.updateHash(part.slice(0));
				const encrypted = await cryptoPool.encryptChunk(chunkIndex, part, totalZipBytes);

				if (signal?.aborted) {
					throw new DOMException('Transfer aborted', 'AbortError');
				}
				transport.send(encrypted);

				pos = sliceEnd;
				totalZipBytes += partLen;
				onChunkSent({
					chunkIndex,
					zipBytesInChunk: partLen,
					totalZipBytesSent: totalZipBytes
				});
				chunkIndex++;
			}
		}

		return { totalChunks: chunkIndex, totalZipBytes };
	} finally {
		signal?.removeEventListener('abort', abortListener);
		zipWorker.postMessage({ type: 'abort' });
		zipWorker.terminate();
	}
}
