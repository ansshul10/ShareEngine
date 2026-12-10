import { createBLAKE3, type IHasher } from 'hash-wasm';
import {
	decodeRawLanFrame,
	FLAG_DTLS_NATIVE,
	RAW_LAN_HEADER_LENGTH,
	RX_SAB_HEADER_BYTES,
	RX_SAB_SLOT_STRIDE
} from '../engine/wireFrame.ts';

interface SyncAccessHandleLike {
	write(buffer: ArrayBufferView, options?: { at?: number }): number;
	read(buffer: ArrayBufferView, options?: { at?: number }): number;
	getSize?(): number;
	flush(): void;
	close(): void;
	truncate?(newSize: number): void;
}

type OpfsWorkerMsg =
	| {
			type: 'open';
			id: number;
			tempName: string;
			generation?: number;
			startOffset?: number;
			expectedFileSize?: number;
			flushTargetBytes?: number;
	  }
	| {
			type: 'open_fs_access';
			id: number;
			fileHandle: FileSystemFileHandle;
			generation?: number;
			startOffset?: number;
			expectedFileSize?: number;
			flushTargetBytes?: number;
	  }
	| {
			type: 'bind_rx_sab';
			sab: SharedArrayBuffer;
			slotCount: number;
			generation?: number;
	  }
	| { type: 'write'; id: number; offset?: number; generation?: number; buffer: ArrayBuffer }
	| { type: 'write_raw_batch'; buffers: ArrayBuffer[]; generation?: number }
	| { type: 'bind_decrypt_port'; port: MessagePort }
	| { type: 'set_start_offset'; startOffset: number; generation?: number }
	| { type: 'verifyBlake3'; id: number; fileSize?: number }
	| { type: 'finish'; id: number }
	| { type: 'abort'; id: number };

type DirectPortMsg =
	| {
			type: 'write';
			generation?: number;
			chunkIndex?: number;
			offset: number;
			buffer: ArrayBuffer;
	  }
	| { type: 'barrier'; ackPort: MessagePort };

interface WorkerScope {
	onmessage: ((event: MessageEvent<OpfsWorkerMsg>) => void) | null;
	postMessage(message: unknown, transfer?: Transferable[]): void;
}

const workerSelf = self as unknown as WorkerScope;

const VERIFY_SLAB_BYTES = 4 * 1024 * 1024;
const STALE_GAP_FLUSH_MS = 250;
const LAN_GAP_HOLD_MS = 800; // Preserve in-flight BLAKE3 across transient multi-PC jitter while preventing 3s gap freezes
const IS_MOBILE_WORKER =
	typeof navigator !== 'undefined' &&
	/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
const FAST_GAP_RING_BYTES = (IS_MOBILE_WORKER ? 16 : 28) * 1024 * 1024;
const MAX_RING_BYTES = IS_MOBILE_WORKER ? 40 * 1024 * 1024 : 64 * 1024 * 1024;
const MAX_SLAB_BYTES = 16 * 1024 * 1024;
const WRITABLE_SLAB_COUNT = 4;
const WRITABLE_INFLIGHT_CUSHION_BYTES = 32 * 1024 * 1024;
const DEFAULT_FLUSH_TARGET_BYTES = 4 * 1024 * 1024;

interface ByteRange {
	start: number;
	end: number;
}

interface PendingRingEntry {
	bytes: Uint8Array;
	sabSlot: number; // >= 0 when backed directly by rxSab slot (zero copy until coalesced)
}

let activeTempName: string | null = null;
let syncHandle: SyncAccessHandleLike | null = null;
let activeFsHandle: FileSystemFileHandle | null = null;
let writableStream: FileSystemWritableFileStream | null = null;
let writableQueue: Promise<void> = Promise.resolve();
let writeOffset = 0;
let maxWrittenEnd = 0;
let activeGeneration = 0;
let blake3Hasher: IHasher | null = null;
const boundPorts: MessagePort[] = [];

// Coalescing ring buffer state
let flushTargetBytes = DEFAULT_FLUSH_TARGET_BYTES;
let nextContiguousOffset = 0;
let ringQueuedBytes = 0;
const pendingRingChunks = new Map<number, PendingRingEntry>();
const spilledRanges: ByteRange[] = [];
let gapFlushTimer: ReturnType<typeof setTimeout> | null = null;

// Zero-readback in-flight BLAKE3 tracking
let hashedContiguousOffset = 0;
let inFlightHashValid = true;
let spilledCount = 0;

// Reusable slabs (1 for sync OPFS, 4 pipelined slabs = 32 MB cushion for FileSystemWritableFileStream)
let scratchSlab: Uint8Array | null = null;
let writablePingSlabs: Uint8Array[] | null = null;
let writableSlabPromises: Promise<void>[] = [
	Promise.resolve(),
	Promise.resolve(),
	Promise.resolve(),
	Promise.resolve()
];
let writableSlabIdx = 0;
let writableStreamCursor = 0;
let writableInFlightBytes = 0;

// Rolling telemetry accumulators emitted alongside write_acked
let opfsWriteMsAcc = 0;
let ipcRxMsAcc = 0;

// Decoupled rxSab ring reader state
let rxSab: SharedArrayBuffer | null = null;
let rxSabSlotCount = 0;
let rxCtrl: Int32Array | null = null;
let rxSlotState: Int32Array | null = null;
let rxSlotOffsetLo: Uint32Array | null = null;
let rxSlotOffsetHi: Uint32Array | null = null;
let rxSlotLength: Int32Array | null = null;
let rxSabU8: Uint8Array | null = null;
let rxSabLoopRunning = false;
let canWriteSharedDirect = false;

