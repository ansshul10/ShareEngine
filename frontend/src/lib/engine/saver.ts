import { RX_SAB_HEADER_BYTES, RX_SAB_SLOT_STRIDE } from './wireFrame.ts';

export const FALLBACK_MEMORY_WARN_BYTES = 500 * 1024 * 1024; // 500 MB

export type SaverMode = 'fs-access' | 'opfs-staging' | 'sw-stream' | 'blob-fallback';

interface FilePickerWindow extends Window {
	showSaveFilePicker?: (options?: {
		suggestedName?: string;
		types?: { description?: string; accept: Record<string, string[]> }[];
	}) => Promise<FileSystemFileHandle>;
	showDirectoryPicker?: (options?: { mode?: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
}

const OPFS_PREFIX = 'se-stage-';

export function supportsFileSystemAccess(): boolean {
	if (typeof window === 'undefined') return false;
	return typeof (window as FilePickerWindow).showSaveFilePicker === 'function';
}

export async function pickSaveDirectoryIfSupported(): Promise<FileSystemDirectoryHandle | null> {
	if (typeof window === 'undefined') return null;
	const picker = (window as FilePickerWindow).showDirectoryPicker;
	if (typeof picker !== 'function') return null;
	return picker({ mode: 'readwrite' });
}

export function supportsOpfsStaging(): boolean {
	if (typeof navigator === 'undefined') return false;
	return typeof navigator.storage?.getDirectory === 'function';
}

/**
 * Sweeps stale staged OPFS files older than 30 minutes (or residual failed transfers)
 * so Origin Private File System quota stays clean across reloads.
 */
async function sweepStaleOpfsEntries(): Promise<void> {
	if (!supportsOpfsStaging()) return;
	try {
		const root = await navigator.storage.getDirectory();
		const iter = (root as FileSystemDirectoryHandle & {
			entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
		}).entries;
		if (typeof iter !== 'function') return;

		const cutoff = Date.now() - 45 * 60 * 1000;
		for await (const [name] of iter.call(root)) {
			if (!name.startsWith(OPFS_PREFIX)) continue;
			const parts = name.slice(OPFS_PREFIX.length).split('-');
			const ts = Number(parts[0]);
			if (!Number.isFinite(ts) || ts < cutoff) {
				try {
					await root.removeEntry(name);
				} catch {
					// Ignore entries held by active workers
				}
			}
		}
	} catch {
		// Ignore OPFS iteration issues on restricted environments
	}
}

async function getReadyServiceWorker(): Promise<ServiceWorker | null> {
	if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
		return null;
	}

	try {
		const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
		if (navigator.serviceWorker.controller) {
			return navigator.serviceWorker.controller;
		}
		if (registration.active) {
			return registration.active;
		}
		const sw = registration.installing || registration.waiting;
		if (!sw) return null;

		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, 1500);
			sw.addEventListener('statechange', () => {
				if (sw.state === 'activated') {
					clearTimeout(timer);
					resolve();
				}
			});
		});

		return navigator.serviceWorker.controller || registration.active || null;
	} catch {
		return null;
	}
}

interface OpfsPending {
	resolve: (val?: unknown) => void;
	reject: (err: Error) => void;
}

/**
 * 4-Tier Adaptive Zero-RAM Disk Saver:
 *   1. File System Access API (`showSaveFilePicker`) -> Desktop Chrome/Edge
 *   2. OPFS Worker SyncAccessHandle (`opfs-staging`) -> Zero-RAM across Safari/iOS/Firefox/Android
 *   3. Service Worker ReadableStream (`sw-stream`)  -> Universal HTTP streaming fallback
 *   4. In-memory Blob (`blob-fallback`)             -> Final fallback
 */
