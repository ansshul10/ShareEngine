import { deflateSync } from 'fflate';
import { createBLAKE3, type IHasher } from 'hash-wasm';

const INITIAL_CHUNK_SIZE = 60 * 1024;
const P2P_MAX_CHUNK_SIZE = 240 * 1024;
const LAN_MAX_CHUNK_SIZE = 512 * 1024;
const HIGH_WATER_MARK = 8 * 1024 * 1024;
const LOW_WATER_MARK = 4 * 1024 * 1024;
const THROUGHPUT_SCALE_THRESHOLD_BPS = 1 * 1024 * 1024;
const THROUGHPUT_SCALE_WINDOW_MS = 400;
const ENCRYPT_PIPELINE_DEPTH = 4;

const IV_LENGTH = 12;
const HEADER_LENGTH = 4;
const SALT_LENGTH = 8;
const FLAG_RAW = 0x00;
const FLAG_DEFLATE = 0x01;

const SKIP_COMPRESSION_EXTENSIONS = new Set([
	'mp4',
	'mkv',
	'mov',
	'avi',
	'webm',
	'm4v',
	'jpg',
	'jpeg',
	'png',
	'webp',
	'gif',
	'avif',
	'zip',
	'rar',
	'7z',
	'gz',
	'bz2',
	'xz',
	'zst',
	'pdf',
	'mp3',
	'aac',
	'flac',
	'ogg',
	'm4a',
	'woff2'
]);

function isCompressibleFile(fileName: string, mimeType: string): boolean {
	const dot = fileName.lastIndexOf('.');
	if (dot >= 0) {
		const ext = fileName.slice(dot + 1).toLowerCase();
		if (SKIP_COMPRESSION_EXTENSIONS.has(ext)) return false;
	}
	const mime = mimeType.toLowerCase();
	if (
		mime.startsWith('video/') ||
		mime.startsWith('image/') ||
		mime.startsWith('audio/') ||
		mime === 'application/zip' ||
		mime === 'application/pdf' ||
		mime === 'application/x-7z-compressed'
	) {
		return false;
	}
	return true;
}

type ActiveRoute =
	| 'P2P DIRECT'
	| 'LOCAL LAN'
	| 'STEALTH RELAY'
	| 'WEBTRANSPORT QUIC'
	| 'SWARM MESH'
	| 'NEGOTIATING';

type TransferWorkerInbound =
	| {
			type: 'start';
			file: File;
			rawKeyBytes: ArrayBuffer;
			startChunkIndex: number;
			startOffset: number;
			highestHashedChunk: number;
			speedCapMBps: number;
			activeRoute: ActiveRoute;
			bufferedAmount: number;
			maxPlainChunkBytes?: number;
	  }
	| {
			type: 'transport_state';
			bufferedAmount: number;
			activeRoute: ActiveRoute;
			open: boolean;
			maxPlainChunkBytes?: number;
	  }
	| { type: 'pause' }
	| { type: 'resume' }
	| { type: 'set_speed_cap'; mbps: number }
	| { type: 'abort' };

interface WorkerScope {
	onmessage: ((event: MessageEvent<TransferWorkerInbound>) => void) | null;
	postMessage(message: unknown, transfer?: Transferable[]): void;
}

const workerSelf = self as unknown as WorkerScope;

let aborted = false;
let paused = false;
let transportOpen = true;
let bufferedAmount = 0;
let activeRoute: ActiveRoute = 'P2P DIRECT';
let maxPlainChunkBytes = P2P_MAX_CHUNK_SIZE;
let speedCapMBps = 0;
let wakeSignal: (() => void) | null = null;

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

async function encryptPayload(
	key: CryptoKey,
	chunkIndex: number,
	plainBuffer: ArrayBuffer,
	shouldCompress: boolean
): Promise<ArrayBuffer> {
	const rawBytes = new Uint8Array(plainBuffer);
	let payload: Uint8Array;

	if (shouldCompress && rawBytes.byteLength > 64) {
		const deflated = deflateSync(rawBytes, { level: 1 });
		if (deflated.byteLength + 1 < rawBytes.byteLength) {
			payload = new Uint8Array(1 + deflated.byteLength);
			payload[0] = FLAG_DEFLATE;
			payload.set(deflated, 1);
		} else {
			payload = new Uint8Array(1 + rawBytes.byteLength);
			payload[0] = FLAG_RAW;
			payload.set(rawBytes, 1);
		}
	} else {
		payload = new Uint8Array(1 + rawBytes.byteLength);
		payload[0] = FLAG_RAW;
		payload.set(rawBytes, 1);
	}

	const iv = new Uint8Array(IV_LENGTH);
	new DataView(iv.buffer).setUint32(0, chunkIndex >>> 0, false);
	iv.set(crypto.getRandomValues(new Uint8Array(SALT_LENGTH)), HEADER_LENGTH);

	const aad = iv.subarray(0, HEADER_LENGTH);
	const encrypted = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: aad },
		key,
		payload as BufferSource
	);

	const out = new Uint8Array(IV_LENGTH + encrypted.byteLength);
	out.set(iv, 0);
	out.set(new Uint8Array(encrypted), IV_LENGTH);
	return out.buffer;
}