function clearGapTimer(): void {
	if (gapFlushTimer) {
		clearTimeout(gapFlushTimer);
		gapFlushTimer = null;
	}
}

function getScratchSlab(): Uint8Array {
	if (!scratchSlab || scratchSlab.byteLength !== MAX_SLAB_BYTES) {
		scratchSlab = new Uint8Array(MAX_SLAB_BYTES);
	}
	return scratchSlab;
}

function getWritablePingSlabs(): Uint8Array[] {
	if (!writablePingSlabs) {
		writablePingSlabs = Array.from(
			{ length: WRITABLE_SLAB_COUNT },
			() => new Uint8Array(MAX_SLAB_BYTES)
		);
	}
	return writablePingSlabs;
}

function releaseSabSlot(slotIdx: number): void {
	if (slotIdx < 0 || !rxSlotState || !rxCtrl) return;
	Atomics.store(rxSlotState, slotIdx, 0);
	Atomics.add(rxCtrl, 3, 1);
	Atomics.notify(rxCtrl, 3, 1);
}

function detachPinnedSabSlotsIfPressured(): void {
	if (rxSabSlotCount <= 0 || pendingRingChunks.size < Math.floor(rxSabSlotCount * 0.6)) return;
	for (const entry of pendingRingChunks.values()) {
		if (entry.sabSlot >= 0) {
			const slot = entry.sabSlot;
			entry.bytes = entry.bytes.slice();
			entry.sabSlot = -1;
			releaseSabSlot(slot);
		}
	}
}

function resetRingState(startOffset = 0): void {
	clearGapTimer();
	asyncDrainScheduled = false;
	for (const entry of pendingRingChunks.values()) {
		if (entry.sabSlot >= 0) {
			releaseSabSlot(entry.sabSlot);
		}
	}
	pendingRingChunks.clear();
	spilledRanges.length = 0;
	nextContiguousOffset = Math.max(0, startOffset);
	ringQueuedBytes = 0;
	hashedContiguousOffset = 0;
	inFlightHashValid = startOffset === 0;
	spilledCount = 0;
	opfsWriteMsAcc = 0;
	ipcRxMsAcc = 0;
}

function updateInFlightBlake3(view: Uint8Array, batchStart: number, isSpill: boolean): void {
	if (!blake3Hasher || !inFlightHashValid) return;
	if (isSpill || batchStart !== hashedContiguousOffset) {
		inFlightHashValid = false;
		return;
	}
	blake3Hasher.update(view);
	hashedContiguousOffset += view.byteLength;
}

function emitWriteAck(bytesLen: number): void {
	if (bytesLen <= 0) return;
	const writeMs = Math.round(opfsWriteMsAcc * 10) / 10;
	opfsWriteMsAcc = 0;
	workerSelf.postMessage({
		type: 'write_acked',
		bytesWritten: bytesLen,
		generation: activeGeneration,
		telemetry: {
			opfsWriteMs: writeMs,
			ringQueuedBytes,
			spilledCount,
			hashMode: inFlightHashValid ? 'IN-FLIGHT 0MS' : 'READBACK'
		}
	});
}

function writeSyncView(bytes: Uint8Array, atOffset: number, emitAck = true): void {
	if (!syncHandle) {
		throw new Error('OPFS sync handle not open.');
	}
	const t0 = performance.now();
	let written = 0;
	while (written < bytes.byteLength) {
		written += syncHandle.write(bytes.subarray(written), { at: atOffset + written });
	}
	opfsWriteMsAcc += performance.now() - t0;
	const endPos = atOffset + bytes.byteLength;
	if (endPos > maxWrittenEnd) {
		maxWrittenEnd = endPos;
	}
	if (emitAck && bytes.byteLength > 0) {
		emitWriteAck(bytes.byteLength);
	}
}

function writeSyncBuffer(buffer: ArrayBuffer, atOffset: number): void {
	writeSyncView(new Uint8Array(buffer), atOffset, false);
}

async function waitAllWritableFlushed(): Promise<void> {
	await Promise.all([writableQueue, ...writableSlabPromises]);
}

function scheduleAsyncWritableWrite(
	slabIndex: number,
	len: number,
	atOffset: number,
	gen: number
): Promise<void> {
	const stream = writableStream;
	if (!stream || gen !== activeGeneration) return Promise.resolve();
	const slabs = getWritablePingSlabs();
	const view = slabs[slabIndex].subarray(0, len);
	const isSequential = atOffset === writableStreamCursor;
	writableStreamCursor = atOffset + len;
	const endPos = atOffset + len;
	if (endPos > maxWrittenEnd) maxWrittenEnd = endPos;

	const ackedEarly = writableInFlightBytes + len <= WRITABLE_INFLIGHT_CUSHION_BYTES;
	writableInFlightBytes += len;
	if (ackedEarly) {
		emitWriteAck(len);
	}

	const t0 = performance.now();
	// Enqueue sequentially in FIFO call order onto WHATWG FileSystemWritableFileStream;
	// slabs[slabIndex] stays pinned until writableSlabPromises[slabIndex] resolves.
	const rawWrite = isSequential
		? stream.write(view as BufferSource)
		: stream.write({
				type: 'write',
				position: atOffset,
				data: view as BufferSource
			});

	const writePromise = rawWrite.then(() => {
		writableInFlightBytes = Math.max(0, writableInFlightBytes - len);
		if (gen !== activeGeneration) return;
		opfsWriteMsAcc += performance.now() - t0;
		if (!ackedEarly) {
			emitWriteAck(len);
		}
	});
	writableSlabPromises[slabIndex] = writePromise.catch((err) => {
		writableInFlightBytes = Math.max(0, writableInFlightBytes - len);
		reportWorkerError(err, 0, 'Async FileSystemWritable write failed.');
	});
	return writePromise;
}

