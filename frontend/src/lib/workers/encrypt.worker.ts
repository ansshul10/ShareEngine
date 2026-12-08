import { createBLAKE3, type IHasher } from 'hash-wasm';
import {
	isCompressibleFile,
	encryptWireFrame,
	decryptWireFrame
} from '../engine/wireFrame.ts';

let activeKey: CryptoKey | null = null;
let baseCompressible = false;
let activeRoute = 'P2P DIRECT';
let blake3Hasher: IHasher | null = null;

let senderFile: File | null = null;
let transferPort: MessagePort | null = null;
let opfsPort: MessagePort | null = null;
let rxPort: MessagePort | null = null;

// Incremental non-blocking background BLAKE3 file-range state (dedicated workers[0])
const HASH_SLAB_BYTES = 4 * 1024 * 1024;
let hashFileObj: File | null = null;
let hashCursor = 0;
let hashGoal = 0;
let hashLoopRunning = false;
let hashAborted = false;
let hashFinishRequested = false;
let hashFinishId = 0;
let hashGen = 0;
let hashStreamChain: Promise<void> = Promise.resolve();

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
	| { type: 'encrypt'; id: number; chunkIndex: number; byteOffset?: number; buffer: ArrayBuffer }
	| { type: 'decrypt'; id: number; buffer: ArrayBuffer }
	| { type: 'decrypt_to_opfs'; id: number; generation: number; buffer: ArrayBuffer }
	| { type: 'opfs_barrier'; id: number }
	| { type: 'bind_transfer_port'; port: MessagePort }
	| { type: 'bind_opfs_port'; port: MessagePort | null }
	| { type: 'bind_rx_port'; port: MessagePort | null }
	| { type: 'hashInit'; id: number }
	| { type: 'hashUpdate'; id: number; buffer: ArrayBuffer }
	| { type: 'hashDigest'; id: number };

type TransferPortInbound =
	| { type: 'bind_file'; file: File; activeRoute?: string }
	| {
			type: 'encrypt_slice';
			id: number;
			chunkIndex: number;
			byteOffset: number;
			length: number;
	  }
	| {
			type: 'encrypt_plain';
			id: number;
			chunkIndex: number;
			byteOffset: number;
			plainBuffer: ArrayBuffer;
	  }
	| { type: 'set_route'; activeRoute: string }
	| {
			type: 'hash_stream_init';
			prehashFile?: File;
			prehashBytes?: number;
			txSab?: SharedArrayBuffer;
	  }
	| { type: 'hash_stream_slab'; buffer: ArrayBuffer }
	| { type: 'hash_stream_finish'; id: number }
	| { type: 'hash_stream_abort' }
	| { type: 'hash_file_init'; file: File; targetOffset: number }
	| { type: 'hash_file_advance'; targetOffset: number }
	| { type: 'hash_file_finish'; id: number }
	| { type: 'hash_file_abort' };

type RxPortInbound = {
	type: 'rx_frame';
	generation: number;
	buffer: ArrayBuffer;
};

interface WorkerGlobalScope {
	onmessage: ((event: MessageEvent<WorkerInbound>) => void) | null;
	postMessage(message: unknown, transfer?: Transferable[]): void;
}

const workerSelf = self as unknown as WorkerGlobalScope;

async function pumpFileHashLoop(): Promise<void> {
	if (hashLoopRunning) return;
	hashLoopRunning = true;
	const myGen = hashGen;
	try {
		if (!blake3Hasher) {
			blake3Hasher = await createBLAKE3(256);
		}
		while (hashFileObj && !hashAborted && myGen === hashGen) {
			const limit = hashFinishRequested ? hashFileObj.size : Math.min(hashGoal, hashFileObj.size);
			if (hashCursor < limit) {
				const end = Math.min(hashCursor + HASH_SLAB_BYTES, limit);
				const slabBuf = await hashFileObj.slice(hashCursor, end).arrayBuffer();
				if (hashAborted || myGen !== hashGen || !hashFileObj) return;
				blake3Hasher.update(new Uint8Array(slabBuf));
				hashCursor = end;
				continue;
			}
			if (hashFinishRequested && hashCursor >= hashFileObj.size) {
				const digest = blake3Hasher.digest('hex');
				const replyId = hashFinishId;
				hashFileObj = null;
				transferPort?.postMessage({ type: 'hash_file_digest', id: replyId, digest });
				return;
			}
			break;
		}
	} finally {
		hashLoopRunning = false;
	}
}

