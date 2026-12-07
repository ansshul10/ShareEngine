interface SyncAccessHandleLike {
	write(buffer: ArrayBufferView, options?: { at?: number }): number;
	flush(): void;
	close(): void;
	truncate?(newSize: number): void;
}

type OpfsWorkerMsg =
	| { type: 'open'; id: number; tempName: string }
	| { type: 'write'; id: number; buffer: ArrayBuffer }
	| { type: 'finish'; id: number }
	| { type: 'abort'; id: number };

interface WorkerScope {
	onmessage: ((event: MessageEvent<OpfsWorkerMsg>) => void) | null;
	postMessage(message: unknown, transfer?: Transferable[]): void;
}

const workerSelf = self as unknown as WorkerScope;

let activeTempName: string | null = null;
let syncHandle: SyncAccessHandleLike | null = null;
let writableStream: FileSystemWritableFileStream | null = null;
let writeOffset = 0;

workerSelf.onmessage = async (event: MessageEvent<OpfsWorkerMsg>) => {
	const msg = event.data;

	try {
		if (msg.type === 'open') {
			const root = await navigator.storage.getDirectory();
			const handle = (await root.getFileHandle(msg.tempName, {
				create: true
			})) as FileSystemFileHandle & {
				createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
			};

			activeTempName = msg.tempName;
			writeOffset = 0;

			if (typeof handle.createSyncAccessHandle === 'function') {
				syncHandle = await handle.createSyncAccessHandle();
				syncHandle.truncate?.(0);
			} else if (typeof handle.createWritable === 'function') {
				writableStream = await handle.createWritable();
			} else {
				throw new Error('OPFS file handle does not support sync or writable streams.');
			}

			workerSelf.postMessage({ type: 'ok', id: msg.id });
			return;
		}

		if (msg.type === 'write') {
			if (syncHandle) {
				const bytes = new Uint8Array(msg.buffer);
				let written = 0;
				while (written < bytes.byteLength) {
					written += syncHandle.write(bytes.subarray(written), { at: writeOffset + written });
				}
				writeOffset += bytes.byteLength;
			} else if (writableStream) {
				await writableStream.write(new Uint8Array(msg.buffer));
				writeOffset += msg.buffer.byteLength;
			} else {
				throw new Error('OPFS stream not open.');
			}
			workerSelf.postMessage({ type: 'ok', id: msg.id });
			return;
		}

		if (msg.type === 'finish') {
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
			id: msg.id,
			message: err instanceof Error ? err.message : 'OPFS worker operation failed.'
		});
	}
};