function recordSpilledRange(start: number, end: number): void {
	if (end <= start) return;
	spilledCount++;
	inFlightHashValid = false;
	spilledRanges.push({ start, end });
	spilledRanges.sort((a, b) => a.start - b.start);
	let writeIdx = 0;
	for (let i = 0; i < spilledRanges.length; i++) {
		const cur = spilledRanges[i];
		if (writeIdx > 0 && cur.start <= spilledRanges[writeIdx - 1].end) {
			if (cur.end > spilledRanges[writeIdx - 1].end) {
				spilledRanges[writeIdx - 1].end = cur.end;
			}
		} else {
			spilledRanges[writeIdx++] = cur;
		}
	}
	spilledRanges.length = writeIdx;
	fastForwardContiguousOffset();
}

function fastForwardContiguousOffset(): void {
	while (spilledRanges.length > 0 && spilledRanges[0].start <= nextContiguousOffset) {
		const first = spilledRanges[0];
		if (first.end > nextContiguousOffset) {
			nextContiguousOffset = first.end;
		}
		spilledRanges.shift();
	}
}

function measureContiguousFrom(startOffset: number): number {
	let cursor = startOffset;
	let total = 0;
	while (true) {
		const chunk = pendingRingChunks.get(cursor);
		if (!chunk) break;
		total += chunk.bytes.byteLength;
		cursor += chunk.bytes.byteLength;
	}
	return total;
}

function findLongestContiguousRun(): { start: number; bytes: number } | null {
	if (pendingRingChunks.size === 0) return null;
	const offsets = Array.from(pendingRingChunks.keys()).sort((a, b) => a - b);
	let bestStart = offsets[0];
	let bestBytes = 0;
	let curStart = offsets[0];
	let curExpectedEnd = offsets[0];
	let curBytes = 0;

	for (const off of offsets) {
		const chunk = pendingRingChunks.get(off)!;
		if (off === curExpectedEnd) {
			curBytes += chunk.bytes.byteLength;
			curExpectedEnd += chunk.bytes.byteLength;
		} else {
			if (curBytes > bestBytes) {
				bestStart = curStart;
				bestBytes = curBytes;
			}
			curStart = off;
			curBytes = chunk.bytes.byteLength;
			curExpectedEnd = off + chunk.bytes.byteLength;
		}
	}
	if (curBytes > bestBytes) {
		bestStart = curStart;
		bestBytes = curBytes;
	}
	return bestBytes > 0 ? { start: bestStart, bytes: bestBytes } : null;
}

function flushRunSync(startOffset: number, maxBytesToFlush: number, isSpill: boolean): number {
	let cursor = startOffset;
	let flushedTotal = 0;
	const slab = getScratchSlab();

	while (flushedTotal < maxBytesToFlush) {
		let batchLen = 0;
		const batchStart = cursor;
		const first = pendingRingChunks.get(cursor);
		if (!first) break;

		// If incoming chunk is single contiguous SharedArrayBuffer view > slab OR AllowShared direct eligible single chunk
		if (first.bytes.byteLength > slab.byteLength) {
			pendingRingChunks.delete(cursor);
			ringQueuedBytes = Math.max(0, ringQueuedBytes - first.bytes.byteLength);
			updateInFlightBlake3(first.bytes, batchStart, isSpill);
			if (first.sabSlot >= 0 && !canWriteSharedDirect) {
				const copy = first.bytes.slice();
				releaseSabSlot(first.sabSlot);
				writeSyncView(copy, batchStart);
			} else {
				writeSyncView(first.bytes, batchStart);
				releaseSabSlot(first.sabSlot);
			}
			cursor += first.bytes.byteLength;
			flushedTotal += first.bytes.byteLength;
			continue;
		}

		// Coalesce into sequential contiguous aligned 4-16 MB slab
		while (batchLen < slab.byteLength) {
			const next = pendingRingChunks.get(cursor);
			if (!next) break;
			if (batchLen + next.bytes.byteLength > slab.byteLength) break;
			pendingRingChunks.delete(cursor);
			slab.set(next.bytes, batchLen);
			batchLen += next.bytes.byteLength;
			cursor += next.bytes.byteLength;
			ringQueuedBytes = Math.max(0, ringQueuedBytes - next.bytes.byteLength);
			// Release rxSab slot immediately after fast RAM copy, before potentially slow FTL pwrite
			releaseSabSlot(next.sabSlot);
		}

		if (batchLen > 0) {
			const view = slab.subarray(0, batchLen);
			updateInFlightBlake3(view, batchStart, isSpill);
			writeSyncView(view, batchStart);
			flushedTotal += batchLen;
		} else {
			break;
		}
	}

	if (!isSpill && startOffset === nextContiguousOffset) {
		nextContiguousOffset = cursor;
		fastForwardContiguousOffset();
	} else if (isSpill && flushedTotal > 0) {
		if (startOffset === nextContiguousOffset) {
			nextContiguousOffset = cursor;
			fastForwardContiguousOffset();
		} else {
			recordSpilledRange(startOffset, cursor);
		}
	}

	return flushedTotal;
}