export class DiskSaver {
	private mode: SaverMode | null = null;
	private writable: FileSystemWritableFileStream | null = null;
	private opfsWorker: Worker | null = null;
	private rxIngressWorker: Worker | null = null;
	private rxSab: SharedArrayBuffer | null = null;
	private opfsDirectSeek = false;
	private opfsTempName: string | null = null;
	private opfsMainWritable: FileSystemWritableFileStream | null = null;
	private opfsPending = new Map<number, OpfsPending>();
	private ingressPending = new Map<number, OpfsPending>();
	private opfsNextId = 1;
	private swPort: MessagePort | null = null;
	private swIframe: HTMLIFrameElement | null = null;
	private swUnackedBytes = 0;
	private swCancelled = false;
	private swFlowHandler: ((unackedBytes: number) => void) | null = null;
	private blobParts: Uint8Array<ArrayBuffer>[] = [];
	private writeQueue: Uint8Array[] = [];
	private writeQueuedBytes = 0;
	private writeBatchThresholdBytes = 2 * 1024 * 1024; // 2 MB default (4 MB on LOCAL LAN)
	private fileName = 'download.bin';
	private expectedSize = 0;
	private mimeType = 'application/octet-stream';
	private opfsWriteAckHandler:
		| ((
				bytesWritten: number,
				generation: number,
				telemetry?: { opfsWriteMs: number; ringQueuedBytes: number; spilledCount: number; hashMode: 'IN-FLIGHT 0MS' | 'READBACK' }
		  ) => void)
		| null = null;
	private directIngestAckHandler:
		| ((
				items: { chunkIndex: number; byteOffset: number; byteLength: number }[],
				generation: number,
				ipcRxMs: number
		  ) => void)
		| null = null;
	private workerErrorHandler: ((message: string) => void) | null = null;

	get activeMode(): SaverMode | null {
		return this.mode;
	}

	get hasRxSab(): boolean {
		return this.rxSab !== null;
	}

	get supportsDirectOpfs(): boolean {
		return (
			(this.mode === 'opfs-staging' || this.mode === 'fs-access') &&
			this.opfsWorker !== null &&
			this.opfsDirectSeek
		);
	}

	setWriteAckHandler(
		handler:
			| ((
					bytesWritten: number,
					generation: number,
					telemetry?: { opfsWriteMs: number; ringQueuedBytes: number; spilledCount: number; hashMode: 'IN-FLIGHT 0MS' | 'READBACK' }
			  ) => void)
			| null
	): void {
		this.opfsWriteAckHandler = handler;
	}

	setDirectIngestAckHandler(
		handler:
			| ((
					items: { chunkIndex: number; byteOffset: number; byteLength: number }[],
					generation: number,
					ipcRxMs: number
			  ) => void)
			| null
	): void {
		this.directIngestAckHandler = handler;
	}

	setWorkerErrorHandler(handler: ((message: string) => void) | null): void {
		this.workerErrorHandler = handler;
	}

	setSwFlowHandler(handler: ((unackedBytes: number) => void) | null): void {
		this.swFlowHandler = handler;
	}

	setOpfsStartOffset(startOffset: number, generation?: number): void {
		this.opfsWorker?.postMessage({ type: 'set_start_offset', startOffset, generation });
		if (this.rxIngressWorker && typeof generation === 'number') {
			this.rxIngressWorker.postMessage({ type: 'set_generation', generation });
		}
	}

	attachDecryptPort(port: MessagePort): void {
		if (this.rxIngressWorker) {
			this.rxIngressWorker.postMessage({ type: 'bind_decrypt_port', port }, [port]);
			return;
		}
		if (!this.opfsWorker) {
			try {
				port.close();
			} catch {
				// ignore
			}
			return;
		}
		this.opfsWorker.postMessage({ type: 'bind_decrypt_port', port }, [port]);
	}

	ingestDirectLanBatch(buffers: ArrayBuffer[], generation: number): void {
		if (buffers.length === 0) return;
		if (this.rxIngressWorker) {
			this.rxIngressWorker.postMessage({ type: 'rx_raw_batch', buffers, generation }, buffers);
			return;
		}
		if (this.opfsWorker) {
			this.opfsWorker.postMessage({ type: 'write_raw_batch', buffers, generation }, buffers);
			return;
		}
		throw new Error('Direct disk worker unavailable for DTLS-Native LAN batch.');
	}

	async flushIngressBarrier(): Promise<void> {
		if (!this.rxIngressWorker) return;
		const id = this.opfsNextId++;
		await new Promise<void>((resolve, reject) => {
			this.ingressPending.set(id, { resolve: () => resolve(), reject });
			this.rxIngressWorker!.postMessage({ type: 'barrier', id });
		});
	}

