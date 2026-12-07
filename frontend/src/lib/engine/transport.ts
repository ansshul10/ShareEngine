import { getWsBaseUrl, getWtBaseUrl } from '#lib/config.ts';
import type { ChunkTransport } from '#lib/engine/chunker.ts';
import type { ActiveRoute } from '#lib/stores/room.svelte.ts';

const FRAME_HELLO = 0x00;
const FRAME_TEXT = 0x01;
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

export function supportsWebTransport(): boolean {
	if (typeof window === 'undefined') return false;
	return (
		typeof (window as unknown as { WebTransport?: WebTransportCtor }).WebTransport === 'function' &&
		Boolean(getWtBaseUrl())
	);
}

function appendBytes(existing: Uint8Array, incoming: Uint8Array): Uint8Array {
	if (existing.byteLength === 0) return incoming;
	const merged = new Uint8Array(existing.byteLength + incoming.byteLength);
	merged.set(existing, 0);
	merged.set(incoming, existing.byteLength);
	return merged;
}

/**
 * Dual-stack relay wire transport supporting HTTP/3 WebTransport (when VITE_WT_URL is set
 * and browser supports WebTransport) with transparent automatic fallback to WebSocket.
 */
export class RelayWireSocket implements ChunkTransport {
	private ws: WebSocket | null = null;
	private wt: WebTransportInstance | null = null;
	private wtWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
	private wtWriteChain: Promise<void> = Promise.resolve();
	private wtBuffered = 0;
	private _isWebTransport = false;
	private _open = false;
	private _closed = false;

	onopen: (() => void) | null = null;
	ontext: ((text: string) => void) | null = null;
	onbinary: ((buffer: ArrayBuffer) => void) | null = null;
	onerror: (() => void) | null = null;
	onclose: (() => void) | null = null;

	constructor(private queryPath: string) {
		void this.connect();
	}

	get isWebTransport(): boolean {
		return this._isWebTransport;
	}

	private async connect(): Promise<void> {
		const wtBase = getWtBaseUrl();
		const wtCtor =
			typeof window !== 'undefined'
				? (window as unknown as { WebTransport?: WebTransportCtor }).WebTransport
				: undefined;

		if (wtBase && typeof wtCtor === 'function') {
			const wtUrl = `${wtBase}/wt/${this.queryPath}`;
			const connected = await this.tryWebTransport(wtCtor, wtUrl);
			if (connected || this._closed) {
				return;
			}
		}

		if (!this._closed) {
			this.connectWebSocket();
		}
	}

	private async tryWebTransport(wtCtor: WebTransportCtor, wtUrl: string): Promise<boolean> {
		let wt: WebTransportInstance | null = null;
		try {
			wt = new wtCtor(wtUrl);
			await Promise.race([
				wt.ready,
				new Promise((_, reject) => setTimeout(() => reject(new Error('wt_timeout')), 2500))
			]);
			if (this._closed) {
				wt.close();
				return true;
			}

			const bi = await wt.createBidirectionalStream();
			const writer = bi.writable.getWriter();

			// Trigger Rust server's accept_bi() immediately with 5-byte hello frame
			const hello = new Uint8Array([FRAME_HELLO, 0, 0, 0, 0]);
			await writer.write(hello);

			this.wt = wt;
			this.wtWriter = writer;
			this._isWebTransport = true;
			this._open = true;

			this.onopen?.();
			void this.pumpWtRead(bi.readable);
			void wt.closed
				.then(() => {
					if (!this._closed) {
						this._open = false;
						this._closed = true;
						this.onclose?.();
					}
				})
				.catch(() => {
					if (!this._closed) {
						this._open = false;
						this._closed = true;
						this.onclose?.();
					}
				});

			return true;
		} catch {
			try {
				wt?.close();
			} catch {
				// Ignore failed WT teardown
			}
			this.wt = null;
			this.wtWriter = null;
			this._isWebTransport = false;
			return false;
		}
	}

