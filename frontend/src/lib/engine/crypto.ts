import { blake3 } from 'hash-wasm';
import {
	createMlKem768Decapsulator,
	createMlKem768Encapsulator,
	generateMlKem768KeyPair
} from 'mlkem';
import {
	IV_LENGTH,
	GCM_TAG_LENGTH,
	encryptWireFrame,
	decryptWireFrame
} from '#lib/engine/wireFrame.ts';

export function toBase64Url(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(str: string): Uint8Array<ArrayBuffer> {
	const cleaned = str.replace(/^#/, '').trim();
	if (!cleaned) {
		throw new Error('Missing key material.');
	}
	const padded =
		cleaned.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((cleaned.length + 3) % 4);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

export interface PqKeyPair {
	publicKey: Uint8Array;
	secretKey: Uint8Array;
	publicKeyB64: string;
}

export async function generatePqKeyPair(): Promise<PqKeyPair> {
	const [publicKey, secretKey] = await generateMlKem768KeyPair();
	return {
		publicKey,
		secretKey,
		publicKeyB64: toBase64Url(publicKey)
	};
}

export async function encapsulatePqSecret(peerPublicKeyB64: string): Promise<{
	ciphertextB64: string;
	sharedSecret: Uint8Array;
}> {
	const pk = fromBase64Url(peerPublicKeyB64);
	const encapsulator = await createMlKem768Encapsulator(pk);
	const [ct, ss] = await encapsulator.encap();
	return {
		ciphertextB64: toBase64Url(ct),
		sharedSecret: ss
	};
}

export async function decapsulatePqSecret(
	secretKey: Uint8Array,
	ciphertextB64: string
): Promise<Uint8Array> {
	const ct = fromBase64Url(ciphertextB64);
	const decapsulator = await createMlKem768Decapsulator(secretKey);
	try {
		return await decapsulator.decap(ct);
	} finally {
		decapsulator.destroy();
	}
}

/**
 * Derives a post-quantum hybrid 256-bit key by combining classical URL #hash (+ password)
 * key material with an ML-KEM-768 shared secret through HKDF-SHA256.
 */
export async function derivePqHybridSessionKey(
	classicalKeyRaw: ArrayBuffer,
	pqSharedSecret: Uint8Array,
	roomPin: string
): Promise<ArrayBuffer> {
	const classicalBytes = new Uint8Array(classicalKeyRaw);
	const ikm = new Uint8Array(classicalBytes.byteLength + pqSharedSecret.byteLength);
	ikm.set(classicalBytes, 0);
	ikm.set(pqSharedSecret, classicalBytes.byteLength);

	const hkdfKey = await crypto.subtle.importKey('raw', ikm as BufferSource, 'HKDF', false, [
		'deriveBits'
	]);
	const salt = new TextEncoder().encode(`shareengine-v2-pq:${roomPin}`);
	const info = new TextEncoder().encode('aes-256-gcm-hybrid-v2');
	return crypto.subtle.deriveBits(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: salt as BufferSource,
			info: info as BufferSource
		},
		hkdfKey,
		256
	);
}

/**
 * Wraps the shared room session key with a per-receiver PQ hybrid key so Swarm multi-receiver
 * fan-out and P2P mesh stay uniformly encrypted with ML-KEM-768 entropy.
 */
export async function wrapSessionKeyWithPq(
	sessionKeyRaw: ArrayBuffer,
	classicalKeyRaw: ArrayBuffer,
	pqSharedSecret: Uint8Array,
	roomPin: string
): Promise<string> {
	const wrappingRaw = await derivePqHybridSessionKey(classicalKeyRaw, pqSharedSecret, roomPin);
	const wrappingKey = await crypto.subtle.importKey(
		'raw',
		wrappingRaw,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt']
	);
	const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
	const encrypted = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv },
		wrappingKey,
		sessionKeyRaw
	);
	const out = new Uint8Array(IV_LENGTH + encrypted.byteLength);
	out.set(iv, 0);
	out.set(new Uint8Array(encrypted), IV_LENGTH);
	return toBase64Url(out);
}