async function flushRunAsyncWritable(
	startOffset: number,
	maxBytesToFlush: number,
	isSpill: boolean
): Promise<number> {
	let cursor = startOffset;
	let flushedTotal = 0;
	const slabs = getWritablePingSlabs();
	const gen = activeGeneration;

	while (flushedTotal < maxBytesToFlush) {
		const idx = writableSlabIdx;
		writableSlabIdx = (writableSlabIdx + 1) % WRITABLE_SLAB_COUNT;
		await writableSlabPromises[idx];
		if (gen !== activeGeneration || !writableStream) break;

		const slab = slabs[idx];
		const targetSlabBytes = isSpill ? slab.byteLength : Math.min(slab.byteLength, flushTargetBytes);
		let batchLen = 0;
		const batchStart = cursor;

		while (batchLen < targetSlabBytes) {
			const next = pendingRingChunks.get(cursor);
			if (!next) break;
			if (batchLen + next.bytes.byteLength > targetSlabBytes) {
				if (batchLen === 0) {
					// Single chunk oversized for slab -> drain prior pipelined slabs then write exact buffer
					pendingRingChunks.delete(cursor);
					const copy = new Uint8Array(next.bytes.byteLength);
					copy.set(next.bytes);
					ringQueuedBytes = Math.max(0, ringQueuedBytes - next.bytes.byteLength);
					releaseSabSlot(next.sabSlot);
					updateInFlightBlake3(copy, batchStart, isSpill);
					const wp = waitAllWritableFlushed().then(async () => {
						if (!writableStream || gen !== activeGeneration) return;
						const t0 = performance.now();
						const isSequential = batchStart === writableStreamCursor;
						writableStreamCursor = batchStart + copy.byteLength;
						await writableStream.write(
							isSequential
								? (copy as BufferSource)
								: {
										type: 'write',
										position: batchStart,
										data: copy as BufferSource
									}
						);
						opfsWriteMsAcc += performance.now() - t0;
						const endPos = batchStart + copy.byteLength;
						if (endPos > maxWrittenEnd) maxWrittenEnd = endPos;
						emitWriteAck(copy.byteLength);
					});
					writableQueue = wp.catch(() => {});
					cursor += copy.byteLength;
					flushedTotal += copy.byteLength;
				}
				break;
			}
			pendingRingChunks.delete(cursor);
			slab.set(next.bytes, batchLen);
			batchLen += next.bytes.byteLength;
			cursor += next.bytes.byteLength;
			ringQueuedBytes = Math.max(0, ringQueuedBytes - next.bytes.byteLength);
			releaseSabSlot(next.sabSlot);
		}

		if (batchLen > 0) {
			const view = slab.subarray(0, batchLen);
			updateInFlightBlake3(view, batchStart, isSpill);
			scheduleAsyncWritableWrite(idx, batchLen, batchStart, gen);
			flushedTotal += batchLen;
		} else {
			break;
		}
	}

	if (!isSpill && startOffset === nextContiguousOffset) {
		nextContiguousOffset = cursor;
		fastForwardContiguousOffset();
	} else if (isSpill && flushedTotal > 0) {
		if (startOffset === nextContiguousOffset) {
			nextContiguousOffset = cursor;
			fastForwardContiguousOffset();
		} else {
			recordSpilledRange(startOffset, cursor);
		}
	}

	return flushedTotal;
}

function scheduleGapFlush(resetTimer = false): void {
	if (resetTimer) {
		clearGapTimer();
	}
	if (gapFlushTimer || pendingRingChunks.size === 0 || (!syncHandle && !writableStream)) return;
	const scheduledGen = activeGeneration;
	const delayMs =
		ringQueuedBytes >= FAST_GAP_RING_BYTES ? STALE_GAP_FLUSH_MS : LAN_GAP_HOLD_MS;
	gapFlushTimer = setTimeout(() => {
		gapFlushTimer = null;
		if ((!syncHandle && !writableStream) || scheduledGen !== activeGeneration || pendingRingChunks.size === 0) {
			return;
		}
		void (async () => {
			try {
				fastForwardContiguousOffset();
				const headBytes = measureContiguousFrom(nextContiguousOffset);
				if (headBytes > 0) {
					if (syncHandle) {
						flushRunSync(nextContiguousOffset, MAX_SLAB_BYTES, false);
					} else {
						await flushRunAsyncWritable(nextContiguousOffset, MAX_SLAB_BYTES, false);
					}
				} else {
					const longest = findLongestContiguousRun();
					if (longest && longest.bytes > 0) {
						if (syncHandle) {
							flushRunSync(longest.start, Math.min(longest.bytes, MAX_SLAB_BYTES), true);
						} else {
							await flushRunAsyncWritable(
								longest.start,
								Math.min(longest.bytes, MAX_SLAB_BYTES),
								true
							);
						}
					}
				}
			} catch (err) {
				workerSelf.postMessage({
					type: 'error',
					id: 0,
					message: err instanceof Error ? err.message : 'OPFS gap flush failed.'
				});
				return;
			}
			if (pendingRingChunks.size > 0) {
				scheduleGapFlush();
			}
		})();
	}, delayMs);
}