	private async pumpWtRead(readable: ReadableStream<Uint8Array>): Promise<void> {
		const reader = readable.getReader();
		const textDecoder = new TextDecoder();
		let acc: Uint8Array = new Uint8Array(0);

		try {
			while (!this._closed) {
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
						this._closed = true;
						this._open = false;
						this.onclose?.();
						return;
					}
					if (kind === FRAME_TEXT) {
						const slice = acc.subarray(payloadStart, payloadEnd);
						this.ontext?.(textDecoder.decode(slice));
					} else if (kind === FRAME_BINARY) {
						const copy = new Uint8Array(len);
						copy.set(acc.subarray(payloadStart, payloadEnd));
						this.onbinary?.(copy.buffer);
					}
				}

				if (offset > 0) {
					acc = acc.subarray(offset);
				}
			}
		} catch {
			// Stream closed
		} finally {
			reader.releaseLock();
			if (!this._closed) {
				this._open = false;
				this._closed = true;
				this.onclose?.();
			}
		}
	}

	private connectWebSocket(): void {
		const wsBase = getWsBaseUrl();
		const ws = new WebSocket(`${wsBase}/ws/${this.queryPath}`);
		ws.binaryType = 'arraybuffer';
		this.ws = ws;
		this._isWebTransport = false;

		ws.onopen = () => {
			if (this.ws !== ws || this._closed) return;
			this._open = true;
			this.onopen?.();
		};

		ws.onmessage = (event) => {
			if (this.ws !== ws || this._closed) return;
			if (typeof event.data === 'string') {
				this.ontext?.(event.data);
			} else if (event.data instanceof ArrayBuffer) {
				this.onbinary?.(event.data);
			} else if (event.data instanceof Blob) {
				void event.data.arrayBuffer().then((buf) => {
					if (!this._closed && this.ws === ws) {
						this.onbinary?.(buf);
					}
				});
			}
		};

		ws.onerror = () => {
			if (this.ws !== ws || this._closed) return;
			this.onerror?.();
		};

		ws.onclose = () => {
			if (this.ws !== ws || this._closed) return;
			this._open = false;
			this._closed = true;
			this.onclose?.();
		};
	}

	private writeWtFrame(kind: number, payload: Uint8Array): void {
		const writer = this.wtWriter;
		if (!writer || !this._open) return;

		const frame = new Uint8Array(5 + payload.byteLength);
		frame[0] = kind;
		new DataView(frame.buffer).setUint32(1, payload.byteLength, false);
		frame.set(payload, 5);

		this.wtBuffered += frame.byteLength;
		this.wtWriteChain = this.wtWriteChain
			.then(async () => {
				try {
					await writer.write(frame);
				} finally {
					this.wtBuffered = Math.max(0, this.wtBuffered - frame.byteLength);
				}
			})
			.catch(() => {
				this.wtBuffered = 0;
			});
	}

	sendText(text: string): void {
		if (!this._open || this._closed) return;
		if (this._isWebTransport) {
			this.writeWtFrame(FRAME_TEXT, new TextEncoder().encode(text));
			return;
		}
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.ws.send(text);
		}
	}

	sendJson(obj: Record<string, unknown>): void {
		this.sendText(JSON.stringify(obj));
	}

	sendBinary(buffer: ArrayBuffer): void {
		if (!this._open || this._closed) return;
		if (this._isWebTransport) {
			this.writeWtFrame(FRAME_BINARY, new Uint8Array(buffer));
			return;
		}
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.ws.send(buffer);
		}
	}

	send(buffer: ArrayBuffer): void {
		this.sendBinary(buffer);
	}

	getBufferedAmount(): number {
		if (this._isWebTransport) {
			return this.wtBuffered;
		}
		return this.ws ? this.ws.bufferedAmount : 0;
	}

	isOpen(): boolean {
		if (this._closed || !this._open) return false;
		if (this._isWebTransport) return Boolean(this.wtWriter);
		return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
	}

	getActiveRoute(): ActiveRoute {
		return this._isWebTransport ? 'WEBTRANSPORT QUIC' : 'STEALTH RELAY';
	}

	getMaxPlainChunkBytes(): number {
		return 512 * 1024;
	}

	close(code = 1000, reason = 'session ended'): void {
		this._closed = true;
		this._open = false;

		if (this.wt) {
			try {
				if (this.wtWriter) {
					const closeFrame = new Uint8Array([FRAME_CLOSE, 0, 0, 0, 0]);
					void this.wtWriter.write(closeFrame).catch(() => {});
					void this.wtWriter.close().catch(() => {});
					this.wtWriter = null;
				}
				this.wt.close({ closeCode: code, reason });
			} catch {
				// Ignore close errors
			}
			this.wt = null;
		}

		if (this.ws) {
			const ws = this.ws;
			this.ws = null;
			ws.onopen = null;
			ws.onmessage = null;
			ws.onerror = null;
			ws.onclose = null;
			if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
				try {
					ws.close(code, reason);
				} catch {
					// Ignore close errors
				}
			}
		}
	}
}