export async function unwrapSessionKeyWithPq(
	wrappedB64: string,
	classicalKeyRaw: ArrayBuffer,
	pqSharedSecret: Uint8Array,
	roomPin: string
): Promise<ArrayBuffer> {
	const combined = fromBase64Url(wrappedB64);
	if (combined.byteLength < IV_LENGTH + 32 + GCM_TAG_LENGTH) {
		throw new Error('Invalid PQ-wrapped session key.');
	}
	const wrappingRaw = await derivePqHybridSessionKey(classicalKeyRaw, pqSharedSecret, roomPin);
	const wrappingKey = await crypto.subtle.importKey(
		'raw',
		wrappingRaw,
		{ name: 'AES-GCM', length: 256 },
		false,
		['decrypt']
	);
	const iv = combined.subarray(0, IV_LENGTH);
	const ciphertext = combined.subarray(IV_LENGTH);
	return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, wrappingKey, ciphertext);
}

/**
 * Derives an AES-256-GCM key exclusively for authenticating & encrypting WebRTC
 * signaling payloads (SDP offers/answers & ICE candidates) before they touch
 * the Rust signaling relay.
 */
export async function deriveSignalingKey(
	urlRawKey: ArrayBuffer,
	roomPin: string
): Promise<CryptoKey> {
	const hkdfKey = await crypto.subtle.importKey('raw', urlRawKey, 'HKDF', false, ['deriveKey']);
	const salt = new TextEncoder().encode(`shareengine-v3-sig:${roomPin}`);
	const info = new TextEncoder().encode('webrtc-signaling-aead-v3');
	return crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: salt as BufferSource,
			info: info as BufferSource
		},
		hkdfKey,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt']
	);
}

export async function sealSignalingPayload(
	sigKey: CryptoKey,
	aadText: string,
	payload: unknown
): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
	const encoded = new TextEncoder().encode(JSON.stringify(payload));
	const aad = new TextEncoder().encode(aadText);
	const cipher = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: aad as BufferSource },
		sigKey,
		encoded
	);
	const out = new Uint8Array(IV_LENGTH + cipher.byteLength);
	out.set(iv, 0);
	out.set(new Uint8Array(cipher), IV_LENGTH);
	return toBase64Url(out);
}

export async function unsealSignalingPayload<T>(
	sigKey: CryptoKey,
	aadText: string,
	sealedB64: string
): Promise<T> {
	const combined = fromBase64Url(sealedB64);
	if (combined.byteLength < IV_LENGTH + GCM_TAG_LENGTH) {
		throw new Error('Malformed sealed WebRTC signaling envelope.');
	}
	const iv = combined.subarray(0, IV_LENGTH);
	const ciphertext = combined.subarray(IV_LENGTH);
	const aad = new TextEncoder().encode(aadText);
	const plainBuf = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv, additionalData: aad as BufferSource },
		sigKey,
		ciphertext
	);
	return JSON.parse(new TextDecoder().decode(plainBuf)) as T;
}

/**
 * Derives an HMAC-SHA256 authentication key mixing the classical session key
 * with the ML-KEM-768 shared secret for DTLS fingerprint binding over PeerSlots.
 */
export async function deriveDtlsBindAuthKey(
	classicalKeyRaw: ArrayBuffer,
	pqSharedSecret: Uint8Array,
	roomPin: string
): Promise<CryptoKey> {
	const classicalBytes = new Uint8Array(classicalKeyRaw);
	const ikm = new Uint8Array(classicalBytes.byteLength + pqSharedSecret.byteLength);
	ikm.set(classicalBytes, 0);
	ikm.set(pqSharedSecret, classicalBytes.byteLength);

	const hkdfKey = await crypto.subtle.importKey('raw', ikm as BufferSource, 'HKDF', false, [
		'deriveKey'
	]);
	const salt = new TextEncoder().encode(`shareengine-v3-dtls-bind:${roomPin}`);
	const info = new TextEncoder().encode('dtls-fingerprint-bind-v3');
	return crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: salt as BufferSource,
			info: info as BufferSource
		},
		hkdfKey,
		{ name: 'HMAC', hash: 'SHA-256', length: 256 },
		false,
		['sign', 'verify']
	);
}