function reportWorkerError(err: unknown, id = 0, fallback = 'OPFS worker operation failed.'): void {
	workerSelf.postMessage({
		type: 'error',
		id,
		message: err instanceof Error ? err.message : fallback
	});
}

let ringDrainChain: Promise<void> = Promise.resolve();
let asyncDrainScheduled = false;

function scheduleAsyncRingDrain(): void {
	if (asyncDrainScheduled) return;
	asyncDrainScheduled = true;
	ringDrainChain = ringDrainChain
		.then(async () => {
			asyncDrainScheduled = false;
			let flushedAny = false;
			while (measureContiguousFrom(nextContiguousOffset) >= flushTargetBytes) {
				const flushed = await flushRunAsyncWritable(nextContiguousOffset, flushTargetBytes, false);
				if (flushed === 0) break;
				flushedAny = true;
			}
			while (ringQueuedBytes >= MAX_RING_BYTES) {
				const headBytes = measureContiguousFrom(nextContiguousOffset);
				if (headBytes > 0) {
					const flushed = await flushRunAsyncWritable(nextContiguousOffset, MAX_SLAB_BYTES, false);
					if (flushed > 0) flushedAny = true;
					continue;
				}
				const longest = findLongestContiguousRun();
				if (!longest || longest.bytes <= 0) break;
				const flushed = await flushRunAsyncWritable(
					longest.start,
					Math.min(longest.bytes, MAX_SLAB_BYTES),
					true
				);
				if (flushed > 0) flushedAny = true;
				else break;
			}
			if (pendingRingChunks.size > 0) {
				scheduleGapFlush(flushedAny);
			} else {
				clearGapTimer();
			}
		})
		.catch((err) => {
			asyncDrainScheduled = false;
			reportWorkerError(err, 0, 'Async disk ring flush failed.');
		});
}

function enqueueRingChunkSync(offset: number, entry: PendingRingEntry): void {
	if (entry.bytes.byteLength === 0) {
		releaseSabSlot(entry.sabSlot);
		return;
	}
	const existing = pendingRingChunks.get(offset);
	if (existing) {
		ringQueuedBytes = Math.max(0, ringQueuedBytes - existing.bytes.byteLength);
		if (existing.sabSlot >= 0 && existing.sabSlot !== entry.sabSlot) {
			releaseSabSlot(existing.sabSlot);
		}
	}
	pendingRingChunks.set(offset, entry);
	ringQueuedBytes += entry.bytes.byteLength;
	detachPinnedSabSlotsIfPressured();

	fastForwardContiguousOffset();

	if (syncHandle) {
		let flushedAny = false;
		while (measureContiguousFrom(nextContiguousOffset) >= flushTargetBytes) {
			const flushed = flushRunSync(nextContiguousOffset, flushTargetBytes, false);
			if (flushed === 0) break;
			flushedAny = true;
		}
		while (ringQueuedBytes >= MAX_RING_BYTES) {
			const headBytes = measureContiguousFrom(nextContiguousOffset);
			if (headBytes > 0) {
				const flushed = flushRunSync(nextContiguousOffset, MAX_SLAB_BYTES, false);
				if (flushed > 0) flushedAny = true;
				continue;
			}
			const longest = findLongestContiguousRun();
			if (!longest || longest.bytes <= 0) break;
			const flushed = flushRunSync(
				longest.start,
				Math.min(longest.bytes, MAX_SLAB_BYTES),
				true
			);
			if (flushed > 0) flushedAny = true;
			else break;
		}
		if (pendingRingChunks.size > 0) {
			scheduleGapFlush(flushedAny);
		} else {
			clearGapTimer();
		}
		return;
	}

	// Desktop worker-offloaded FileSystemWritableFileStream path (16 MB coalesced writes)
	scheduleAsyncRingDrain();
}

function drainSabSlotsPass(): number {
	if (!rxSab || !rxSlotState || !rxSlotOffsetLo || !rxSlotOffsetHi || !rxSlotLength || !rxSabU8) {
		return 0;
	}
	let drained = 0;
	for (let s = 0; s < rxSabSlotCount; s++) {
		// Claim slot state 1 -> 2 atomically before queueing so subsequent loop passes never re-ingest or release active views
		if (Atomics.compareExchange(rxSlotState, s, 1, 2) === 1) {
			const lo = rxSlotOffsetLo[s] >>> 0;
			const hi = rxSlotOffsetHi[s];
			const offset = hi * 0x100000000 + lo;
			const len = rxSlotLength[s];
			const dataStart = RX_SAB_HEADER_BYTES + s * RX_SAB_SLOT_STRIDE;
			const view = rxSabU8.subarray(dataStart, dataStart + len);
			enqueueRingChunkSync(offset, { bytes: view, sabSlot: s });
			drained++;
		}
	}
	return drained;
}

async function runRxSabConsumerLoop(): Promise<void> {
	if (rxSabLoopRunning) return;
	rxSabLoopRunning = true;
	try {
		while (rxSab && rxCtrl && Atomics.load(rxCtrl, 1) === 0) {
			const drained = drainSabSlotsPass();
			if (drained > 0) {
				continue;
			}
			const seqBefore = Atomics.load(rxCtrl, 0);
			if (drainSabSlotsPass() > 0) {
				continue;
			}
			if (typeof (Atomics as { waitAsync?: unknown }).waitAsync === 'function') {
				const res = (
					Atomics as unknown as {
						waitAsync(arr: Int32Array, idx: number, val: number, timeout?: number): {
							async: boolean;
							value: Promise<string>;
						};
					}
				).waitAsync(rxCtrl, 0, seqBefore, 20);
				if (res.async) {
					await res.value;
				}
			} else {
				Atomics.wait(rxCtrl, 0, seqBefore, 2);
				await new Promise((r) => setTimeout(r, 0));
			}
		}
	} catch (err) {
		reportWorkerError(err, 0, 'OPFS RX ring consumer failed (storage quota or disk I/O error).');
	} finally {
		rxSabLoopRunning = false;
	}
}

