import { createBLAKE3, type IHasher } from 'hash-wasm';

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
			flushTargetBytes?: number;
	  }
	| { type: 'write'; id: number; offset?: number; generation?: number; buffer: ArrayBuffer }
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
const MAX_RING_BYTES = 32 * 1024 * 1024;
const STALE_GAP_FLUSH_MS = 300;
const IS_MOBILE_WORKER =
	typeof navigator !== 'undefined' &&
	/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
const DEFAULT_FLUSH_TARGET_BYTES = IS_MOBILE_WORKER ? 4 * 1024 * 1024 : 8 * 1024 * 1024;
const MAX_SLAB_BYTES = 8 * 1024 * 1024;

interface ByteRange {
	start: number;
	end: number;
}

let activeTempName: string | null = null;
let syncHandle: SyncAccessHandleLike | null = null;
let writableStream: FileSystemWritableFileStream | null = null;
let writableQueue: Promise<void> = Promise.resolve();
let writeOffset = 0;
let maxWrittenEnd = 0;
let activeGeneration = 0;
let blake3Hasher: IHasher | null = null;
const boundPorts: MessagePort[] = [];

// Bounded out-of-order coalescing ring buffer (direct SyncAccessHandle writes only)
let flushTargetBytes = DEFAULT_FLUSH_TARGET_BYTES;
let nextContiguousOffset = 0;
let ringQueuedBytes = 0;
const pendingRingChunks = new Map<number, Uint8Array>();
const spilledRanges: ByteRange[] = [];
let scratchSlab: Uint8Array | null = null;
let gapFlushTimer: ReturnType<typeof setTimeout> | null = null;

function clearGapTimer(): void {
	if (gapFlushTimer) {
		clearTimeout(gapFlushTimer);
		gapFlushTimer = null;
	}
}

function getScratchSlab(): Uint8Array {
	if (!scratchSlab) {
		scratchSlab = new Uint8Array(MAX_SLAB_BYTES);
	}
	return scratchSlab;
}

function resetRingState(startOffset = 0): void {
	clearGapTimer();
	pendingRingChunks.clear();
	spilledRanges.length = 0;
	nextContiguousOffset = Math.max(0, startOffset);
	ringQueuedBytes = 0;
}

function writeSyncView(bytes: Uint8Array, atOffset: number, emitAck = true): void {
	if (!syncHandle) {
		throw new Error('OPFS sync handle not open.');
	}
	let written = 0;
	while (written < bytes.byteLength) {
		written += syncHandle.write(bytes.subarray(written), { at: atOffset + written });
	}
	const endPos = atOffset + bytes.byteLength;
	if (endPos > maxWrittenEnd) {
		maxWrittenEnd = endPos;
	}
	if (emitAck && bytes.byteLength > 0) {
		workerSelf.postMessage({
			type: 'write_acked',
			bytesWritten: bytes.byteLength,
			generation: activeGeneration
		});
	}
}

function writeSyncBuffer(buffer: ArrayBuffer, atOffset: number): void {
	writeSyncView(new Uint8Array(buffer), atOffset, false);
}

function recordSpilledRange(start: number, end: number): void {
	if (end <= start) return;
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
		total += chunk.byteLength;
		cursor += chunk.byteLength;
	}
	return total;
}

function flushRunFrom(startOffset: number, maxBytesToFlush: number, isSpill: boolean): number {
	let cursor = startOffset;
	let flushedTotal = 0;
	const slab = getScratchSlab();

	while (flushedTotal < maxBytesToFlush) {
		let batchLen = 0;
		const batchStart = cursor;
		const first = pendingRingChunks.get(cursor);
		if (!first) break;

		// Single chunk larger than reusable slab -> write directly
		if (first.byteLength > slab.byteLength) {
			pendingRingChunks.delete(cursor);
			ringQueuedBytes = Math.max(0, ringQueuedBytes - first.byteLength);
			writeSyncView(first, batchStart);
			cursor += first.byteLength;
			flushedTotal += first.byteLength;
			continue;
		}

		while (batchLen < slab.byteLength) {
			const next = pendingRingChunks.get(cursor);
			if (!next) break;
			if (batchLen + next.byteLength > slab.byteLength) break;
			pendingRingChunks.delete(cursor);
			slab.set(next, batchLen);
			batchLen += next.byteLength;
			cursor += next.byteLength;
			ringQueuedBytes = Math.max(0, ringQueuedBytes - next.byteLength);
		}

		if (batchLen > 0) {
			writeSyncView(slab.subarray(0, batchLen), batchStart);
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
			curBytes += chunk.byteLength;
			curExpectedEnd += chunk.byteLength;
		} else {
			if (curBytes > bestBytes) {
				bestStart = curStart;
				bestBytes = curBytes;
			}
			curStart = off;
			curBytes = chunk.byteLength;
			curExpectedEnd = off + chunk.byteLength;
		}
	}
	if (curBytes > bestBytes) {
		bestStart = curStart;
		bestBytes = curBytes;
	}
	return { start: bestStart, bytes: bestBytes };
}