/**
 * Extracts normalized uppercase SDP DTLS fingerprints sorted canonically so
 * multi-media or bundled m-lines produce identical peer digests.
 */
export function extractDtlsFingerprint(sdp: string): string {
	const matches: string[] = [];
	const re = /^a=fingerprint:([^\r\n]+)/gim;
	let m: RegExpExecArray | null;
	while ((m = re.exec(sdp)) !== null) {
		matches.push(m[1].trim().toUpperCase());
	}
	if (matches.length === 0) return '';
	return Array.from(new Set(matches)).sort().join('|');
}

export async function signDtlsBindProof(
	authKey: CryptoKey,
	pcIndex: number,
	fpSender: string,
	fpReceiver: string
): Promise<string> {
	const msg = new TextEncoder().encode(`dtls-bind|${pcIndex}|${fpSender}|${fpReceiver}`);
	const sig = await crypto.subtle.sign('HMAC', authKey, msg as BufferSource);
	return toBase64Url(new Uint8Array(sig));
}

export async function verifyDtlsBindProof(
	authKey: CryptoKey,
	pcIndex: number,
	fpSender: string,
	fpReceiver: string,
	proofB64: string
): Promise<boolean> {
	try {
		const sig = fromBase64Url(proofB64);
		const msg = new TextEncoder().encode(`dtls-bind|${pcIndex}|${fpSender}|${fpReceiver}`);
		return await crypto.subtle.verify('HMAC', authKey, sig as BufferSource, msg as BufferSource);
	} catch {
		return false;
	}
}

export function decodeHashKeyBytes(hashStr: string): Uint8Array<ArrayBuffer> {
	const bytes = fromBase64Url(hashStr);
	if (bytes.byteLength !== 32) {
		throw new Error('Invalid AES-GCM 256 key length in URL #hash.');
	}
	return bytes;
}

export async function generateKey(): Promise<{
	key: CryptoKey;
	rawKey: ArrayBuffer;
	hashKey: string;
}> {
	const key = await crypto.subtle.generateKey(
		{ name: 'AES-GCM', length: 256 },
		true,
		['encrypt', 'decrypt']
	);
	const rawBuffer = await crypto.subtle.exportKey('raw', key);
	const raw = new Uint8Array(rawBuffer);
	return {
		key,
		rawKey: rawBuffer,
		hashKey: toBase64Url(raw)
	};
}

export async function importKey(hashStr: string): Promise<CryptoKey> {
	const raw = decodeHashKeyBytes(hashStr);
	return crypto.subtle.importKey(
		'raw',
		raw as BufferSource,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt']
	);
}

/**
 * Derives a 256-bit AES-GCM key from a custom room password + URL #hash secret using PBKDF2-SHA256.
 */
export async function derivePasswordKey(
	password: string,
	salt: Uint8Array<ArrayBuffer>
): Promise<CryptoKey> {
	const encoded = new TextEncoder().encode(password);
	const baseKey = await crypto.subtle.importKey('raw', encoded, 'PBKDF2', false, ['deriveKey']);
	return crypto.subtle.deriveKey(
		{
			name: 'PBKDF2',
			salt: salt as BufferSource,
			iterations: 100_000,
			hash: 'SHA-256'
		},
		baseKey,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt']
	);
}

export async function wrapMasterKeyWithPassword(
	masterKeyRaw: ArrayBuffer,
	urlHashKey: string,
	password: string
): Promise<{ passwordSalt: string; wrappedKey: string }> {
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const wrappingKey = await derivePasswordKey(`${password}:${urlHashKey}`, salt);
	const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));

	const wrappedCipher = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv },
		wrappingKey,
		masterKeyRaw
	);

	const combined = new Uint8Array(IV_LENGTH + wrappedCipher.byteLength);
	combined.set(iv, 0);
	combined.set(new Uint8Array(wrappedCipher), IV_LENGTH);

	return {
		passwordSalt: toBase64Url(salt),
		wrappedKey: toBase64Url(combined)
	};
}

