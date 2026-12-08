import { deflateSync, inflateSync } from 'fflate';

export const IV_LENGTH = 12;
export const CHUNK_INDEX_BYTES = 4; // [0..4]   Uint32BE chunkIndex (AAD + IV[0..4])
export const BYTE_OFFSET_BYTES = 8; // [4..12]  BigUint64BE byteOffset (AAD)
export const FLAG_BYTES = 1; //        [12]     1-byte compression flag (AAD)
export const SALT_LENGTH = 8; //       [13..21] 8-byte CSPRNG salt (IV[4..12])
export const AAD_LENGTH = CHUNK_INDEX_BYTES + BYTE_OFFSET_BYTES + FLAG_BYTES; // 13 bytes
export const WIRE_HEADER_LENGTH = AAD_LENGTH + SALT_LENGTH; // 21 bytes
export const GCM_TAG_LENGTH = 16;
export const WIRE_MIN_FRAME_BYTES = WIRE_HEADER_LENGTH + GCM_TAG_LENGTH; // 37 bytes
export const RAW_LAN_HEADER_LENGTH = AAD_LENGTH; // 13 bytes: [chunkIndex(4B) | byteOffset(8B) | flags(1B)]

// SharedArrayBuffer zero-copy RX ring constants (16 KB metadata header + 512 KB chunk slots
// so both 240 KB WebRTC LAN/P2P frames and 512 KB Stealth Relay / WebTransport frames fit in 1 slot)
export const RX_SAB_HEADER_BYTES = 16 * 1024;
export const RX_SAB_SLOT_STRIDE = 512 * 1024;

export const FLAG_RAW = 0x00;
export const FLAG_DEFLATE = 0x01;
export const FLAG_DTLS_NATIVE = 0x04;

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

export function isCompressibleFile(fileName: string, mimeType: string): boolean {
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

/**
 * Binary Frame Layout v2.2 (21-byte AAD-authenticated header + ciphertext):
 *   [0..4]   Uint32BE chunkIndex
 *   [4..12]  BigUint64BE exact byteOffset (safe with adaptive chunk sizes & resume)
 *   [12]     1-byte compression flag (0x00 = FLAG_RAW, 0x01 = FLAG_DEFLATE)
 *   [13..21] 8-byte random ivSalt
 *   [21..]   AES-256-GCM ciphertext + 16-byte authentication tag
 *
 * Crypto binding:
 *   IV  (12B) = chunkIndex (4B) || ivSalt (8B)
 *   AAD (13B) = chunkIndex (4B) || byteOffset (8B) || flag (1B)
 *
 * Uncompressed chunks (`FLAG_RAW`) pass `plainBuffer` directly into WebCrypto
 * with ZERO pre-encrypt flag-prepend buffer allocation or memcpy.
 */
export async function encryptWireFrame(
	key: CryptoKey,
	chunkIndex: number,
	byteOffset: number,
	plainBuffer: ArrayBuffer,
	shouldCompress = false
): Promise<ArrayBuffer> {
	let plaintext: Uint8Array | ArrayBuffer = plainBuffer;
	let flag = FLAG_RAW;

	if (shouldCompress && plainBuffer.byteLength > 64) {
		const deflated = deflateSync(new Uint8Array(plainBuffer), { level: 1 });
		if (deflated.byteLength < plainBuffer.byteLength) {
			plaintext = deflated;
			flag = FLAG_DEFLATE;
		}
	}

	const header = new Uint8Array(WIRE_HEADER_LENGTH);
	const view = new DataView(header.buffer);
	view.setUint32(0, chunkIndex >>> 0, false);
	view.setBigUint64(4, BigInt(Math.max(0, Math.trunc(byteOffset))), false);
	header[12] = flag;
	crypto.getRandomValues(header.subarray(AAD_LENGTH, WIRE_HEADER_LENGTH));

	const iv = new Uint8Array(IV_LENGTH);
	iv.set(header.subarray(0, CHUNK_INDEX_BYTES), 0);
	iv.set(header.subarray(AAD_LENGTH, WIRE_HEADER_LENGTH), CHUNK_INDEX_BYTES);

	const aad = header.subarray(0, AAD_LENGTH);
	const encrypted = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: aad },
		key,
		plaintext as BufferSource
	);

	const out = new Uint8Array(WIRE_HEADER_LENGTH + encrypted.byteLength);
	out.set(header, 0);
	out.set(new Uint8Array(encrypted), WIRE_HEADER_LENGTH);
	return out.buffer;
}