	async verifyOpfsBlake3(fileSize: number): Promise<{ digest: string; hashMode: 'IN-FLIGHT 0MS' | 'READBACK' }> {
		await this.flushIngressBarrier();
		const res = (await this.callOpfsWorker({
			type: 'verifyBlake3',
			fileSize
		})) as { digest?: string; hashMode?: 'IN-FLIGHT 0MS' | 'READBACK' };
		return {
			digest: res?.digest ?? '',
			hashMode: res?.hashMode ?? 'READBACK'
		};
	}

	setWriteBatchBytes(bytes: number): void {
		this.writeBatchThresholdBytes = Math.max(256 * 1024, Math.min(4 * 1024 * 1024, bytes));
	}

	private async flushWriteQueue(): Promise<void> {
		if (this.writeQueuedBytes === 0 || this.writeQueue.length === 0) {
			this.writeQueue = [];
			this.writeQueuedBytes = 0;
			return;
		}

		const parts = this.writeQueue;
		const totalBytes = this.writeQueuedBytes;
		this.writeQueue = [];
		this.writeQueuedBytes = 0;

		let outBuf: ArrayBuffer;
		if (
			parts.length === 1 &&
			parts[0].byteOffset === 0 &&
			parts[0].byteLength === parts[0].buffer.byteLength
		) {
			outBuf = parts[0].buffer as ArrayBuffer;
		} else {
			const merged = new Uint8Array(totalBytes);
			let pos = 0;
			for (const part of parts) {
				merged.set(part, pos);
				pos += part.byteLength;
			}
			outBuf = merged.buffer;
		}

		if (this.mode === 'fs-access') {
			if (!this.writable) {
				throw new Error('Disk stream is not open.');
			}
			await this.writable.write(new Uint8Array(outBuf));
			return;
		}

		if (this.mode === 'opfs-staging') {
			if (this.opfsWorker) {
				await this.callOpfsWorker({ type: 'write', buffer: outBuf }, [outBuf]);
				return;
			}
			if (this.opfsMainWritable) {
				await this.opfsMainWritable.write(new Uint8Array(outBuf));
				return;
			}
			throw new Error('OPFS staging handle is not open.');
		}
	}

	private callOpfsWorker(
		msg: Record<string, unknown>,
		transfer: Transferable[] = []
	): Promise<unknown> {
		if (!this.opfsWorker) {
			return Promise.reject(new Error('OPFS worker not active.'));
		}
		const id = this.opfsNextId++;
		return new Promise((resolve, reject) => {
			this.opfsPending.set(id, { resolve, reject });
			this.opfsWorker!.postMessage({ ...msg, id }, transfer);
		});
	}

	private initOpfsWorkerMessaging(worker: Worker): void {
		worker.onmessage = (
			event: MessageEvent<{
				type: string;
				id: number;
				supportsDirectSeek?: boolean;
				bytesWritten?: number;
				generation?: number;
				telemetry?: { opfsWriteMs: number; ringQueuedBytes: number; spilledCount: number; hashMode: 'IN-FLIGHT 0MS' | 'READBACK' };
				items?: { chunkIndex: number; byteOffset: number; byteLength: number }[];
				ipcRxMs?: number;
				digest?: string;
				hashMode?: 'IN-FLIGHT 0MS' | 'READBACK';
				message?: string;
			}>
		) => {
			const data = event.data;
			if (data.type === 'write_acked') {
				this.opfsWriteAckHandler?.(data.bytesWritten ?? 0, data.generation ?? 0, data.telemetry);
				return;
			}
			if (data.type === 'rx_ingested_batch' && Array.isArray(data.items)) {
				this.directIngestAckHandler?.(data.items, data.generation ?? 0, data.ipcRxMs ?? 0);
				return;
			}
			if (data.type === 'error' && !this.opfsPending.has(data.id)) {
				this.workerErrorHandler?.(data.message || 'OPFS disk worker failed.');
				return;
			}
			const job = this.opfsPending.get(data.id);
			if (!job) return;
			this.opfsPending.delete(data.id);
			if (data.type === 'error') {
				job.reject(new Error(data.message || 'OPFS write failed.'));
			} else {
				job.resolve(data);
			}
		};
		worker.onerror = (err) => {
			for (const [id, job] of this.opfsPending.entries()) {
				this.opfsPending.delete(id);
				job.reject(new Error(err.message || 'OPFS worker crashed.'));
			}
		};
	}