interface ScheduledBatch {
	slices: { chunkIndex: number; end: number }[];
	readPromise: Promise<ArrayBuffer[]>;
	nextOffset: number;
	nextChunkIndex: number;
}

function scheduleReadBatch(
	file: File,
	startOffset: number,
	startChunkIndex: number,
	batchSize: number,
	sliceBytes: number
): ScheduledBatch {
	const slices: { chunkIndex: number; end: number }[] = [];
	const readPromises: Promise<ArrayBuffer>[] = [];
	let curOffset = startOffset;
	let curIdx = startChunkIndex;

	while (slices.length < batchSize && curOffset < file.size) {
		const end = Math.min(curOffset + sliceBytes, file.size);
		slices.push({ chunkIndex: curIdx, end });
		readPromises.push(file.slice(curOffset, end).arrayBuffer());
		curOffset = end;
		curIdx++;
	}

	return {
		slices,
		readPromise: Promise.all(readPromises),
		nextOffset: curOffset,
		nextChunkIndex: curIdx
	};
}

async function runTransferLoop(msg: Extract<TransferWorkerInbound, { type: 'start' }>): Promise<void> {
	aborted = false;
	paused = false;
	transportOpen = true;
	bufferedAmount = msg.bufferedAmount;
	activeRoute = msg.activeRoute;
	maxPlainChunkBytes = Math.max(16 * 1024, msg.maxPlainChunkBytes ?? P2P_MAX_CHUNK_SIZE);
	speedCapMBps = msg.speedCapMBps;

	const key = await crypto.subtle.importKey(
		'raw',
		msg.rawKeyBytes,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt']
	);
	const fileCompressible = isCompressibleFile(msg.file.name, msg.file.type);
	const hasher: IHasher = await createBLAKE3(256);
	hasher.init();

	const getEffectiveCeiling = (): number => {
		const routeCeiling =
			activeRoute === 'LOCAL LAN' ? LAN_MAX_CHUNK_SIZE : P2P_MAX_CHUNK_SIZE;
		return Math.max(16 * 1024, Math.min(routeCeiling, maxPlainChunkBytes));
	};

	const startCeiling = getEffectiveCeiling();
	let chunkSize =
		activeRoute === 'LOCAL LAN'
			? startCeiling
			: Math.min(INITIAL_CHUNK_SIZE, startCeiling);
	let chunkIndex = msg.startChunkIndex;
	let offset = msg.startOffset;
	let highestHashed = msg.highestHashedChunk;

	// If resuming mid-file, quickly stream prior bytes through BLAKE3 in 4 MB slabs
	// so the final EOF digest covers the complete file deterministically.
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

	// Token-bucket bandwidth limiter state inside unthrottled worker thread
	let bucketBytes = 0;
	let lastBucketRefill = performance.now();
	let prefetchedBatch: ScheduledBatch | null = null;

	while (offset < msg.file.size) {
		if (aborted) {
			workerSelf.postMessage({ type: 'aborted' });
			return;
		}
		if (!transportOpen) {
			throw new Error('Transport closed before transfer completed.');
		}

		while (paused && !aborted) {
			await waitForWake(200);
			lastBucketRefill = performance.now();
			bucketBytes = 0;
		}
		if (aborted) {
			workerSelf.postMessage({ type: 'aborted' });
			return;
		}

		if (bufferedAmount > HIGH_WATER_MARK) {
			while (bufferedAmount > LOW_WATER_MARK && transportOpen && !aborted) {
				await waitForWake(50);
			}
			if (!transportOpen) {
				throw new Error('Transport closed while draining send buffer.');
			}
			if (aborted) {
				workerSelf.postMessage({ type: 'aborted' });
				return;
			}
		}

		const effectiveCeiling = getEffectiveCeiling();
		if (activeRoute === 'LOCAL LAN' || chunkSize > effectiveCeiling) {
			chunkSize = effectiveCeiling;
		}

		const now = performance.now();
		const windowElapsedMs = now - windowStart;
		if (windowElapsedMs >= THROUGHPUT_SCALE_WINDOW_MS) {
			const bps = (windowBytes / windowElapsedMs) * 1000;
			if (
				bps > THROUGHPUT_SCALE_THRESHOLD_BPS &&
				bufferedAmount <= HIGH_WATER_MARK &&
				chunkSize < effectiveCeiling
			) {
				chunkSize = Math.min(chunkSize * 2, effectiveCeiling);
			}
			windowStart = now;
			windowBytes = 0;
		}

		const batchTarget = speedCapMBps > 0 ? 1 : ENCRYPT_PIPELINE_DEPTH;
		let currentBatch: ScheduledBatch;
		if (prefetchedBatch && (speedCapMBps === 0 || prefetchedBatch.slices.length === 1)) {
			currentBatch = prefetchedBatch;
			prefetchedBatch = null;
		} else {
			prefetchedBatch = null;
			currentBatch = scheduleReadBatch(
				msg.file,
				offset,
				chunkIndex,
				batchTarget,
				chunkSize
			);
		}

		const plainBuffers = await currentBatch.readPromise;
		if (aborted) {
			workerSelf.postMessage({ type: 'aborted' });
			return;
		}

		// Apply token-bucket pacing on single-slice batches when speed limit is active
		if (speedCapMBps > 0 && plainBuffers.length > 0) {
			const pacedBytes = plainBuffers[0].byteLength;
			const bucketMax = Math.max(speedCapMBps * 1024 * 1024 * 0.5, P2P_MAX_CHUNK_SIZE);
			while (!aborted && !paused && speedCapMBps > 0) {
				const t = performance.now();
				const elapsedSec = Math.max(0, (t - lastBucketRefill) / 1000);
				lastBucketRefill = t;
				bucketBytes = Math.min(bucketMax, bucketBytes + elapsedSec * (speedCapMBps * 1024 * 1024));
				if (bucketBytes >= pacedBytes) {
					bucketBytes -= pacedBytes;
					break;
				}
				const deficit = pacedBytes - bucketBytes;
				const waitMs = Math.max(4, Math.min(100, Math.ceil((deficit / (speedCapMBps * 1024 * 1024)) * 1000)));
				await waitForWake(waitMs);
			}
			if (aborted) {
				workerSelf.postMessage({ type: 'aborted' });
				return;
			}
		}

		// Overlap disk I/O for batch N+1 with BLAKE3 hashing + AES-GCM encryption of batch N
		const nextCeiling = getEffectiveCeiling();
		const nextSliceSize =
			activeRoute === 'LOCAL LAN' ? nextCeiling : Math.min(chunkSize, nextCeiling);
		if (
			speedCapMBps === 0 &&
			!paused &&
			bufferedAmount <= HIGH_WATER_MARK &&
			currentBatch.nextOffset < msg.file.size
		) {
			prefetchedBatch = scheduleReadBatch(
				msg.file,
				currentBatch.nextOffset,
				currentBatch.nextChunkIndex,
				ENCRYPT_PIPELINE_DEPTH,
				nextSliceSize
			);
		}

		const allowCompression = fileCompressible && activeRoute !== 'LOCAL LAN';
		const slices = currentBatch.slices;
		const hashedFlags: boolean[] = new Array(slices.length).fill(false);
		const encryptJobs: Promise<ArrayBuffer>[] = new Array(slices.length);
		for (let i = 0; i < slices.length; i++) {
			const slice = slices[i];
			const plainBuf = plainBuffers[i];
			if (slice.chunkIndex > highestHashed) {
				hasher.update(new Uint8Array(plainBuf));
				highestHashed = slice.chunkIndex;
				hashedFlags[i] = true;
			}
			encryptJobs[i] = encryptPayload(key, slice.chunkIndex, plainBuf, allowCompression);
		}

		const encryptedBuffers = await Promise.all(encryptJobs);
		if (aborted) {
			workerSelf.postMessage({ type: 'aborted' });
			return;
		}
		if (!transportOpen) {
			throw new Error('Transport closed during encryption.');
		}

		for (let i = 0; i < slices.length; i++) {
			const slice = slices[i];
			const plainLen = plainBuffers[i].byteLength;
			const encryptedBuffer = encryptedBuffers[i];
			offset = slice.end;
			windowBytes += plainLen;
			bufferedAmount += encryptedBuffer.byteLength;

			workerSelf.postMessage(
				{
					type: 'chunk_ready',
					chunkIndex: slice.chunkIndex,
					plainBytesInChunk: plainLen,
					totalPlainBytesSent: offset,
					chunkSize,
					hashedNewChunk: hashedFlags[i],
					buffer: encryptedBuffer
				},
				[encryptedBuffer]
			);
		}
		chunkIndex = currentBatch.nextChunkIndex;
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
		bufferedAmount = msg.bufferedAmount;
		activeRoute = msg.activeRoute;
		transportOpen = msg.open;
		if (typeof msg.maxPlainChunkBytes === 'number' && msg.maxPlainChunkBytes >= 16_384) {
			maxPlainChunkBytes = msg.maxPlainChunkBytes;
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

	if (msg.type === 'abort') {
		aborted = true;
		paused = false;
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