async function handleDirectDecryptToOpfs(
	buffer: ArrayBuffer,
	generation: number,
	replyTarget: 'main' | 'rx_ack',
	id: number
): Promise<void> {
	if (!activeKey) {
		throw new Error('Crypto worker not initialized with AES-GCM key.');
	}
	if (!opfsPort) {
		throw new Error('OPFS direct port not bound on crypto worker.');
	}

	const { chunkIndex, byteOffset, data } = await decryptWireFrame(activeKey, buffer);
	const byteLength = data.byteLength;

	opfsPort.postMessage(
		{
			type: 'write',
			generation,
			chunkIndex,
			offset: byteOffset,
			buffer: data
		},
		[data]
	);

	if (replyTarget === 'rx_ack') {
		workerSelf.postMessage({
			type: 'rx_direct_ack',
			id: 0,
			chunkIndex,
			byteOffset,
			byteLength,
			generation
		});
	} else {
		workerSelf.postMessage({
			type: 'decrypted_direct',
			id,
			chunkIndex,
			byteOffset,
			byteLength,
			generation
		});
	}
}

function attachTransferPort(port: MessagePort): void {
	if (transferPort && transferPort !== port) {
		try {
			transferPort.onmessage = null;
			transferPort.close();
		} catch {
			// ignore
		}
	}
	transferPort = port;
	port.onmessage = async (event: MessageEvent<TransferPortInbound>) => {
		const msg = event.data;
		try {
			if (msg.type === 'bind_file') {
				senderFile = msg.file;
				baseCompressible = isCompressibleFile(msg.file.name, msg.file.type);
				if (msg.activeRoute) {
					activeRoute = msg.activeRoute;
				}
				return;
			}

			if (msg.type === 'set_route') {
				activeRoute = msg.activeRoute;
				return;
			}

			if (msg.type === 'encrypt_plain') {
				if (!activeKey) {
					throw new Error('Encrypt worker missing AES-GCM key.');
				}
				const plainLen = msg.plainBuffer.byteLength;
				const shouldCompress = baseCompressible && activeRoute !== 'LOCAL LAN';
				const encrypted = await encryptWireFrame(
					activeKey,
					msg.chunkIndex,
					msg.byteOffset,
					msg.plainBuffer,
					shouldCompress
				);
				port.postMessage(
					{
						type: 'encrypted_slice',
						id: msg.id,
						chunkIndex: msg.chunkIndex,
						byteOffset: msg.byteOffset,
						plainLen,
						buffer: encrypted
					},
					[encrypted]
				);
				return;
			}

			if (msg.type === 'encrypt_slice') {
				if (!activeKey || !senderFile) {
					throw new Error('Encrypt worker missing key or bound File.');
				}
				const end = Math.min(msg.byteOffset + msg.length, senderFile.size);
				const plainBuffer = await senderFile.slice(msg.byteOffset, end).arrayBuffer();
				const plainLen = plainBuffer.byteLength;
				const shouldCompress = baseCompressible && activeRoute !== 'LOCAL LAN';
				const encrypted = await encryptWireFrame(
					activeKey,
					msg.chunkIndex,
					msg.byteOffset,
					plainBuffer,
					shouldCompress
				);
				port.postMessage(
					{
						type: 'encrypted_slice',
						id: msg.id,
						chunkIndex: msg.chunkIndex,
						byteOffset: msg.byteOffset,
						plainLen,
						buffer: encrypted
					},
					[encrypted]
				);
				return;
			}

			if (msg.type === 'hash_stream_init') {
				hashGen++;
				const myGen = hashGen;
				hashAborted = false;
				const txSab = msg.txSab;
				hashStreamChain = hashStreamChain.then(async () => {
					if (hashAborted || myGen !== hashGen) return;
					if (!blake3Hasher) {
						blake3Hasher = await createBLAKE3(256);
					}
					blake3Hasher.init();
					if (msg.prehashFile && typeof msg.prehashBytes === 'number' && msg.prehashBytes > 0) {
						let prePos = 0;
						while (prePos < msg.prehashBytes && !hashAborted && myGen === hashGen) {
							const preEnd = Math.min(prePos + HASH_SLAB_BYTES, msg.prehashBytes);
							const buf = await msg.prehashFile.slice(prePos, preEnd).arrayBuffer();
							if (hashAborted || myGen !== hashGen) return;
							blake3Hasher.update(new Uint8Array(buf));
							prePos = preEnd;
						}
					}

					// Zero-copy SharedArrayBuffer slot ring hashing when crossOriginIsolated is enabled
					if (txSab) {
						const TX_SLOTS = 4;
						const TX_DATA_BASE = 4096;
						const ctrl = new Int32Array(txSab, 0, 16);
						const dataU8 = new Uint8Array(txSab);
						let hashSlot = 0;

						while (!hashAborted && myGen === hashGen) {
							const state = Atomics.load(ctrl, hashSlot);
							if (state === 1) {
								const len = Atomics.load(ctrl, 4 + hashSlot);
								const start = TX_DATA_BASE + hashSlot * HASH_SLAB_BYTES;
								// hash-wasm accepts Uint8Array subarray cleanly without copying out of SAB
								blake3Hasher.update(dataU8.subarray(start, start + len));
								Atomics.store(ctrl, hashSlot, 2);
								Atomics.notify(ctrl, hashSlot, 1);
								hashSlot = (hashSlot + 1) % TX_SLOTS;
								continue;
							}
							if (Atomics.load(ctrl, 9) === 1) {
								// Transfer finished and current slot already consumed
								break;
							}
							if (Atomics.load(ctrl, 10) === 1) {
								return;
							}
							const seqBefore = Atomics.load(ctrl, 8);
							if (Atomics.load(ctrl, hashSlot) === 1 || Atomics.load(ctrl, 9) === 1) {
								continue;
							}
							if (typeof (Atomics as { waitAsync?: unknown }).waitAsync === 'function') {
								const res = (
									Atomics as unknown as {
										waitAsync(arr: Int32Array, idx: number, val: number): { async: boolean; value: Promise<string> };
									}
								).waitAsync(ctrl, 8, seqBefore);
								if (res.async) {
									await res.value;
								}
							} else {
								Atomics.wait(ctrl, 8, seqBefore, 2);
								await new Promise((r) => setTimeout(r, 0));
							}
						}
					}
				});
				return;
			}

			if (msg.type === 'hash_stream_slab') {
				const myGen = hashGen;
				const slabBuf = msg.buffer;
				hashStreamChain = hashStreamChain.then(() => {
					if (hashAborted || myGen !== hashGen || !blake3Hasher) return;
					blake3Hasher.update(new Uint8Array(slabBuf));
				});
				return;
			}

			if (msg.type === 'hash_stream_finish') {
				const myGen = hashGen;
				const replyId = msg.id;
				hashStreamChain = hashStreamChain.then(() => {
					if (hashAborted || myGen !== hashGen || !blake3Hasher) return;
					const digest = blake3Hasher.digest('hex');
					port.postMessage({ type: 'hash_file_digest', id: replyId, digest });
				});
				return;
			}

			if (msg.type === 'hash_stream_abort') {
				hashGen++;
				hashAborted = true;
				hashFileObj = null;
				hashFinishRequested = false;
				return;
			}

			if (msg.type === 'hash_file_init') {
				hashGen++;
				if (!blake3Hasher) {
					blake3Hasher = await createBLAKE3(256);
				}
				blake3Hasher.init();
				hashFileObj = msg.file;
				hashCursor = 0;
				hashGoal = Math.min(msg.file.size, Math.max(0, msg.targetOffset));
				hashAborted = false;
				hashFinishRequested = false;
				hashFinishId = 0;
				void pumpFileHashLoop();
				return;
			}

			if (msg.type === 'hash_file_advance') {
				if (msg.targetOffset > hashGoal) {
					hashGoal = msg.targetOffset;
				}
				void pumpFileHashLoop();
				return;
			}

			if (msg.type === 'hash_file_finish') {
				hashFinishRequested = true;
				hashFinishId = msg.id;
				if (hashFileObj) {
					hashGoal = hashFileObj.size;
				}
				void pumpFileHashLoop();
				return;
			}

			if (msg.type === 'hash_file_abort') {
				hashGen++;
				hashAborted = true;
				hashFileObj = null;
				hashFinishRequested = false;
				return;
			}
		} catch (err) {
			port.postMessage({
				type: 'error',
				id: 'id' in msg ? msg.id : 0,
				message: err instanceof Error ? err.message : 'Direct worker crypto failure.'
			});
		}
	};
}