function scheduleGapFlush(resetTimer = false): void {
	if (resetTimer) {
		clearGapTimer();
	}
	if (gapFlushTimer || pendingRingChunks.size === 0 || !syncHandle) return;
	const scheduledGen = activeGeneration;
	gapFlushTimer = setTimeout(() => {
		gapFlushTimer = null;
		if (!syncHandle || scheduledGen !== activeGeneration || pendingRingChunks.size === 0) {
			return;
		}
		try {
			fastForwardContiguousOffset();
			const headBytes = measureContiguousFrom(nextContiguousOffset);
			if (headBytes > 0) {
				flushRunFrom(nextContiguousOffset, MAX_SLAB_BYTES, false);
			} else {
				const longest = findLongestContiguousRun();
				if (longest && longest.bytes > 0) {
					flushRunFrom(longest.start, Math.min(longest.bytes, MAX_SLAB_BYTES), true);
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
	}, STALE_GAP_FLUSH_MS);
}

function enqueueRingChunk(offset: number, bytes: Uint8Array): void {
	if (bytes.byteLength === 0) return;

	const existing = pendingRingChunks.get(offset);
	if (existing) {
		ringQueuedBytes = Math.max(0, ringQueuedBytes - existing.byteLength);
	}
	pendingRingChunks.set(offset, bytes);
	ringQueuedBytes += bytes.byteLength;

	fastForwardContiguousOffset();

	let flushedAny = false;

	// 1. Coalesce contiguous arrival stream starting at nextContiguousOffset into 4-8 MB sequential writes
	while (measureContiguousFrom(nextContiguousOffset) >= flushTargetBytes) {
		const flushed = flushRunFrom(nextContiguousOffset, flushTargetBytes, false);
		if (flushed === 0) break;
		flushedAny = true;
	}

	// 2. Bounded RAM spill safety: never let out-of-order gaps grow past MAX_RING_BYTES (32 MB)
	while (ringQueuedBytes >= MAX_RING_BYTES) {
		const headBytes = measureContiguousFrom(nextContiguousOffset);
		if (headBytes > 0) {
			const flushed = flushRunFrom(nextContiguousOffset, MAX_SLAB_BYTES, false);
			if (flushed > 0) flushedAny = true;
			continue;
		}
		const longest = findLongestContiguousRun();
		if (!longest || longest.bytes <= 0) break;
		const flushed = flushRunFrom(longest.start, Math.min(longest.bytes, MAX_SLAB_BYTES), true);
		if (flushed > 0) flushedAny = true;
		else break;
	}

	if (pendingRingChunks.size > 0) {
		scheduleGapFlush(flushedAny);
	} else {
		clearGapTimer();
	}
}

function flushAllPendingRingWrites(): void {
	clearGapTimer();
	if (!syncHandle || pendingRingChunks.size === 0) {
		fastForwardContiguousOffset();
		return;
	}
	while (pendingRingChunks.size > 0) {
		fastForwardContiguousOffset();
		if (pendingRingChunks.has(nextContiguousOffset)) {
			flushRunFrom(nextContiguousOffset, MAX_SLAB_BYTES, false);
			continue;
		}
		const sorted = Array.from(pendingRingChunks.keys()).sort((a, b) => a - b);
		if (sorted.length === 0) break;
		flushRunFrom(sorted[0], MAX_SLAB_BYTES, true);
	}
	spilledRanges.length = 0;
}

function attachDecryptPort(port: MessagePort): void {
	boundPorts.push(port);
	port.onmessage = async (event: MessageEvent<DirectPortMsg>) => {
		const msg = event.data;
		if (msg.type === 'barrier') {
			try {
				if (syncHandle) {
					flushAllPendingRingWrites();
					syncHandle.flush();
				} else if (writableStream) {
					await writableQueue;
				}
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
				if (syncHandle) {
					enqueueRingChunk(msg.offset, new Uint8Array(msg.buffer));
				} else if (writableStream) {
					const bytesLen = msg.buffer.byteLength;
					const gen = activeGeneration;
					writableQueue = writableQueue.then(async () => {
						if (!writableStream || gen !== activeGeneration) return;
						await writableStream.write({
							type: 'write',
							position: msg.offset,
							data: new Uint8Array(msg.buffer)
						});
						const endPos = msg.offset + bytesLen;
						if (endPos > maxWrittenEnd) maxWrittenEnd = endPos;
						workerSelf.postMessage({
							type: 'write_acked',
							bytesWritten: bytesLen,
							generation: gen
						});
					});
					await writableQueue;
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

workerSelf.onmessage = async (event: MessageEvent<OpfsWorkerMsg>) => {
	const msg = event.data;

	try {
		if (msg.type === 'bind_decrypt_port') {
			attachDecryptPort(msg.port);
			return;
		}

		if (msg.type === 'set_start_offset') {
			if (typeof msg.generation !== 'number' || msg.generation === activeGeneration) {
				if (msg.startOffset > nextContiguousOffset) {
					nextContiguousOffset = msg.startOffset;
					fastForwardContiguousOffset();
				}
			}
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
			resetRingState(msg.startOffset ?? 0);

			if (typeof handle.createSyncAccessHandle === 'function') {
				syncHandle = await handle.createSyncAccessHandle();
				syncHandle.truncate?.(0);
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
				if (hasExplicitOffset) {
					await writableStream.write({
						type: 'write',
						position: targetOffset,
						data: new Uint8Array(msg.buffer)
					});
				} else {
					await writableStream.write(new Uint8Array(msg.buffer));
					writeOffset += msg.buffer.byteLength;
				}
				const endPos = targetOffset + msg.buffer.byteLength;
				if (endPos > maxWrittenEnd) maxWrittenEnd = endPos;
			} else {
				throw new Error('OPFS stream not open.');
			}
			workerSelf.postMessage({ type: 'ok', id: msg.id });
			return;
		}

		if (msg.type === 'verifyBlake3') {
			if (!syncHandle) {
				throw new Error('OPFS SyncAccessHandle unavailable for BLAKE3 read-back verification.');
			}
			flushAllPendingRingWrites();
			syncHandle.flush();
			const handleSize =
				typeof syncHandle.getSize === 'function' ? syncHandle.getSize() : maxWrittenEnd;
			const totalSize =
				typeof msg.fileSize === 'number' && msg.fileSize >= 0 ? msg.fileSize : handleSize;

			if (!blake3Hasher) {
				blake3Hasher = await createBLAKE3(256);
			}
			blake3Hasher.init();

			if (totalSize > 0) {
				const slab = new Uint8Array(Math.min(VERIFY_SLAB_BYTES, totalSize));
				let pos = 0;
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
			}

			const digest = blake3Hasher.digest('hex');
			workerSelf.postMessage({ type: 'blake3Result', id: msg.id, digest });
			return;
		}

		if (msg.type === 'finish') {
			closeBoundPorts();
			if (syncHandle) {
				flushAllPendingRingWrites();
				syncHandle.flush();
				syncHandle.close();
				syncHandle = null;
			}
			if (writableStream) {
				await writableQueue;
				await writableStream.close();
				writableStream = null;
			}
			resetRingState(0);
			scratchSlab = null;
			workerSelf.postMessage({ type: 'ok', id: msg.id, tempName: activeTempName });
			return;
		}

		if (msg.type === 'abort') {
			closeBoundPorts();
			resetRingState(0);
			scratchSlab = null;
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