export async function unwrapMasterKeyWithPassword(
	urlHashKey: string,
	password: string,
	passwordSaltB64: string,
	wrappedKeyB64: string
): Promise<ArrayBuffer> {
	const salt = fromBase64Url(passwordSaltB64);
	const combined = fromBase64Url(wrappedKeyB64);
	if (combined.byteLength < IV_LENGTH + 32 + GCM_TAG_LENGTH) {
		throw new Error('INVALID PASSWORD');
	}

	const iv = combined.subarray(0, IV_LENGTH);
	const ciphertext = combined.subarray(IV_LENGTH);
	const wrappingKey = await derivePasswordKey(`${password}:${urlHashKey}`, salt);

	try {
		return await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, wrappingKey, ciphertext);
	} catch {
		throw new Error('INVALID PASSWORD');
	}
}

export async function encryptTextPayload(
	masterKeyRaw: ArrayBuffer,
	plainText: string
): Promise<string> {
	const key = await crypto.subtle.importKey(
		'raw',
		masterKeyRaw,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt']
	);
	const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
	const encoded = new TextEncoder().encode(plainText);
	const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);

	const combined = new Uint8Array(IV_LENGTH + encrypted.byteLength);
	combined.set(iv, 0);
	combined.set(new Uint8Array(encrypted), IV_LENGTH);
	return toBase64Url(combined);
}

export async function decryptTextPayload(
	masterKeyRaw: ArrayBuffer,
	encryptedB64: string
): Promise<string> {
	const key = await crypto.subtle.importKey(
		'raw',
		masterKeyRaw,
		{ name: 'AES-GCM', length: 256 },
		false,
		['decrypt']
	);
	const combined = fromBase64Url(encryptedB64);
	if (combined.byteLength < IV_LENGTH + GCM_TAG_LENGTH) {
		throw new Error('Corrupted encrypted text payload.');
	}
	const iv = combined.subarray(0, IV_LENGTH);
	const ciphertext = combined.subarray(IV_LENGTH);
	const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
	return new TextDecoder().decode(plainBuf);
}

/**
 * Fallback direct-thread chunk encryption matching v2.2 AAD wire format:
 *   [0..4]   Uint32BE chunkIndex (AAD + IV[0..4])
 *   [4..12]  BigUint64BE byteOffset (AAD)
 *   [12]     1-byte compression flag (AAD)
 *   [13..21] 8-byte random salt (IV[4..12])
 *   [21..]   AES-GCM ciphertext
 */
export async function encryptChunk(
	key: CryptoKey,
	chunkIndex: number,
	arrayBuffer: ArrayBuffer,
	byteOffset = 0
): Promise<ArrayBuffer> {
	return encryptWireFrame(key, chunkIndex, byteOffset, arrayBuffer, false);
}

export async function decryptChunk(
	key: CryptoKey,
	encryptedBuffer: ArrayBuffer
): Promise<{ chunkIndex: number; byteOffset: number; data: ArrayBuffer }> {
	return decryptWireFrame(key, encryptedBuffer);
}

interface PendingJob {
	resolve: (value: {
		chunkIndex: number;
		byteOffset: number;
		byteLength: number;
		data: ArrayBuffer;
		digest?: string;
	}) => void;
	reject: (err: Error) => void;
}

interface WorkerOutbound {
	type:
		| 'ready'
		| 'encrypted'
		| 'decrypted'
		| 'decrypted_direct'
		| 'rx_direct_ack'
		| 'opfs_barrier_ok'
		| 'hashReady'
		| 'hashAck'
		| 'hashDigestResult'
		| 'error';
	id: number;
	chunkIndex?: number;
	byteOffset?: number;
	byteLength?: number;
	generation?: number;
	buffer?: ArrayBuffer;
	digest?: string;
	message?: string;
}

export type DirectRxAckHandler = (ack: {
	chunkIndex: number;
	byteOffset: number;
	byteLength: number;
	generation: number;
}) => void;

function detectPoolWorkerCap(): number {
	const hw =
		typeof navigator !== 'undefined' && navigator.hardwareConcurrency
			? navigator.hardwareConcurrency
			: 4;
	let isMobile = false;
	if (typeof navigator !== 'undefined') {
		isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
	}
	if (!isMobile && typeof window !== 'undefined' && window.innerWidth <= 767) {
		isMobile = true;
	}
	return Math.min(Math.max(hw, 2), isMobile ? 4 : 8);
}

