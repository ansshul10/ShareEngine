import { deflateSync, inflateSync } from 'fflate';
import { createBLAKE3, type IHasher } from 'hash-wasm';

const IV_LENGTH = 12;
const HEADER_LENGTH = 4; // Uint32BE chunkIndex
const SALT_LENGTH = 8; // 8-byte random salt
const GCM_TAG_LENGTH = 16;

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

let activeKey: CryptoKey | null = null;
let baseCompressible = false;
let activeRoute = 'P2P DIRECT';
let blake3Hasher: IHasher | null = null;

function isCompressibleFile(fileName: string, mimeType: string): boolean {
	const dot = fileName.lastIndexOf('.');
	if (dot >= 0) {
		const ext = fileName.slice(dot + 1).toLowerCase();
		if (SKIP_COMPRESSION_EXTENSIONS.has(ext)) {
			return false;
		}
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

type WorkerInbound =
	| {
			type: 'init';
			id: number;
			rawKeyBytes: ArrayBuffer;
			fileName?: string;
			mimeType?: string;
			activeRoute?: string;
	  }
	| { type: 'set_route'; activeRoute: string }
	| { type: 'encrypt'; id: number; chunkIndex: number; buffer: ArrayBuffer }
	| { type: 'decrypt'; id: number; buffer: ArrayBuffer }
	| { type: 'hashInit'; id: number }
	| { type: 'hashUpdate'; id: number; buffer: ArrayBuffer }
	| { type: 'hashDigest'; id: number };

interface WorkerGlobalScope {
	onmessage: ((event: MessageEvent<WorkerInbound>) => void) | null;
	postMessage(message: unknown, transfer?: Transferable[]): void;
}

const workerSelf = self as unknown as WorkerGlobalScope;

workerSelf.onmessage = async (event: MessageEvent<WorkerInbound>) => {
	const msg = event.data;

	try {
		if (msg.type === 'init') {
			activeKey = await crypto.subtle.importKey(
				'raw',
				msg.rawKeyBytes,
				{ name: 'AES-GCM', length: 256 },
				false,
				['encrypt', 'decrypt']
			);
			baseCompressible = isCompressibleFile(msg.fileName ?? '', msg.mimeType ?? '');
			if (msg.activeRoute) {
				activeRoute = msg.activeRoute;
			}
			workerSelf.postMessage({ type: 'ready', id: msg.id });
			return;
		}

		if (msg.type === 'set_route') {
			activeRoute = msg.activeRoute;
			return;
		}

		if (msg.type === 'hashInit') {
			if (!blake3Hasher) {
				blake3Hasher = await createBLAKE3(256);
			}
			blake3Hasher.init();
			workerSelf.postMessage({ type: 'hashReady', id: msg.id });
			return;
		}

		if (msg.type === 'hashUpdate') {
			if (!blake3Hasher) {
				blake3Hasher = await createBLAKE3(256);
				blake3Hasher.init();
			}
			blake3Hasher.update(new Uint8Array(msg.buffer));
			workerSelf.postMessage({ type: 'hashAck', id: msg.id });
			return;
		}

		if (msg.type === 'hashDigest') {
			if (!blake3Hasher) {
				blake3Hasher = await createBLAKE3(256);
				blake3Hasher.init();
			}
			const digest = blake3Hasher.digest('hex');
			workerSelf.postMessage({ type: 'hashDigestResult', id: msg.id, digest });
			return;
		}

		if (!activeKey) {
			throw new Error('Crypto worker not initialized with AES-GCM key.');
		}

		if (msg.type === 'encrypt') {
			const rawBytes = new Uint8Array(msg.buffer);
			let payload: Uint8Array;
			const shouldCompress = baseCompressible && activeRoute !== 'LOCAL LAN';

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
			new DataView(iv.buffer).setUint32(0, msg.chunkIndex >>> 0, false);
			iv.set(crypto.getRandomValues(new Uint8Array(SALT_LENGTH)), HEADER_LENGTH);

			const aad = iv.subarray(0, HEADER_LENGTH);
			const encrypted = await crypto.subtle.encrypt(
				{ name: 'AES-GCM', iv, additionalData: aad },
				activeKey,
				payload as BufferSource
			);

			const out = new Uint8Array(IV_LENGTH + encrypted.byteLength);
			out.set(iv, 0);
			out.set(new Uint8Array(encrypted), IV_LENGTH);

			workerSelf.postMessage(
				{ type: 'encrypted', id: msg.id, chunkIndex: msg.chunkIndex, buffer: out.buffer },
				[out.buffer]
			);
			return;
		}

		if (msg.type === 'decrypt') {
			if (msg.buffer.byteLength < IV_LENGTH + GCM_TAG_LENGTH + 1) {
				throw new Error('Corrupted encrypted frame: shorter than AES-GCM header.');
			}
			const frame = new Uint8Array(msg.buffer);
			const chunkIndex = new DataView(msg.buffer).getUint32(0, false);
			const iv = frame.subarray(0, IV_LENGTH);
			const aad = frame.subarray(0, HEADER_LENGTH);
			const ciphertext = frame.subarray(IV_LENGTH);

			const decryptedBuf = await crypto.subtle.decrypt(
				{ name: 'AES-GCM', iv, additionalData: aad },
				activeKey,
				ciphertext
			);

			const decryptedBytes = new Uint8Array(decryptedBuf);
			if (decryptedBytes.byteLength === 0) {
				throw new Error('Missing compression flag in decrypted frame.');
			}

			const flag = decryptedBytes[0];
			const body = decryptedBytes.subarray(1);

			let plainBuffer: ArrayBuffer;
			if (flag === FLAG_DEFLATE) {
				const inflated = inflateSync(body);
				const out = new Uint8Array(inflated.byteLength);
				out.set(inflated);
				plainBuffer = out.buffer;
			} else if (flag === FLAG_RAW) {
				const out = new Uint8Array(body.byteLength);
				out.set(body);
				plainBuffer = out.buffer;
			} else {
				throw new Error(`Unsupported chunk compression flag: ${flag}`);
			}

			workerSelf.postMessage(
				{ type: 'decrypted', id: msg.id, chunkIndex, buffer: plainBuffer },
				[plainBuffer]
			);
		}
	} catch (err) {
		workerSelf.postMessage({
			type: 'error',
			id: 'id' in msg ? msg.id : 0,
			message: err instanceof Error ? err.message : 'Worker crypto failure.'
		});
	}
};