/**
 * Decrypts a v2.2 wire frame returning `{ chunkIndex, byteOffset, data }`.
 * For uncompressed chunks (`FLAG_RAW`), returns WebCrypto's output ArrayBuffer directly
 * with ZERO post-decrypt copy or 1-byte header stripping.
 */
export async function decryptWireFrame(
	key: CryptoKey,
	encryptedBuffer: ArrayBuffer
): Promise<{ chunkIndex: number; byteOffset: number; data: ArrayBuffer }> {
	if (encryptedBuffer.byteLength < WIRE_MIN_FRAME_BYTES) {
		throw new Error('Corrupted encrypted frame: shorter than v2.2 AES-GCM header.');
	}

	const frame = new Uint8Array(encryptedBuffer);
	const view = new DataView(encryptedBuffer);
	const chunkIndex = view.getUint32(0, false);
	const byteOffsetBi = view.getBigUint64(4, false);
	const byteOffset = Number(byteOffsetBi);
	const flag = frame[12];

	if (flag !== FLAG_RAW && flag !== FLAG_DEFLATE) {
		throw new Error(`Unsupported chunk compression flag: ${flag}`);
	}

	const iv = new Uint8Array(IV_LENGTH);
	iv.set(frame.subarray(0, CHUNK_INDEX_BYTES), 0);
	iv.set(frame.subarray(AAD_LENGTH, WIRE_HEADER_LENGTH), CHUNK_INDEX_BYTES);

	const aad = frame.subarray(0, AAD_LENGTH);
	const ciphertext = frame.subarray(WIRE_HEADER_LENGTH);

	const decryptedBuf = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv, additionalData: aad },
		key,
		ciphertext
	);

	if (flag === FLAG_RAW) {
		return { chunkIndex, byteOffset, data: decryptedBuf };
	}

	const inflated = inflateSync(new Uint8Array(decryptedBuf));
	if (inflated.byteOffset === 0 && inflated.byteLength === inflated.buffer.byteLength) {
		return { chunkIndex, byteOffset, data: inflated.buffer as ArrayBuffer };
	}
	const exact = new Uint8Array(inflated.byteLength);
	exact.set(inflated);
	return { chunkIndex, byteOffset, data: exact.buffer };
}

/**
 * Encodes a v3.0 DTLS-Native 13-byte frame header directly into `targetView` with
 * ZERO heap allocation or payload memcpy:
 *   [0..4]  Uint32BE chunkIndex
 *   [4..12] BigUint64BE exact byteOffset
 *   [12]    flags (0x04 = FLAG_DTLS_NATIVE)
 */
export function encodeRawLanFrameHeader(
	targetView: Uint8Array,
	chunkIndex: number,
	byteOffset: number,
	flags = FLAG_DTLS_NATIVE
): void {
	if (targetView.byteLength < RAW_LAN_HEADER_LENGTH) {
		throw new Error('Target view too small for v3.0 13-byte LAN header.');
	}
	const view = new DataView(targetView.buffer, targetView.byteOffset, RAW_LAN_HEADER_LENGTH);
	view.setUint32(0, chunkIndex >>> 0, false);
	view.setBigUint64(4, BigInt(Math.max(0, Math.trunc(byteOffset))), false);
	targetView[12] = flags;
}

/**
 * Decodes a v3.0 DTLS-Native frame returning `{ chunkIndex, byteOffset, flags, payloadView }`
 * as a zero-copy Uint8Array subarray over `buffer`.
 */
export function decodeRawLanFrame(buffer: ArrayBuffer): {
	chunkIndex: number;
	byteOffset: number;
	flags: number;
	payloadView: Uint8Array;
} {
	if (buffer.byteLength < RAW_LAN_HEADER_LENGTH) {
		throw new Error('Corrupted v3.0 LAN frame: shorter than 13-byte header.');
	}
	const bytes = new Uint8Array(buffer);
	const view = new DataView(buffer);
	const chunkIndex = view.getUint32(0, false);
	const byteOffset = Number(view.getBigUint64(4, false));
	const flags = bytes[12];
	if (flags !== FLAG_DTLS_NATIVE) {
		throw new Error(`Invalid v3.0 DTLS-Native flag: ${flags}`);
	}
	return {
		chunkIndex,
		byteOffset,
		flags,
		payloadView: bytes.subarray(RAW_LAN_HEADER_LENGTH)
	};
}