/**
 * Multi-core Web Worker pool using Transferable Objects & direct MessagePorts
 * for zero-copy v2.2 AAD AES-GCM, smart fflate compression, direct-to-OPFS seeking,
 * and off-main-thread WASM BLAKE3 streaming integrity.
 */
export class CryptoWorkerPool {
	private workers: Worker[] = [];
	private pending = new Map<number, PendingJob>();
	private fallbackKey: CryptoKey | null = null;
	private fallbackHashChunks: Uint8Array[] = [];
	private nextId = 1;
	private cursor = 0;
	private directRxAckHandler: DirectRxAckHandler | null = null;

	get workerCount(): number {
		return this.workers.length;
	}

	get cryptoWorkerCount(): number {
		return this.workers.length >= 2 ? this.workers.length - 1 : this.workers.length;
	}

	setDirectRxAckHandler(handler: DirectRxAckHandler | null): void {
		this.directRxAckHandler = handler;
	}

	async initFromRawKey(
		rawKeyBytes: ArrayBuffer,
		meta: { fileName?: string; mimeType?: string; activeRoute?: string } = {}
	): Promise<void> {
		this.terminate();

		if (typeof Worker === 'undefined') {
			this.fallbackKey = await crypto.subtle.importKey(
				'raw',
				rawKeyBytes,
				{ name: 'AES-GCM', length: 256 },
				false,
				['encrypt', 'decrypt']
			);
			return;
		}

		const count = detectPoolWorkerCap();
		const initPromises: Promise<void>[] = [];

		for (let i = 0; i < count; i++) {
			const worker = new Worker(new URL('../workers/encrypt.worker.ts', import.meta.url), {
				type: 'module'
			});

			worker.onmessage = (event: MessageEvent<WorkerOutbound>) => {
				const res = event.data;
				if (res.type === 'rx_direct_ack') {
					this.directRxAckHandler?.({
						chunkIndex: res.chunkIndex ?? 0,
						byteOffset: res.byteOffset ?? 0,
						byteLength: res.byteLength ?? 0,
						generation: res.generation ?? 0
					});
					return;
				}
				const job = this.pending.get(res.id);
				if (!job) return;
				this.pending.delete(res.id);

				if (res.type === 'error') {
					job.reject(new Error(res.message || 'Worker encryption error.'));
					return;
				}
				job.resolve({
					chunkIndex: res.chunkIndex ?? 0,
					byteOffset: res.byteOffset ?? 0,
					byteLength: res.byteLength ?? (res.buffer?.byteLength ?? 0),
					data: res.buffer ?? new ArrayBuffer(0),
					digest: res.digest
				});
			};

			worker.onerror = (err) => {
				for (const [id, job] of this.pending.entries()) {
					this.pending.delete(id);
					job.reject(new Error(err.message || 'Crypto worker crashed.'));
				}
			};

			this.workers.push(worker);

			const id = this.nextId++;
			const keyCopy = rawKeyBytes.slice(0);
			initPromises.push(
				new Promise<void>((resolve, reject) => {
					this.pending.set(id, {
						resolve: () => resolve(),
						reject
					});
					worker.postMessage(
						{
							type: 'init',
							id,
							rawKeyBytes: keyCopy,
							fileName: meta.fileName,
							mimeType: meta.mimeType,
							activeRoute: meta.activeRoute
						},
						[keyCopy]
					);
				})
			);
		}

		await Promise.all(initPromises);
	}

	async rekeyFromRawKey(
		rawKeyBytes: ArrayBuffer,
		meta: { fileName?: string; mimeType?: string; activeRoute?: string } = {}
	): Promise<void> {
		if (this.workers.length === 0) {
			await this.initFromRawKey(rawKeyBytes, meta);
			return;
		}
		await Promise.all(
			this.workers.map((worker) => {
				const id = this.nextId++;
				const keyCopy = rawKeyBytes.slice(0);
				return new Promise<void>((resolve, reject) => {
					this.pending.set(id, { resolve: () => resolve(), reject });
					worker.postMessage(
						{
							type: 'init',
							id,
							rawKeyBytes: keyCopy,
							fileName: meta.fileName,
							mimeType: meta.mimeType,
							activeRoute: meta.activeRoute
						},
						[keyCopy]
					);
				});
			})
		);
	}

