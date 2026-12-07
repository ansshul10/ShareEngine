const FRAME_HELLO = 0x00;
const FRAME_BINARY = 0x02;
const FRAME_CLOSE = 0x03;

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

type RelayRxInbound =
	| {
			type: 'start';
			pin: string;
			wsBase: string;
			wtBase: string | null;
			preferWebTransport: boolean;
			generation: number;
			directToWorkers: boolean;
			rxPorts?: MessagePort[];
	  }
	| { type: 'set_generation'; generation: number }
	| { type: 'set_direct_mode'; directToWorkers: boolean }
	| { type: 'close' };

interface WorkerScope {
	onmessage: ((event: MessageEvent<RelayRxInbound>) => void) | null;
	postMessage(message: unknown, transfer?: Transferable[]): void;
}

const workerSelf = self as unknown as WorkerScope;

let closed = false;
let currentGeneration = 0;
let directToWorkers = false;
let rxPorts: MessagePort[] = [];
let portCursor = 0;
let wtInstance: WebTransportInstance | null = null;
let wsList: WebSocket[] = [];

function appendBytes(existing: Uint8Array, incoming: Uint8Array): Uint8Array {
	if (existing.byteLength === 0) return incoming;
	const merged = new Uint8Array(existing.byteLength + incoming.byteLength);
	merged.set(existing, 0);
	merged.set(incoming, existing.byteLength);
	return merged;
}

function dispatchEncryptedFrame(buffer: ArrayBuffer): void {
	if (closed) return;
	if (directToWorkers && rxPorts.length > 0) {
		const target = rxPorts[portCursor % rxPorts.length];
		portCursor++;
		target.postMessage(
			{
				type: 'rx_frame',
				generation: currentGeneration,
				buffer
			},
			[buffer]
		);
		return;
	}
	workerSelf.postMessage({ type: 'frame', buffer }, [buffer]);
}

async function pumpWtStream(readable: ReadableStream<Uint8Array>): Promise<void> {
	const reader = readable.getReader();
	let acc: Uint8Array = new Uint8Array(0);
	try {
		while (!closed) {
			const { value, done } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;

			acc = appendBytes(acc, value);
			let offset = 0;

			while (acc.byteLength - offset >= 5) {
				const view = new DataView(acc.buffer, acc.byteOffset + offset, 5);
				const kind = view.getUint8(0);
				const len = view.getUint32(1, false);
				if (acc.byteLength - offset < 5 + len) {
					break;
				}
				const payloadStart = offset + 5;
				const payloadEnd = payloadStart + len;
				offset = payloadEnd;

				if (kind === FRAME_CLOSE) {
					return;
				}
				if (kind === FRAME_BINARY && len > 0) {
					const copy = new Uint8Array(len);
					copy.set(acc.subarray(payloadStart, payloadEnd));
					dispatchEncryptedFrame(copy.buffer);
				}
			}

			if (offset > 0) {
				acc = acc.subarray(offset);
			}
		}
	} catch {
		// Stream closed
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// ignore
		}
	}
}

async function startWebTransportRx(wtBase: string, pin: string): Promise<boolean> {
	const wtCtor = (self as unknown as { WebTransport?: WebTransportCtor }).WebTransport;
	if (typeof wtCtor !== 'function') return false;

	let wt: WebTransportInstance | null = null;
	try {
		wt = new wtCtor(`${wtBase}/wt/${pin}?role=receiver&lane=1`);
		await Promise.race([
			wt.ready,
			new Promise((_, reject) => setTimeout(() => reject(new Error('wt_rx_timeout')), 2500))
		]);
		if (closed) {
			wt.close();
			return false;
		}
		wtInstance = wt;

		// Open 4 parallel bidirectional QUIC streams mapped to lanes 1..4
		for (let idx = 0; idx < 4; idx++) {
			const bi = await wt.createBidirectionalStream();
			const writer = bi.writable.getWriter();
			const lane = idx + 1;
			const hello =
				idx === 0
					? new Uint8Array([FRAME_HELLO, 0, 0, 0, 0])
					: new Uint8Array([FRAME_HELLO, 0, 0, 0, 1, lane]);
			await writer.write(hello);
			void pumpWtStream(bi.readable);
		}
		workerSelf.postMessage({ type: 'connected', mode: 'wt' });
		return true;
	} catch {
		try {
			wt?.close();
		} catch {
			// ignore
		}
		wtInstance = null;
		return false;
	}
}

function startWebSocketLanes(wsBase: string, pin: string): void {
	const lanes = [1, 2, 3];
	for (const lane of lanes) {
		try {
			const ws = new WebSocket(`${wsBase}/ws/${pin}?role=receiver&lane=${lane}`);
			ws.binaryType = 'arraybuffer';
			wsList.push(ws);

			ws.onopen = () => {
				if (closed) {
					ws.close();
					return;
				}
				workerSelf.postMessage({ type: 'connected', mode: 'ws', lane });
			};
			ws.onmessage = (event) => {
				if (closed) return;
				if (event.data instanceof ArrayBuffer) {
					dispatchEncryptedFrame(event.data);
				} else if (event.data instanceof Blob) {
					void event.data.arrayBuffer().then((buf) => {
						if (!closed) dispatchEncryptedFrame(buf);
					});
				}
			};
		} catch {
			// Ignore individual lane errors; lane=0 stays active fallback
		}
	}
}

function shutdown(): void {
	closed = true;
	for (const ws of wsList) {
		try {
			ws.close(1000, 'rx data lane close');
		} catch {
			// ignore
		}
	}
	wsList = [];
	try {
		wtInstance?.close();
	} catch {
		// ignore
	}
	wtInstance = null;
	while (rxPorts.length > 0) {
		const p = rxPorts.pop();
		try {
			p?.close();
		} catch {
			// ignore
		}
	}
}

workerSelf.onmessage = async (event: MessageEvent<RelayRxInbound>) => {
	const msg = event.data;
	if (msg.type === 'close') {
		shutdown();
		return;
	}
	if (msg.type === 'set_generation') {
		currentGeneration = msg.generation;
		return;
	}
	if (msg.type === 'set_direct_mode') {
		directToWorkers = msg.directToWorkers;
		return;
	}
	if (msg.type === 'start') {
		closed = false;
		currentGeneration = msg.generation;
		directToWorkers = msg.directToWorkers;
		rxPorts = msg.rxPorts ?? [];

		if (msg.preferWebTransport && msg.wtBase) {
			const okWt = await startWebTransportRx(msg.wtBase, msg.pin);
			if (okWt || closed) return;
		}
		if (!closed) {
			startWebSocketLanes(msg.wsBase, msg.pin);
		}
	}
};