async function flushAllPendingRingWrites(): Promise<void> {
	clearGapTimer();
	drainSabSlotsPass();
	await ringDrainChain;
	if ((!syncHandle && !writableStream) || pendingRingChunks.size === 0) {
		fastForwardContiguousOffset();
		await waitAllWritableFlushed();
		return;
	}
	while (pendingRingChunks.size > 0) {
		fastForwardContiguousOffset();
		if (pendingRingChunks.has(nextContiguousOffset)) {
			if (syncHandle) {
				flushRunSync(nextContiguousOffset, MAX_SLAB_BYTES, false);
			} else {
				await flushRunAsyncWritable(nextContiguousOffset, MAX_SLAB_BYTES, false);
			}
			continue;
		}
		const sorted = Array.from(pendingRingChunks.keys()).sort((a, b) => a - b);
		if (sorted.length === 0) break;
		if (syncHandle) {
			flushRunSync(sorted[0], MAX_SLAB_BYTES, true);
		} else {
			await flushRunAsyncWritable(sorted[0], MAX_SLAB_BYTES, true);
		}
	}
	await waitAllWritableFlushed();
	spilledRanges.length = 0;
}

function checkSyncAllowShared(sab: SharedArrayBuffer): void {
	if (!syncHandle) {
		canWriteSharedDirect = false;
		return;
	}
	try {
		syncHandle.write(new Uint8Array(sab, RX_SAB_HEADER_BYTES, 0), { at: 0 });
		canWriteSharedDirect = true;
	} catch {
		canWriteSharedDirect = false;
	}
}

function attachDecryptPort(port: MessagePort): void {
	boundPorts.push(port);
	port.onmessage = async (event: MessageEvent<DirectPortMsg>) => {
		const msg = event.data;
		if (msg.type === 'barrier') {
			try {
				await flushAllPendingRingWrites();
				syncHandle?.flush();
			} catch {
				// ignore flush errors on teardown
			}
			try {
				msg.ackPort.postMessage({ ok: true });
				msg.ackPort.close();
			} catch {
				// ignore
			}
			return;
		}

		if (msg.type === 'write') {
			if (typeof msg.generation === 'number' && msg.generation !== activeGeneration) {
				return;
			}
			try {
				if (syncHandle || writableStream) {
					enqueueRingChunkSync(msg.offset, { bytes: new Uint8Array(msg.buffer), sabSlot: -1 });
				}
			} catch (err) {
				workerSelf.postMessage({
					type: 'error',
					id: 0,
					message: err instanceof Error ? err.message : 'Direct OPFS seek write failed.'
				});
			}
		}
	};
}

function closeBoundPorts(): void {
	while (boundPorts.length > 0) {
		const p = boundPorts.pop();
		if (!p) continue;
		try {
			p.onmessage = null;
			p.close();
		} catch {
			// ignore
		}
	}
}

async function initInFlightBlake3(startOffset: number): Promise<void> {
	if (!blake3Hasher) {
		blake3Hasher = await createBLAKE3(256);
	}
	blake3Hasher.init();
	hashedContiguousOffset = 0;
	inFlightHashValid = startOffset === 0;
}