	setActiveRoute(activeRoute: string): void {
		for (const worker of this.workers) {
			worker.postMessage({ type: 'set_route', activeRoute });
		}
	}

	private nextCryptoWorker(): Worker {
		if (this.workers.length < 2) {
			return this.workers[0];
		}
		// Dedicate workers[0] exclusively to serial BLAKE3 hashing; distribute AES-GCM across workers[1..n-1]
		const cryptoWorkerCount = this.workers.length - 1;
		const worker = this.workers[1 + (this.cursor % cryptoWorkerCount)];
		this.cursor++;
		return worker;
	}

	async initHash(): Promise<void> {
		if (this.workers.length === 0) {
			this.fallbackHashChunks = [];
			return;
		}
		const id = this.nextId++;
		return new Promise<void>((resolve, reject) => {
			this.pending.set(id, { resolve: () => resolve(), reject });
			this.workers[0].postMessage({ type: 'hashInit', id });
		});
	}

	async updateHash(bufferCopy: ArrayBuffer): Promise<void> {
		if (this.workers.length === 0) {
			this.fallbackHashChunks.push(new Uint8Array(bufferCopy));
			return;
		}
		const id = this.nextId++;
		return new Promise<void>((resolve, reject) => {
			this.pending.set(id, { resolve: () => resolve(), reject });
			this.workers[0].postMessage({ type: 'hashUpdate', id, buffer: bufferCopy }, [bufferCopy]);
		});
	}

	async digestHash(): Promise<string> {
		if (this.workers.length === 0) {
			const total = this.fallbackHashChunks.reduce((sum, c) => sum + c.byteLength, 0);
			const merged = new Uint8Array(total);
			let pos = 0;
			for (const c of this.fallbackHashChunks) {
				merged.set(c, pos);
				pos += c.byteLength;
			}
			this.fallbackHashChunks = [];
			return blake3(merged, 256);
		}
		const id = this.nextId++;
		return new Promise<string>((resolve, reject) => {
			this.pending.set(id, {
				resolve: (res) => resolve(res.digest ?? ''),
				reject
			});
			this.workers[0].postMessage({ type: 'hashDigest', id });
		});
	}

	async encryptChunk(
		chunkIndex: number,
		plainBuffer: ArrayBuffer,
		byteOffset = 0
	): Promise<ArrayBuffer> {
		if (this.workers.length === 0) {
			if (!this.fallbackKey) {
				throw new Error('Crypto pool not initialized.');
			}
			return encryptChunk(this.fallbackKey, chunkIndex, plainBuffer, byteOffset);
		}

		const worker = this.nextCryptoWorker();

		const id = this.nextId++;
		return new Promise<ArrayBuffer>((resolve, reject) => {
			this.pending.set(id, {
				resolve: (res) => resolve(res.data),
				reject
			});
			worker.postMessage(
				{ type: 'encrypt', id, chunkIndex, byteOffset, buffer: plainBuffer },
				[plainBuffer]
			);
		});
	}

	async decryptChunk(
		encryptedBuffer: ArrayBuffer
	): Promise<{ chunkIndex: number; byteOffset: number; data: ArrayBuffer }> {
		if (this.workers.length === 0) {
			if (!this.fallbackKey) {
				throw new Error('Crypto pool not initialized.');
			}
			return decryptChunk(this.fallbackKey, encryptedBuffer);
		}

		const worker = this.nextCryptoWorker();

		const id = this.nextId++;
		return new Promise<{ chunkIndex: number; byteOffset: number; data: ArrayBuffer }>(
			(resolve, reject) => {
				this.pending.set(id, {
					resolve: (res) =>
						resolve({
							chunkIndex: res.chunkIndex,
							byteOffset: res.byteOffset,
							data: res.data
						}),
					reject
				});
				worker.postMessage({ type: 'decrypt', id, buffer: encryptedBuffer }, [encryptedBuffer]);
			}
		);
	}