function attachRxPort(port: MessagePort | null): void {
	if (rxPort && rxPort !== port) {
		try {
			rxPort.onmessage = null;
			rxPort.close();
		} catch {
			// ignore
		}
	}
	rxPort = port;
	if (!port) return;

	port.onmessage = async (event: MessageEvent<RxPortInbound>) => {
		const msg = event.data;
		if (msg.type !== 'rx_frame') return;
		try {
			await handleDirectDecryptToOpfs(msg.buffer, msg.generation, 'rx_ack', 0);
		} catch (err) {
			workerSelf.postMessage({
				type: 'error',
				id: 0,
				message: err instanceof Error ? err.message : 'Direct RX decryption failed.'
			});
		}
	};
}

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

		if (msg.type === 'bind_transfer_port') {
			attachTransferPort(msg.port);
			return;
		}

		if (msg.type === 'bind_opfs_port') {
			if (opfsPort && opfsPort !== msg.port) {
				try {
					opfsPort.close();
				} catch {
					// ignore
				}
			}
			opfsPort = msg.port;
			return;
		}

		if (msg.type === 'bind_rx_port') {
			attachRxPort(msg.port);
			return;
		}

		if (msg.type === 'opfs_barrier') {
			if (!opfsPort) {
				workerSelf.postMessage({ type: 'opfs_barrier_ok', id: msg.id });
				return;
			}
			const ch = new MessageChannel();
			ch.port1.onmessage = () => {
				try {
					ch.port1.close();
				} catch {
					// ignore
				}
				workerSelf.postMessage({ type: 'opfs_barrier_ok', id: msg.id });
			};
			opfsPort.postMessage({ type: 'barrier', ackPort: ch.port2 }, [ch.port2]);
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
			const shouldCompress = baseCompressible && activeRoute !== 'LOCAL LAN';
			const encrypted = await encryptWireFrame(
				activeKey,
				msg.chunkIndex,
				msg.byteOffset ?? 0,
				msg.buffer,
				shouldCompress
			);
			workerSelf.postMessage(
				{ type: 'encrypted', id: msg.id, chunkIndex: msg.chunkIndex, buffer: encrypted },
				[encrypted]
			);
			return;
		}

		if (msg.type === 'decrypt') {
			const { chunkIndex, byteOffset, data } = await decryptWireFrame(activeKey, msg.buffer);
			workerSelf.postMessage(
				{
					type: 'decrypted',
					id: msg.id,
					chunkIndex,
					byteOffset,
					buffer: data
				},
				[data]
			);
			return;
		}

		if (msg.type === 'decrypt_to_opfs') {
			await handleDirectDecryptToOpfs(msg.buffer, msg.generation, 'main', msg.id);
		}
	} catch (err) {
		workerSelf.postMessage({
			type: 'error',
			id: 'id' in msg ? msg.id : 0,
			message: err instanceof Error ? err.message : 'Worker crypto failure.'
		});
	}
};