workerSelf.onmessage = async (event: MessageEvent<OpfsWorkerMsg>) => {
	const msg = event.data;

	try {
		if (msg.type === 'bind_decrypt_port') {
			attachDecryptPort(msg.port);
			return;
		}

		if (msg.type === 'bind_rx_sab') {
			rxSab = msg.sab;
			rxSabSlotCount = msg.slotCount;
			rxCtrl = new Int32Array(msg.sab, 0, 16);
			const base = 256;
			rxSlotState = new Int32Array(msg.sab, base, msg.slotCount);
			rxSlotOffsetLo = new Uint32Array(msg.sab, base + msg.slotCount * 4, msg.slotCount);
			rxSlotOffsetHi = new Uint32Array(msg.sab, base + msg.slotCount * 8, msg.slotCount);
			rxSlotLength = new Int32Array(msg.sab, base + msg.slotCount * 12, msg.slotCount);
			rxSabU8 = new Uint8Array(msg.sab);
			checkSyncAllowShared(msg.sab);
			void runRxSabConsumerLoop();
			return;
		}

		if (msg.type === 'set_start_offset') {
			if (typeof msg.generation !== 'number' || msg.generation === activeGeneration) {
				if (msg.startOffset > nextContiguousOffset) {
					nextContiguousOffset = msg.startOffset;
					fastForwardContiguousOffset();
				}
				if (msg.startOffset > 0) {
					inFlightHashValid = false;
				}
			}
			return;
		}

		if (msg.type === 'write_raw_batch') {
			if (typeof msg.generation === 'number' && msg.generation !== activeGeneration) {
				return;
			}
			const t0 = performance.now();
			const acks: { chunkIndex: number; byteOffset: number; byteLength: number }[] = [];
			for (const buf of msg.buffers) {
				if (buf.byteLength < RAW_LAN_HEADER_LENGTH || new Uint8Array(buf)[12] !== FLAG_DTLS_NATIVE) {
					throw new Error('Malformed DTLS-Native LAN frame in disk worker.');
				}
				const decoded = decodeRawLanFrame(buf);
				enqueueRingChunkSync(decoded.byteOffset, {
					bytes: decoded.payloadView,
					sabSlot: -1
				});
				acks.push({
					chunkIndex: decoded.chunkIndex,
					byteOffset: decoded.byteOffset,
					byteLength: decoded.payloadView.byteLength
				});
			}
			ipcRxMsAcc += performance.now() - t0;
			workerSelf.postMessage({
				type: 'rx_ingested_batch',
				generation: msg.generation ?? activeGeneration,
				items: acks,
				ipcRxMs: Math.round(ipcRxMsAcc * 10) / 10
			});
			ipcRxMsAcc = 0;
			return;
		}

		if (msg.type === 'open') {
			const root = await navigator.storage.getDirectory();
			const handle = (await root.getFileHandle(msg.tempName, {
				create: true
			})) as FileSystemFileHandle & {
				createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
			};

			if (syncHandle) {
				try {
					syncHandle.close();
				} catch {
					// ignore
				}
				syncHandle = null;
			}
			activeFsHandle = null;
			writableStream = null;
			writableQueue = Promise.resolve();
			activeTempName = msg.tempName;
			activeGeneration = msg.generation ?? 0;
			writeOffset = 0;
			maxWrittenEnd = 0;
			flushTargetBytes =
				typeof msg.flushTargetBytes === 'number' && msg.flushTargetBytes >= 1024 * 1024
					? Math.min(MAX_SLAB_BYTES, msg.flushTargetBytes)
					: DEFAULT_FLUSH_TARGET_BYTES;
			const startOff = msg.startOffset ?? 0;
			resetRingState(startOff);
			await initInFlightBlake3(startOff);

			if (typeof handle.createSyncAccessHandle === 'function') {
				syncHandle = await handle.createSyncAccessHandle();
				const expectedSize = typeof msg.expectedFileSize === 'number' ? msg.expectedFileSize : 0;
				if (startOff === 0 && expectedSize > 0 && typeof syncHandle.truncate === 'function') {
					try {
						syncHandle.truncate(expectedSize);
					} catch (truncErr) {
						const name = (truncErr as { name?: string })?.name;
						if (name === 'QuotaExceededError') {
							throw new Error('Insufficient storage space available to allocate this file.');
						}
						try {
							syncHandle.truncate(0);
						} catch {
							// ignore fallback truncate failure
						}
					}
				} else if (startOff === 0) {
					syncHandle.truncate?.(0);
				}
				if (rxSab) {
					checkSyncAllowShared(rxSab);
				}
			} else if (typeof handle.createWritable === 'function') {
				writableStream = await handle.createWritable();
			} else {
				throw new Error('OPFS file handle does not support sync or writable streams.');
			}

			workerSelf.postMessage({
				type: 'ok',
				id: msg.id,
				supportsDirectSeek: Boolean(syncHandle)
			});
			return;
		}

		if (msg.type === 'open_fs_access') {
			if (syncHandle) {
				try {
					syncHandle.close();
				} catch {
					// ignore
				}
				syncHandle = null;
			}
			if (writableStream) {
				try {
					await writableStream.abort();
				} catch {
					// ignore
				}
				writableStream = null;
			}
			activeTempName = null;
			activeFsHandle = msg.fileHandle;
			writableQueue = Promise.resolve();
			writableSlabPromises = [
				Promise.resolve(),
				Promise.resolve(),
				Promise.resolve(),
				Promise.resolve()
			];
			writableSlabIdx = 0;
			writableStreamCursor = 0;
			writableInFlightBytes = 0;
			activeGeneration = msg.generation ?? 0;
			writeOffset = 0;
			maxWrittenEnd = 0;
			flushTargetBytes =
				typeof msg.flushTargetBytes === 'number' && msg.flushTargetBytes >= 1024 * 1024
					? Math.min(MAX_SLAB_BYTES, msg.flushTargetBytes)
					: MAX_SLAB_BYTES;
			const startOff = msg.startOffset ?? 0;
			resetRingState(startOff);
			await initInFlightBlake3(startOff);

			writableStream = await msg.fileHandle.createWritable({ keepExistingData: startOff > 0 });
			workerSelf.postMessage({
				type: 'ok',
				id: msg.id,
				supportsDirectSeek: true
			});
			return;
		}

		if (msg.type === 'write') {
			if (typeof msg.generation === 'number' && msg.generation !== activeGeneration) {
				workerSelf.postMessage({ type: 'ok', id: msg.id });
				return;
			}
			const hasExplicitOffset = typeof msg.offset === 'number' && msg.offset >= 0;
			const targetOffset = hasExplicitOffset ? (msg.offset as number) : writeOffset;

			if (syncHandle) {
				writeSyncBuffer(msg.buffer, targetOffset);
				if (!hasExplicitOffset) {
					writeOffset += msg.buffer.byteLength;
				}
			} else if (writableStream) {
				const buf = msg.buffer;
				writableQueue = writableQueue.then(async () => {
					if (!writableStream) return;
					if (hasExplicitOffset) {
						await writableStream.write({
							type: 'write',
							position: targetOffset,
							data: new Uint8Array(buf)
						});
					} else {
						await writableStream.write(new Uint8Array(buf));
						writeOffset += buf.byteLength;
					}
					const endPos = targetOffset + buf.byteLength;
					if (endPos > maxWrittenEnd) maxWrittenEnd = endPos;
				});
				await writableQueue;
			} else {
				throw new Error('Disk stream not open.');
			}
			workerSelf.postMessage({ type: 'ok', id: msg.id });
			return;
		}

		if (msg.type === 'verifyBlake3') {
			await flushAllPendingRingWrites();
			syncHandle?.flush();

			let totalSize = 0;
			if (syncHandle) {
				const handleSize =
					typeof syncHandle.getSize === 'function' ? syncHandle.getSize() : maxWrittenEnd;
				totalSize =
					typeof msg.fileSize === 'number' && msg.fileSize >= 0 ? msg.fileSize : handleSize;
			} else if (activeFsHandle) {
				if (writableStream) {
					await waitAllWritableFlushed();
					await writableStream.close();
					writableStream = null;
				}
				totalSize =
					typeof msg.fileSize === 'number' && msg.fileSize >= 0 ? msg.fileSize : maxWrittenEnd;
			} else {
				throw new Error('Worker disk handle unavailable for BLAKE3 verification.');
			}

			if (!blake3Hasher) {
				blake3Hasher = await createBLAKE3(256);
				blake3Hasher.init();
				hashedContiguousOffset = 0;
				inFlightHashValid = false;
			}

			// Zero-Readback 0 ms fast path when 100% of sequential writes stayed contiguous!
			if (inFlightHashValid && hashedContiguousOffset === totalSize) {
				const digest = blake3Hasher.digest('hex');
				workerSelf.postMessage({
					type: 'blake3Result',
					id: msg.id,
					digest,
					hashMode: 'IN-FLIGHT 0MS'
				});
				return;
			}

			// Fallback readback strictly from last contiguous in-flight boundary (or 0 on resume/early spill)
			let pos = inFlightHashValid ? hashedContiguousOffset : 0;
			if (!inFlightHashValid) {
				blake3Hasher.init();
			}

			if (syncHandle && totalSize > pos) {
				const slab = new Uint8Array(Math.min(VERIFY_SLAB_BYTES, totalSize - pos));
				while (pos < totalSize) {
					const want = Math.min(slab.byteLength, totalSize - pos);
					let readTotal = 0;
					while (readTotal < want) {
						const n = syncHandle.read(slab.subarray(readTotal, want), {
							at: pos + readTotal
						});
						if (n <= 0) break;
						readTotal += n;
					}
					if (readTotal <= 0) break;
					blake3Hasher.update(slab.subarray(0, readTotal));
					pos += readTotal;
				}
			} else if (activeFsHandle && totalSize > pos) {
				const file = await activeFsHandle.getFile();
				while (pos < totalSize) {
					const end = Math.min(pos + VERIFY_SLAB_BYTES, totalSize);
					const sliceBuf = await file.slice(pos, end).arrayBuffer();
					if (sliceBuf.byteLength === 0) break;
					blake3Hasher.update(new Uint8Array(sliceBuf));
					pos += sliceBuf.byteLength;
				}
			}

			const digest = blake3Hasher.digest('hex');
			workerSelf.postMessage({
				type: 'blake3Result',
				id: msg.id,
				digest,
				hashMode: 'READBACK'
			});
			return;
		}

		if (msg.type === 'finish') {
			await flushAllPendingRingWrites();
			if (rxCtrl) {
				Atomics.store(rxCtrl, 1, 1);
				Atomics.add(rxCtrl, 0, 1);
				Atomics.notify(rxCtrl, 0, 1);
			}
			closeBoundPorts();
			if (syncHandle) {
				syncHandle.flush();
				syncHandle.close();
				syncHandle = null;
			}
			if (writableStream) {
				await waitAllWritableFlushed();
				await writableStream.close();
				writableStream = null;
			}
			activeFsHandle = null;
			resetRingState(0);
			writableStreamCursor = 0;
			writableInFlightBytes = 0;
			scratchSlab = null;
			writablePingSlabs = null;
			rxSab = null;
			workerSelf.postMessage({ type: 'ok', id: msg.id, tempName: activeTempName });
			return;
		}

		if (msg.type === 'abort') {
			if (rxCtrl) {
				Atomics.store(rxCtrl, 1, 1);
				Atomics.add(rxCtrl, 0, 1);
				Atomics.notify(rxCtrl, 0, 1);
			}
			closeBoundPorts();
			resetRingState(0);
			writableStreamCursor = 0;
			writableInFlightBytes = 0;
			scratchSlab = null;
			writablePingSlabs = null;
			rxSab = null;
			try {
				syncHandle?.close();
			} catch {
				// ignore
			}
			syncHandle = null;
			if (writableStream) {
				try {
					await writableStream.abort();
				} catch {
					// ignore
				}
				writableStream = null;
			}
			activeFsHandle = null;
			if (activeTempName) {
				try {
					const root = await navigator.storage.getDirectory();
					await root.removeEntry(activeTempName);
				} catch {
					// ignore
				}
				activeTempName = null;
			}
			workerSelf.postMessage({ type: 'ok', id: msg.id });
		}
	} catch (err) {
		workerSelf.postMessage({
			type: 'error',
			id: 'id' in msg && typeof msg.id === 'number' ? msg.id : 0,
			message: err instanceof Error ? err.message : 'OPFS worker operation failed.'
		});
	}
};