	private initRxIngressSabIfSupported(generation: number): void {
		const isSab =
			typeof self !== 'undefined' &&
			Boolean((self as { crossOriginIsolated?: boolean }).crossOriginIsolated) &&
			typeof SharedArrayBuffer !== 'undefined';
		if (!isSab || !this.opfsWorker || typeof Worker === 'undefined') return;

		try {
			const isMobile =
				typeof navigator !== 'undefined' &&
				/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
			const primarySlots = isMobile ? 80 : 128; // 40 MB Mobile / 64 MB Desktop at 512 KB stride
			const fallbackSlots = isMobile ? 64 : 96; // 32 MB / 48 MB fallback for memory-constrained tabs
			let slotCount = primarySlots;
			let sab: SharedArrayBuffer;
			try {
				sab = new SharedArrayBuffer(RX_SAB_HEADER_BYTES + slotCount * RX_SAB_SLOT_STRIDE);
			} catch {
				slotCount = fallbackSlots;
				sab = new SharedArrayBuffer(RX_SAB_HEADER_BYTES + slotCount * RX_SAB_SLOT_STRIDE);
			}
			const ingress = new Worker(new URL('../workers/rx-ingress.worker.ts', import.meta.url), {
				type: 'module'
			});
			ingress.onmessage = (
				ev: MessageEvent<{
					type: string;
					id?: number;
					generation?: number;
					items?: { chunkIndex: number; byteOffset: number; byteLength: number }[];
					ipcRxMs?: number;
					message?: string;
				}>
			) => {
				const d = ev.data;
				if (d.type === 'rx_ingested_batch' && Array.isArray(d.items)) {
					this.directIngestAckHandler?.(d.items, d.generation ?? 0, d.ipcRxMs ?? 0);
					return;
				}
				if (d.type === 'barrier_ok' && typeof d.id === 'number') {
					const job = this.ingressPending.get(d.id);
					if (job) {
						this.ingressPending.delete(d.id);
						job.resolve();
					}
					return;
				}
				if (d.type === 'error') {
					this.workerErrorHandler?.(d.message || 'RX ingress worker error.');
				}
			};
			ingress.onerror = (err) => {
				for (const [id, job] of this.ingressPending.entries()) {
					this.ingressPending.delete(id);
					job.reject(new Error(err.message || 'RX ingress worker crashed.'));
				}
			};

			this.rxSab = sab;
			this.rxIngressWorker = ingress;
			ingress.postMessage({ type: 'init_sab', sab, slotCount, generation });
			this.opfsWorker.postMessage({ type: 'bind_rx_sab', sab, slotCount, generation });
		} catch {
			this.rxIngressWorker?.terminate();
			this.rxIngressWorker = null;
			this.rxSab = null;
		}
	}

	private async prepareWorkerFsAccess(
		handle: FileSystemFileHandle,
		fileSize: number,
		generation = 0
	): Promise<boolean> {
		if (typeof Worker === 'undefined') return false;
		try {
			const worker = new Worker(new URL('../workers/opfs.worker.ts', import.meta.url), {
				type: 'module'
			});
			this.initOpfsWorkerMessaging(worker);
			this.opfsWorker = worker;
			const openRes = (await this.callOpfsWorker({
				type: 'open_fs_access',
				fileHandle: handle,
				expectedFileSize: fileSize,
				startOffset: 0,
				flushTargetBytes: 16 * 1024 * 1024,
				generation
			})) as { supportsDirectSeek?: boolean };
			this.opfsDirectSeek = Boolean(openRes?.supportsDirectSeek);
			this.initRxIngressSabIfSupported(generation);
			return true;
		} catch {
			this.opfsWorker?.terminate();
			this.opfsWorker = null;
			this.opfsDirectSeek = false;
			this.opfsPending.clear();
			return false;
		}
	}

