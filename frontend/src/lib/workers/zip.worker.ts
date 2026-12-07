import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';

export interface ZipInputEntry {
	path: string;
	file: File;
}

type ZipWorkerInbound =
	| { type: 'start'; entries: ZipInputEntry[] }
	| { type: 'pause' }
	| { type: 'resume' }
	| { type: 'abort' };

interface WorkerGlobalScope {
	onmessage: ((event: MessageEvent<ZipWorkerInbound>) => void) | null;
	postMessage(message: unknown, transfer?: Transferable[]): void;
}

const workerSelf = self as unknown as WorkerGlobalScope;

const STORE_EXTENSIONS = new Set([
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

const SLICE_SIZE = 256 * 1024; // 256 KB streaming read slice

let paused = false;
let aborted = false;
let resumeWaiters: (() => void)[] = [];

function shouldStoreUncompressed(path: string): boolean {
	const dot = path.lastIndexOf('.');
	if (dot < 0) return false;
	const ext = path.slice(dot + 1).toLowerCase();
	return STORE_EXTENSIONS.has(ext);
}

async function waitIfPaused(): Promise<void> {
	while (paused && !aborted) {
		await new Promise<void>((resolve) => {
			resumeWaiters.push(resolve);
		});
	}
}

workerSelf.onmessage = async (event: MessageEvent<ZipWorkerInbound>) => {
	const msg = event.data;
	if (msg.type === 'pause') {
		paused = true;
		return;
	}
	if (msg.type === 'resume') {
		paused = false;
		for (const resolve of resumeWaiters.splice(0)) {
			resolve();
		}
		return;
	}
	if (msg.type === 'abort') {
		aborted = true;
		paused = false;
		for (const resolve of resumeWaiters.splice(0)) {
			resolve();
		}
		return;
	}

	if (msg.type !== 'start') return;

	aborted = false;
	paused = false;

	try {
		const zip = new Zip((err, data, final) => {
			if (aborted) return;
			if (err) {
				workerSelf.postMessage({ type: 'error', message: err.message });
				return;
			}
			if (data.byteLength > 0) {
				const copy = new Uint8Array(data.byteLength);
				copy.set(data);
				workerSelf.postMessage({ type: 'chunk', buffer: copy.buffer }, [copy.buffer]);
			}
			if (final) {
				workerSelf.postMessage({ type: 'end' });
			}
		});

		for (const entry of msg.entries) {
			if (aborted) return;

			const normalizedPath = entry.path.replace(/^\/+/, '') || entry.file.name;
			const streamEntry = shouldStoreUncompressed(normalizedPath)
				? new ZipPassThrough(normalizedPath)
				: new ZipDeflate(normalizedPath, { level: 1 });

			zip.add(streamEntry);

			const fileSize = entry.file.size;
			if (fileSize === 0) {
				streamEntry.push(new Uint8Array(0), true);
				continue;
			}

			let offset = 0;
			while (offset < fileSize) {
				await waitIfPaused();
				if (aborted) return;

				const end = Math.min(offset + SLICE_SIZE, fileSize);
				const buf = await entry.file.slice(offset, end).arrayBuffer();
				const isLast = end >= fileSize;
				streamEntry.push(new Uint8Array(buf), isLast);
				offset = end;
			}
		}

		if (!aborted) {
			zip.end();
		}
	} catch (err) {
		workerSelf.postMessage({
			type: 'error',
			message: err instanceof Error ? err.message : 'Folder zip streaming failed.'
		});
	}
};

