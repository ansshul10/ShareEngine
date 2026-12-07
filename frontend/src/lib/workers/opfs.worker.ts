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
	| { type: 'open'; id: number; tempName: string; generation?: number }
	| { type: 'write'; id: number; offset?: number; generation?: number; buffer: ArrayBuffer }
	| { type: 'bind_decrypt_port'; port: MessagePort }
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

let activeTempName: string | null = null;
let syncHandle: SyncAccessHandleLike | null = null;
let writableStream: FileSystemWritableFileStream | null = null;
let writeOffset = 0;
let maxWrittenEnd = 0;
let activeGeneration = 0;
let blake3Hasher: IHasher | null = null;
const boundPorts: MessagePort[] = [];

function writeSyncBuffer(buffer: ArrayBuffer, atOffset: number): void {
	if (!syncHandle) {
		throw new Error('OPFS sync handle not open.');
	}
	const bytes = new Uint8Array(buffer);
	let written = 0;
	while (written < bytes.byteLength) {
		written += syncHandle.write(bytes.subarray(written), { at: atOffset + written });
	}
	const endPos = atOffset + bytes.byteLength;
	if (endPos > maxWrittenEnd) {
		maxWrittenEnd = endPos;
	}
}

function attachDecryptPort(port: MessagePort): void {
	boundPorts.push(port);
	port.onmessage = async (event: MessageEvent<DirectPortMsg>) => {
		const msg = event.data;
		if (msg.type === 'barrier') {
			try {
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
				if (syncHandle) {
					writeSyncBuffer(msg.buffer, msg.offset);
				} else if (writableStream) {
					await writableStream.write({
						type: 'write',
						position: msg.offset,
						data: new Uint8Array(msg.buffer)
					});
					const endPos = msg.offset + msg.buffer.byteLength;
					if (endPos > maxWrittenEnd) maxWrittenEnd = endPos;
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

		if (msg.type === 'open') {
			const root = await navigator.storage.getDirectory();
			const handle = (await root.getFileHandle(msg.tempName, {
				create: true
			})) as FileSystemFileHandle & {
				createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
			};

			activeTempName = msg.tempName;
			activeGeneration = msg.generation ?? 0;
			writeOffset = 0;
			maxWrittenEnd = 0;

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
				syncHandle.flush();
				syncHandle.close();
				syncHandle = null;
			}
			if (writableStream) {
				await writableStream.close();
				writableStream = null;
			}
			workerSelf.postMessage({ type: 'ok', id: msg.id, tempName: activeTempName });
			return;
		}

		if (msg.type === 'abort') {
			closeBoundPorts();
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