	private async prepareOpfs(fileSize: number, generation = 0): Promise<boolean> {
		if (!supportsOpfsStaging()) return false;

		await sweepStaleOpfsEntries();

		try {
			if (typeof navigator.storage.estimate === 'function') {
				const est = await navigator.storage.estimate();
				if (
					typeof est.quota === 'number' &&
					typeof est.usage === 'number' &&
					fileSize > 0 &&
					est.quota - est.usage < fileSize + 8 * 1024 * 1024
				) {
					return false;
				}
			}
		} catch {
			// Proceed optimistically if estimate() throws
		}

		const tempName = `${OPFS_PREFIX}${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;

		// Prefer dedicated Worker with createSyncAccessHandle() (required by Safari & Firefox)
		if (typeof Worker !== 'undefined') {
			try {
				const worker = new Worker(new URL('../workers/opfs.worker.ts', import.meta.url), {
					type: 'module'
				});
				this.initOpfsWorkerMessaging(worker);

				this.opfsWorker = worker;
				this.opfsTempName = tempName;
				const openRes = (await this.callOpfsWorker({
					type: 'open',
					tempName,
					expectedFileSize: fileSize,
					startOffset: 0,
					generation
				})) as { supportsDirectSeek?: boolean };
				this.opfsDirectSeek = Boolean(openRes?.supportsDirectSeek);
				if (this.opfsDirectSeek) {
					this.initRxIngressSabIfSupported(generation);
				}
				this.mode = 'opfs-staging';
				return true;
			} catch {
				this.opfsWorker?.terminate();
				this.opfsWorker = null;
				this.opfsDirectSeek = false;
				this.opfsTempName = null;
				this.opfsPending.clear();
			}
		}

		// Secondary main-thread OPFS createWritable fallback
		try {
			const root = await navigator.storage.getDirectory();
			const handle = await root.getFileHandle(tempName, { create: true });
			if (typeof handle.createWritable === 'function') {
				this.opfsMainWritable = await handle.createWritable();
				this.opfsTempName = tempName;
				this.mode = 'opfs-staging';
				return true;
			}
		} catch {
			this.opfsMainWritable = null;
			this.opfsTempName = null;
		}

		return false;
	}

	/**
	 * Must be called directly within a user click gesture for File System Access API
	 * unless `dirHandle` was pre-selected for a multi-file queue batch.
	 */
	async prepare(
		fileName: string,
		fileSize: number,
		mimeType: string,
		options: {
			dirHandle?: FileSystemDirectoryHandle | null;
			skipPicker?: boolean;
			writeBatchBytes?: number;
			generation?: number;
		} = {}
	): Promise<SaverMode> {
		this.fileName = fileName || 'download.bin';
		this.expectedSize = Math.max(0, fileSize || 0);
		this.mimeType = mimeType || 'application/octet-stream';
		this.blobParts = [];
		this.writeQueue = [];
		this.writeQueuedBytes = 0;
		this.opfsDirectSeek = false;
		if (typeof options.writeBatchBytes === 'number') {
			this.setWriteBatchBytes(options.writeBatchBytes);
		}
		this.writable = null;
		this.swPort = null;
		this.swUnackedBytes = 0;
		this.swCancelled = false;
		this.opfsMainWritable = null;
		this.opfsTempName = null;

		if (options.dirHandle) {
			const safeName = this.fileName.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');
			const handle = await options.dirHandle.getFileHandle(safeName || 'download.bin', {
				create: true
			});
			if (await this.prepareWorkerFsAccess(handle, fileSize, options.generation ?? 0)) {
				this.mode = 'fs-access';
				return 'fs-access';
			}
			this.writable = await handle.createWritable();
			this.mode = 'fs-access';
			return 'fs-access';
		}

		const picker =
			typeof window !== 'undefined' && !options.skipPicker
				? (window as FilePickerWindow).showSaveFilePicker
				: undefined;

		if (typeof picker === 'function') {
			const handle = await picker({
				suggestedName: this.fileName
			});
			if (await this.prepareWorkerFsAccess(handle, fileSize, options.generation ?? 0)) {
				this.mode = 'fs-access';
				return 'fs-access';
			}
			this.writable = await handle.createWritable();
			this.mode = 'fs-access';
			return 'fs-access';
		}

		// Tier 2: OPFS zero-RAM staging (Safari 15.2+, Firefox 111+, Android Chrome)
		if (await this.prepareOpfs(fileSize, options.generation ?? 0)) {
			return 'opfs-staging';
		}

		// Tier 3: Service Worker ReadableStream fallback
		const sw = await getReadyServiceWorker();
		if (sw && typeof MessageChannel !== 'undefined') {
			const channel = new MessageChannel();
			const urlPath = `/__shareengine_stream/${crypto.randomUUID()}`;
			this.swCancelled = false;
			this.swUnackedBytes = 0;
			let ackResolved = false;
			const ackPromise = new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					if (!ackResolved) {
						ackResolved = true;
						resolve();
					}
				}, 2000);
				channel.port1.onmessage = (
					event: MessageEvent<{ type?: string; ok?: boolean; bytes?: number }>
				) => {
					const data = event.data;
					if (!data) return;
					if (data.type === 'ack' && data.ok && !ackResolved) {
						ackResolved = true;
						clearTimeout(timer);
						resolve();
						return;
					}
					if (data.type === 'sw_ack' && typeof data.bytes === 'number') {
						this.swUnackedBytes = Math.max(0, this.swUnackedBytes - data.bytes);
						this.swFlowHandler?.(this.swUnackedBytes);
						return;
					}
					if (data.type === 'cancelled') {
						this.swCancelled = true;
						this.workerErrorHandler?.('Browser download stream was cancelled or interrupted.');
					}
				};
			});

			sw.postMessage(
				{
					type: 'REGISTER_STREAM',
					urlPath,
					fileName: this.fileName,
					fileSize,
					mimeType: this.mimeType
				},
				[channel.port2]
			);

			await ackPromise;

			const iframe = document.createElement('iframe');
			iframe.style.display = 'none';
			iframe.src = urlPath;
			document.body.appendChild(iframe);

			this.swPort = channel.port1;
			this.swIframe = iframe;
			this.mode = 'sw-stream';
			return 'sw-stream';
		}

		this.mode = 'blob-fallback';
		return 'blob-fallback';
	}

	async writeChunk(chunk: ArrayBuffer): Promise<void> {
		if (this.mode === 'fs-access' || this.mode === 'opfs-staging') {
			this.writeQueue.push(new Uint8Array(chunk));
			this.writeQueuedBytes += chunk.byteLength;
			if (this.writeQueuedBytes >= this.writeBatchThresholdBytes) {
				await this.flushWriteQueue();
			}
			return;
		}

		if (this.mode === 'sw-stream') {
			if (this.swCancelled || !this.swPort) {
				throw new Error(
					this.swCancelled
						? 'Browser download stream was cancelled or interrupted.'
						: 'Service Worker download stream is not open.'
				);
			}
			const chunkBytes = chunk.byteLength;
			this.swUnackedBytes += chunkBytes;
			this.swPort.postMessage({ type: 'chunk', buffer: chunk }, [chunk]);
			this.swFlowHandler?.(this.swUnackedBytes);
			return;
		}

		if (this.mode === 'blob-fallback') {
			const bytes = new Uint8Array(chunk);
			const copy = new Uint8Array(bytes.byteLength);
			copy.set(bytes);
			this.blobParts.push(copy);
			return;
		}

		throw new Error('DiskSaver has not been prepared.');
	}

	async finish(): Promise<void> {
		if (this.mode === 'fs-access') {
			if (this.opfsWorker) {
				await this.flushIngressBarrier();
				await this.callOpfsWorker({ type: 'finish' });
				this.opfsWorker.terminate();
				this.opfsWorker = null;
				if (this.rxIngressWorker) {
					this.rxIngressWorker.postMessage({ type: 'close' });
					this.rxIngressWorker.terminate();
					this.rxIngressWorker = null;
				}
				this.rxSab = null;
				return;
			}
			await this.flushWriteQueue();
			if (this.writable) {
				await this.writable.close();
				this.writable = null;
			}
			return;
		}

		if (this.mode === 'opfs-staging') {
			await this.flushWriteQueue();
			const tempName = this.opfsTempName;
			if (this.opfsWorker) {
				await this.flushIngressBarrier();
				await this.callOpfsWorker({ type: 'finish' });
				this.opfsWorker.terminate();
				this.opfsWorker = null;
				if (this.rxIngressWorker) {
					this.rxIngressWorker.postMessage({ type: 'close' });
					this.rxIngressWorker.terminate();
					this.rxIngressWorker = null;
				}
				this.rxSab = null;
			} else if (this.opfsMainWritable) {
				await this.opfsMainWritable.close();
				this.opfsMainWritable = null;
			}

			if (tempName && supportsOpfsStaging()) {
				const root = await navigator.storage.getDirectory();
				const handle = await root.getFileHandle(tempName);
				const diskFile = await handle.getFile();
				const url = URL.createObjectURL(diskFile);
				const link = document.createElement('a');
				link.href = url;
				link.download = this.fileName;
				link.style.display = 'none';
				document.body.appendChild(link);
				link.click();
				document.body.removeChild(link);

				const cleanupDelayMs = Math.min(
					30 * 60 * 1000,
					Math.max(90_000, Math.ceil(this.expectedSize / (8 * 1024 * 1024)) * 1000)
				);
				setTimeout(() => {
					URL.revokeObjectURL(url);
					void root.removeEntry(tempName).catch(() => {});
				}, cleanupDelayMs);
			}
			this.opfsTempName = null;
			return;
		}

		if (this.mode === 'sw-stream') {
			if (this.swPort) {
				this.swPort.postMessage({ type: 'end' });
				this.swPort.close();
				this.swPort = null;
			}
			const iframe = this.swIframe;
			this.swIframe = null;
			if (iframe) {
				setTimeout(() => iframe.remove(), 5000);
			}
			return;
		}

		if (this.mode === 'blob-fallback') {
			const blob = new Blob(this.blobParts, { type: this.mimeType });
			this.blobParts = [];
			const url = URL.createObjectURL(blob);
			const link = document.createElement('a');
			link.href = url;
			link.download = this.fileName;
			link.style.display = 'none';
			document.body.appendChild(link);
			link.click();
			document.body.removeChild(link);
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
		}
	}

	async abort(): Promise<void> {
		this.opfsWriteAckHandler = null;
		this.directIngestAckHandler = null;
		this.workerErrorHandler = null;
		this.swFlowHandler = null;
		this.swUnackedBytes = 0;
		this.swCancelled = false;
		this.writeQueue = [];
		this.writeQueuedBytes = 0;
		if (this.rxIngressWorker) {
			try {
				this.rxIngressWorker.postMessage({ type: 'close' });
				this.rxIngressWorker.terminate();
			} catch {
				// ignore
			}
			this.rxIngressWorker = null;
		}
		this.ingressPending.clear();
		this.rxSab = null;
		if (this.writable) {
			try {
				await this.writable.abort();
			} catch {
				// Ignore abort errors during teardown
			}
			this.writable = null;
		}
		if (this.opfsWorker) {
			try {
				await this.callOpfsWorker({ type: 'abort' });
			} catch {
				// Ignore OPFS worker abort failure
			}
			this.opfsWorker.terminate();
			this.opfsWorker = null;
			this.opfsPending.clear();
		}
		if (this.opfsMainWritable) {
			try {
				await this.opfsMainWritable.abort();
			} catch {
				// Ignore abort errors
			}
			this.opfsMainWritable = null;
		}
		if (this.opfsTempName && supportsOpfsStaging()) {
			const name = this.opfsTempName;
			this.opfsTempName = null;
			void navigator.storage
				.getDirectory()
				.then((root) => root.removeEntry(name))
				.catch(() => {});
		}
		if (this.swPort) {
			try {
				this.swPort.postMessage({ type: 'abort' });
				this.swPort.close();
			} catch {
				// Ignore port errors
			}
			this.swPort = null;
		}
		if (this.swIframe) {
			this.swIframe.remove();
			this.swIframe = null;
		}
		this.blobParts = [];
		this.mode = null;
	}
}