	/**
	 * Creates direct MessageChannel ports from transfer.worker.ts to dedicated workers[0] (BLAKE3)
	 * and workers[1..n-1] (multi-core AES-GCM direct file slice encryption).
	 */
	createSenderPorts(): { hashPort: MessagePort; encryptPorts: MessagePort[] } | null {
		if (this.workers.length === 0 || typeof MessageChannel === 'undefined') {
			return null;
		}
		const hashChan = new MessageChannel();
		this.workers[0].postMessage({ type: 'bind_transfer_port', port: hashChan.port1 }, [
			hashChan.port1
		]);

		const targetEncryptWorkers =
			this.workers.length >= 2 ? this.workers.slice(1) : [this.workers[0]];
		const encryptPorts: MessagePort[] = [];
		for (const w of targetEncryptWorkers) {
			const ch = new MessageChannel();
			w.postMessage({ type: 'bind_transfer_port', port: ch.port1 }, [ch.port1]);
			encryptPorts.push(ch.port2);
		}

		return { hashPort: hashChan.port2, encryptPorts };
	}

	/**
	 * Wires direct MessageChannel ports from each decrypt worker straight to opfs.worker.ts.
	 */
	bindOpfsPorts(registerPortOnOpfs: (port: MessagePort) => void): boolean {
		if (this.workers.length === 0 || typeof MessageChannel === 'undefined') {
			return false;
		}
		const targetDecryptWorkers =
			this.workers.length >= 2 ? this.workers.slice(1) : [this.workers[0]];
		for (const w of targetDecryptWorkers) {
			const ch = new MessageChannel();
			registerPortOnOpfs(ch.port1);
			w.postMessage({ type: 'bind_opfs_port', port: ch.port2 }, [ch.port2]);
		}
		return true;
	}

	clearOpfsPorts(): void {
		for (const w of this.workers) {
			w.postMessage({ type: 'bind_opfs_port', port: null });
		}
	}

	createRxInputPorts(): MessagePort[] {
		if (this.workers.length === 0 || typeof MessageChannel === 'undefined') {
			return [];
		}
		const targetDecryptWorkers =
			this.workers.length >= 2 ? this.workers.slice(1) : [this.workers[0]];
		const outPorts: MessagePort[] = [];
		for (const w of targetDecryptWorkers) {
			const ch = new MessageChannel();
			w.postMessage({ type: 'bind_rx_port', port: ch.port1 }, [ch.port1]);
			outPorts.push(ch.port2);
		}
		return outPorts;
	}

	clearRxInputPorts(): void {
		for (const w of this.workers) {
			w.postMessage({ type: 'bind_rx_port', port: null });
		}
	}

	async decryptChunkDirect(
		encryptedBuffer: ArrayBuffer,
		generation: number
	): Promise<{ chunkIndex: number; byteOffset: number; byteLength: number }> {
		if (this.workers.length === 0) {
			throw new Error('Crypto worker pool required for direct OPFS decryption.');
		}
		const worker = this.nextCryptoWorker();
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, {
				resolve: (res) =>
					resolve({
						chunkIndex: res.chunkIndex,
						byteOffset: res.byteOffset,
						byteLength: res.byteLength
					}),
				reject
			});
			worker.postMessage(
				{ type: 'decrypt_to_opfs', id, generation, buffer: encryptedBuffer },
				[encryptedBuffer]
			);
		});
	}

	async flushOpfsPorts(): Promise<void> {
		if (this.workers.length === 0) return;
		const targetDecryptWorkers =
			this.workers.length >= 2 ? this.workers.slice(1) : [this.workers[0]];
		await Promise.all(
			targetDecryptWorkers.map((worker) => {
				const id = this.nextId++;
				return new Promise<void>((resolve, reject) => {
					this.pending.set(id, { resolve: () => resolve(), reject });
					worker.postMessage({ type: 'opfs_barrier', id });
				});
			})
		);
	}

	terminate(): void {
		this.directRxAckHandler = null;
		for (const job of this.pending.values()) {
			job.reject(new Error('Crypto worker pool terminated.'));
		}
		this.pending.clear();
		for (const worker of this.workers) {
			worker.terminate();
		}
		this.workers = [];
		this.fallbackKey = null;
		this.fallbackHashChunks = [];
	}
}
