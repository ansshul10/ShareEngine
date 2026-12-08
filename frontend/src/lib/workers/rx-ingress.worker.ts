import {
	decodeRawLanFrame,
	FLAG_DTLS_NATIVE,
	RAW_LAN_HEADER_LENGTH,
	RX_SAB_HEADER_BYTES,
	RX_SAB_SLOT_STRIDE
} from '../engine/wireFrame.ts';

export { RX_SAB_HEADER_BYTES, RX_SAB_SLOT_STRIDE };

/**
 * Decoupled non-blocking Receiver Network Ingress Worker (`rx-ingress.worker.ts`):
 * - Parses DTLS-Native 13-byte LAN frames (`FLAG_DTLS_NATIVE`) OR pre-decrypted frames.
 * - Places payload slices into a pre-allocated SharedArrayBuffer slot ring (`40 MB` Mobile / `64 MB` Desktop)
 *   waking `opfs.worker.ts` via `Atomics.notify` so blocking disk flushes never pause socket draining.
 */

export interface RxSabLayout {
	sab: SharedArrayBuffer;
	slotCount: number;
}

type IngressMsg =
	| {
			type: 'init_sab';
			sab: SharedArrayBuffer;
			slotCount: number;
			generation: number;
	  }
	| {
			type: 'set_generation';
			generation: number;
	  }
	| {
			type: 'rx_raw_batch';
			buffers: ArrayBuffer[];
			generation: number;
	  }
	| {
			type: 'rx_plain';
			chunkIndex: number;
			byteOffset: number;
			buffer: ArrayBuffer;
			generation: number;
	  }
	| {
			type: 'bind_decrypt_port';
			port: MessagePort;
	  }
	| {
			type: 'barrier';
			id: number;
	  }
	| {
			type: 'close';
	  };

interface WorkerScope {
	onmessage: ((event: MessageEvent<IngressMsg>) => void) | null;
	postMessage(message: unknown, transfer?: Transferable[]): void;
}

const workerSelf = self as unknown as WorkerScope;

let sab: SharedArrayBuffer | null = null;
let slotCount = 0;
let ctrl: Int32Array | null = null;
let slotState: Int32Array | null = null;
let slotOffsetLo: Uint32Array | null = null;
let slotOffsetHi: Uint32Array | null = null;
let slotLength: Int32Array | null = null;
let slotChunkIdx: Uint32Array | null = null;
let sabU8: Uint8Array | null = null;

let activeGeneration = 0;
let writeSlotCursor = 0;
let closed = false;
let enqueueChain: Promise<void> = Promise.resolve();
const boundPorts: MessagePort[] = [];

function bindLayout(buffer: SharedArrayBuffer, count: number): void {
	sab = buffer;
	slotCount = count;
	ctrl = new Int32Array(buffer, 0, 16);
	const base = 256;
	slotState = new Int32Array(buffer, base, count);
	slotOffsetLo = new Uint32Array(buffer, base + count * 4, count);
	slotOffsetHi = new Uint32Array(buffer, base + count * 8, count);
	slotLength = new Int32Array(buffer, base + count * 12, count);
	slotChunkIdx = new Uint32Array(buffer, base + count * 16, count);
	sabU8 = new Uint8Array(buffer);
	writeSlotCursor = 0;
}

async function waitForFreeSlot(): Promise<number> {
	while (!closed && sab && slotState && ctrl) {
		for (let i = 0; i < slotCount; i++) {
			const idx = (writeSlotCursor + i) % slotCount;
			if (Atomics.load(slotState, idx) === 0) {
				writeSlotCursor = (idx + 1) % slotCount;
				return idx;
			}
		}
		// Ring temporarily saturated during severe flash flush stall -> wait on flushedAckCounter
		const seq = Atomics.load(ctrl, 3);
		if (typeof (Atomics as { waitAsync?: unknown }).waitAsync === 'function') {
			const res = (
				Atomics as unknown as {
					waitAsync(arr: Int32Array, idx: number, val: number, timeout?: number): {
						async: boolean;
						value: Promise<string>;
					};
				}
			).waitAsync(ctrl, 3, seq, 10);
			if (res.async) {
				await res.value;
			}
		} else {
			await new Promise((r) => setTimeout(r, 2));
		}
	}
	return -1;
}

async function writeSingleSlotIntoRing(
	chunkIndex: number,
	byteOffset: number,
	payload: Uint8Array,
	generation: number
): Promise<boolean> {
	if (closed || generation !== activeGeneration || !sab || !slotState || !ctrl || !sabU8) {
		return false;
	}
	const slotIdx = await waitForFreeSlot();
	if (slotIdx < 0 || closed || generation !== activeGeneration) return false;

	const dataOffset = RX_SAB_HEADER_BYTES + slotIdx * RX_SAB_SLOT_STRIDE;
	sabU8.set(payload, dataOffset);

	slotOffsetLo![slotIdx] = byteOffset >>> 0;
	slotOffsetHi![slotIdx] = Math.floor(byteOffset / 0x100000000);
	slotLength![slotIdx] = payload.byteLength;
	slotChunkIdx![slotIdx] = chunkIndex >>> 0;
	Atomics.store(slotState, slotIdx, 1);

	Atomics.add(ctrl, 0, 1);
	Atomics.notify(ctrl, 0, 1);
	return true;
}

async function writeFrameIntoRing(
	chunkIndex: number,
	byteOffset: number,
	payload: Uint8Array,
	generation: number
): Promise<boolean> {
	if (payload.byteLength <= RX_SAB_SLOT_STRIDE) {
		return writeSingleSlotIntoRing(chunkIndex, byteOffset, payload, generation);
	}
	// Defense-in-depth: split oversized decoded payloads into sequential byte-offset SAB slots
	for (let slicePos = 0; slicePos < payload.byteLength; slicePos += RX_SAB_SLOT_STRIDE) {
		const sliceEnd = Math.min(slicePos + RX_SAB_SLOT_STRIDE, payload.byteLength);
		const ok = await writeSingleSlotIntoRing(
			chunkIndex,
			byteOffset + slicePos,
			payload.subarray(slicePos, sliceEnd),
			generation
		);
		if (!ok) return false;
	}
	return true;
}

async function processRawBatch(buffers: ArrayBuffer[], generation: number): Promise<void> {
	if (closed || generation !== activeGeneration) return;
	const acks: { chunkIndex: number; byteOffset: number; byteLength: number }[] = [];
	const t0 = performance.now();

	for (const buf of buffers) {
		if (closed || generation !== activeGeneration) return;
		if (buf.byteLength < RAW_LAN_HEADER_LENGTH) {
			throw new Error('Malformed DTLS-Native LAN frame received.');
		}
		const flag = new Uint8Array(buf)[12];
		if (flag !== FLAG_DTLS_NATIVE) {
			throw new Error(`Unexpected frame flag on DTLS-Native LAN path: ${flag}`);
		}
		const decoded = decodeRawLanFrame(buf);
		const ok = await writeFrameIntoRing(
			decoded.chunkIndex,
			decoded.byteOffset,
			decoded.payloadView,
			generation
		);
		if (ok) {
			acks.push({
				chunkIndex: decoded.chunkIndex,
				byteOffset: decoded.byteOffset,
				byteLength: decoded.payloadView.byteLength
			});
		}
	}

	if (acks.length > 0 && !closed && generation === activeGeneration) {
		workerSelf.postMessage({
			type: 'rx_ingested_batch',
			generation,
			items: acks,
			ipcRxMs: Math.round((performance.now() - t0) * 100) / 100
		});
	}
}

workerSelf.onmessage = (event: MessageEvent<IngressMsg>) => {
	const msg = event.data;
	if (msg.type === 'init_sab') {
		activeGeneration = msg.generation;
		bindLayout(msg.sab, msg.slotCount);
		return;
	}
	if (msg.type === 'set_generation') {
		activeGeneration = msg.generation;
		if (ctrl) {
			Atomics.store(ctrl, 2, msg.generation);
		}
		return;
	}
	if (msg.type === 'rx_raw_batch') {
		enqueueChain = enqueueChain
			.then(() => processRawBatch(msg.buffers, msg.generation))
			.catch((err) => {
				workerSelf.postMessage({
					type: 'error',
					message: err instanceof Error ? err.message : 'RX ingress batch failed.'
				});
			});
		return;
	}
	if (msg.type === 'rx_plain') {
		enqueueChain = enqueueChain
			.then(async () => {
				const ok = await writeFrameIntoRing(
					msg.chunkIndex,
					msg.byteOffset,
					new Uint8Array(msg.buffer),
					msg.generation
				);
				if (ok && !closed) {
					workerSelf.postMessage({
						type: 'rx_ingested_batch',
						generation: msg.generation,
						items: [
							{
								chunkIndex: msg.chunkIndex,
								byteOffset: msg.byteOffset,
								byteLength: msg.buffer.byteLength
							}
						],
						ipcRxMs: 0
					});
				}
			})
			.catch((err) => {
				workerSelf.postMessage({
					type: 'error',
					message: err instanceof Error ? err.message : 'RX ingress write failed.'
				});
			});
		return;
	}
	if (msg.type === 'bind_decrypt_port') {
		const port = msg.port;
		boundPorts.push(port);
		port.onmessage = (
			ev: MessageEvent<{
				type: string;
				generation?: number;
				chunkIndex?: number;
				offset?: number;
				buffer?: ArrayBuffer;
				ackPort?: MessagePort;
			}>
		) => {
			const d = ev.data;
			if (d.type === 'barrier' && d.ackPort) {
				const ackPort = d.ackPort;
				enqueueChain = enqueueChain.finally(() => {
					try {
						ackPort.postMessage({ ok: true });
						ackPort.close();
					} catch {
						// ignore
					}
				});
				return;
			}
			if (d.type === 'write' && d.buffer) {
				const gen = d.generation ?? activeGeneration;
				enqueueChain = enqueueChain
					.then(() =>
						writeFrameIntoRing(
							d.chunkIndex ?? 0,
							d.offset ?? 0,
							new Uint8Array(d.buffer!),
							gen
						).then(() => {})
					)
					.catch((err) => {
						workerSelf.postMessage({
							type: 'error',
							message: err instanceof Error ? err.message : 'RX port ingress failed.'
						});
					});
			}
		};
		return;
	}
	if (msg.type === 'barrier') {
		enqueueChain = enqueueChain.finally(() => {
			workerSelf.postMessage({ type: 'barrier_ok', id: msg.id });
		});
		return;
	}
	if (msg.type === 'close') {
		closed = true;
		while (boundPorts.length > 0) {
			const p = boundPorts.pop();
			try {
				p?.close();
			} catch {
				// ignore
			}
		}
	}
};
