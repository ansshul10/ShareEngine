import { getBackendUrls, getWtBaseUrl } from '#lib/config.ts';
import {
	INITIAL_CHUNK_SIZE,
	TransferController,
	streamFileEncrypted,
	streamFileEncryptedViaWorker,
	streamZipEncrypted,
	type ChunkTransport
} from '#lib/engine/chunker.ts';
import {
	CryptoWorkerPool,
	decapsulatePqSecret,
	decodeHashKeyBytes,
	decryptTextPayload,
	deriveDtlsBindAuthKey,
	derivePqHybridSessionKey,
	deriveSignalingKey,
	encapsulatePqSecret,
	encryptTextPayload,
	generateKey,
	generatePqKeyPair,
	sealSignalingPayload,
	unsealSignalingPayload,
	unwrapMasterKeyWithPassword,
	unwrapSessionKeyWithPq,
	wrapMasterKeyWithPassword,
	wrapSessionKeyWithPq,
	type PqKeyPair
} from '#lib/engine/crypto.ts';
import { FLAG_DTLS_NATIVE, RAW_LAN_HEADER_LENGTH } from '#lib/engine/wireFrame.ts';
import {
	isMobileKeepAliveActive,
	startMobileKeepAlive,
	stopMobileKeepAlive,
	updateMediaSessionLabel,
	withTransferWebLock
} from '#lib/engine/keepalive.ts';
import { detectMediaKind, MediaPreviewer } from '#lib/engine/preview.ts';
import {
	DiskSaver,
	FALLBACK_MEMORY_WARN_BYTES,
	pickSaveDirectoryIfSupported,
	supportsFileSystemAccess,
	supportsOpfsStaging
} from '#lib/engine/saver.ts';
import { SwarmManager } from '#lib/engine/swarm.ts';
import { RelayWireSocket, supportsWebTransport } from '#lib/engine/transport.ts';
import { acquireWakeLock, releaseWakeLock } from '#lib/engine/wakelock.ts';
import {
	fetchIceServers,
	getLocalDeviceCapabilities,
	getRecommendedWebRtcPoolSize,
	WebRtcTransport,
	type LanStatsTelemetry,
	type PeerCapabilities
} from '#lib/engine/webrtc.ts';
import type { ZipInputEntry } from '#lib/workers/zip.worker.ts';
import { historyStore } from '#lib/stores/history.svelte.ts';
import {
	roomStore,
	type ActiveRoute,
	type QueueFileMeta
} from '#lib/stores/room.svelte.ts';
import { transferStore, type SpeedCapMBps } from '#lib/stores/transfer.svelte.ts';

export interface QueueFileItem {
	id: string;
	name: string;
	path: string;
	file: File;
}

export type SenderPayload =
	| { kind: 'file'; file: File }
	| { kind: 'folder'; entries: ZipInputEntry[]; archiveName: string; rawTotalBytes: number }
	| { kind: 'queue'; files: QueueFileItem[]; totalBytes: number };

interface ControlEnvelope {
	type: string;
	file_id?: string;
	file_name?: string;
	file_size?: number;
	mime_type?: string;
	total_chunks?: number;
	final_file_size?: number;
	blake3?: string;
	burn_after_read?: boolean;
	swarm_mode?: boolean;
	room_type?: 'file' | 'text';
	password_protected?: boolean;
	password_salt?: string;
	wrapped_key?: string;
	encrypted_text?: string;
	updated_at?: number;
	burn?: boolean;
	is_folder_zip?: boolean;
	peer_id?: string;
	from_peer_id?: string;
	target_peer_id?: string;
	existing_peers?: string[];
	sender_peer_id?: string;
	peer_count?: number;
	role?: string;
	grace_secs?: number;
	reason?: string;
	chunkIndex?: number;
	chunk_index?: number;
	byteOffset?: number;
	byte_offset?: number;
	chunks?: number[];
	sdp?: string;
	sdp_enc?: string;
	candidate?: RTCIceCandidateInit;
	cand_enc?: string;
	pcIndex?: number;
	pc_index?: number;
	route?: ActiveRoute;
	stealth?: boolean;
	pq_public_key?: string;
	pq_ciphertext?: string;
	pq_active?: boolean;
	wrapped_session_key?: string;
	caps?: PeerCapabilities;
	dtls_double_lock?: boolean;
	active?: boolean;
	seq?: number;
	paused?: boolean;
	by?: 'sender' | 'receiver';
	maxMbps?: number | null;
	files?: QueueFileMeta[];
	file_ids?: string[];
	queue_index?: number;
	queue_total?: number;
	error?: string;
	code?: string;
	message?: string;
}

export const transferController = new TransferController();

function mapServerError(code?: string, reason?: string): string {
	if (reason === 'MAX_DOWNLOADS_REACHED') {
		return 'Room self-destructed after reaching its max download limit.';
	}
	if (reason === 'ROOM_EXPIRED') {
		return 'Room expired by Dead-Man’s Switch TTL.';
	}
	if (reason === 'BURN_AFTER_READ') {
		return 'Room cleared and permanently burned.';
	}
	switch (code) {
		case 'ROOM_NOT_FOUND':
			return 'Room not found or expired. Ask sender to create a new transfer.';
		case 'ROOM_FULL':
			return 'This room already has an active peer connected.';
		case 'MONTHLY_CAP_REACHED':
			return 'Monthly 9.5 TB Stealth Relay cap reached. Switch off Stealth Mode for Direct P2P.';
		case 'ROOM_CAPACITY_EXCEEDED':
			return 'Relay server is temporarily at maximum active rooms.';
		case 'INVALID_PIN':
			return 'Invalid 6-digit PIN format.';
		case 'PAYLOAD_TOO_LARGE':
			return 'Text payload exceeds 1 MB limit for encrypted clipboard rooms.';
		default:
			return code ? `Relay error: ${code}` : 'Connection failed.';
	}
}

class SpeedTracker {
	private startTime = 0;
	private initialBytes = 0;
	private lastSampleTime = 0;
	private lastSampleBytes = 0;
	private lastAdvanceAt = 0;
	private smoothedBytesPerSec = 0;

	start(initialBytes = 0): void {
		const now = performance.now();
		this.startTime = now;
		this.initialBytes = initialBytes;
		this.lastSampleTime = now;
		this.lastSampleBytes = initialBytes;
		this.lastAdvanceAt = now;
		this.smoothedBytesPerSec = 0;
	}

	update(totalBytes: number, fileSize: number): void {
		const now = performance.now();
		const elapsedSec = Math.max((now - this.startTime) / 1000, 0.001);
		transferStore.elapsedSeconds = Math.floor(elapsedSec);

		if (totalBytes > this.lastSampleBytes) {
			this.lastAdvanceAt = now;
		}

		const deltaMs = now - this.lastSampleTime;
		const isComplete = fileSize > 0 && totalBytes >= fileSize;

		// Ignore sub-150ms final slivers so a tiny tail tick never spikes speed into fake GB/s
		if (deltaMs >= 200 || (isComplete && this.smoothedBytesPerSec === 0)) {
			const deltaBytes = Math.max(0, totalBytes - this.lastSampleBytes);
			const instantBps =
				deltaMs >= 150
					? (deltaBytes / deltaMs) * 1000
					: Math.max(0, totalBytes - this.initialBytes) / elapsedSec;
			this.smoothedBytesPerSec =
				this.smoothedBytesPerSec === 0
					? instantBps
					: this.smoothedBytesPerSec * 0.65 + instantBps * 0.35;

			this.lastSampleTime = now;
			this.lastSampleBytes = totalBytes;

			transferStore.speedMBps =
				Math.round((this.smoothedBytesPerSec / (1024 * 1024)) * 10) / 10;
		}

		if (isComplete) {
			transferStore.etaSeconds = 0;
		} else if (this.smoothedBytesPerSec > 0 && fileSize > totalBytes) {
			transferStore.etaSeconds = Math.ceil(
				(fileSize - totalBytes) / this.smoothedBytesPerSec
			);
		}
	}

	tickIdle(totalBytes: number, fileSize: number): void {
		if (this.startTime === 0) return;
		const now = performance.now();
		const elapsedSec = Math.max((now - this.startTime) / 1000, 0.001);
		transferStore.elapsedSeconds = Math.floor(elapsedSec);

		if (totalBytes > this.lastSampleBytes || (fileSize > 0 && totalBytes >= fileSize)) {
			this.update(totalBytes, fileSize);
			return;
		}

		const idleMs = now - this.lastAdvanceAt;
		if (idleMs >= 3000) {
			this.smoothedBytesPerSec = 0;
			transferStore.speedMBps = 0;
			transferStore.etaSeconds = null;
		} else if (idleMs >= 1500 && this.smoothedBytesPerSec > 0) {
			this.smoothedBytesPerSec *= 0.4;
			transferStore.speedMBps =
				Math.round((this.smoothedBytesPerSec / (1024 * 1024)) * 10) / 10;
		}
	}
}

let activeWire: RelayWireSocket | null = null;
let activeRtc: WebRtcTransport | null = null;
let activeSwarm: SwarmManager | null = null;
let activePreviewer: MediaPreviewer | null = null;
let activeAbort: AbortController | null = null;
let activeSaver: DiskSaver | null = null;
let activeDirHandle: FileSystemDirectoryHandle | null = null;
let activeCryptoPool: CryptoWorkerPool | null = null;
let activePayload: SenderPayload | null = null;
let activeSessionId = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let visibilityUnbind: (() => void) | null = null;
let triggerVisibilityReconnect: (() => void) | null = null;
let onReceiverDownloadActivated: (() => void) | null = null;

// Key & PQ state for current room
let classicalSessionKeyRaw: ArrayBuffer | null = null;
let pqCandidateKeyRaw: ArrayBuffer | null = null;
let activeTransferKeyRaw: ArrayBuffer | null = null;
let activeSignalingKey: CryptoKey | null = null;
let activeDtlsAuthKey: CryptoKey | null = null;
let rxPqKeyPair: PqKeyPair | null = null;
let pqHandshakeDone = false;
let pqResolveWaiters: (() => void)[] = [];

// v3.0 capability negotiation & DTLS-Native state
let remoteCaps: PeerCapabilities = { proto: 2, dtlsNative: false, maxPcs: 3, sab: false };
let remotePqDoubleLock = false;
let peerCapsKnown = false;
let peerCapsWaiters: (() => void)[] = [];
let outRtcSigSeq = 0;
let lastInRtcSigSeq = 0;
let rtcSigSendChain: Promise<void> = Promise.resolve();
let receiverDtlsNativeArmed = false;

function resolvePeerCapsWaiters(): void {
	while (peerCapsWaiters.length > 0) {
		peerCapsWaiters.shift()?.();
	}
}

function waitForPeerCaps(timeoutMs = 200): Promise<void> {
	if (peerCapsKnown) return Promise.resolve();
	return new Promise((resolve) => {
		let done = false;
		const timer = setTimeout(() => {
			if (!done) {
				done = true;
				resolve();
			}
		}, timeoutMs);
		peerCapsWaiters.push(() => {
			if (!done) {
				done = true;
				clearTimeout(timer);
				resolve();
			}
		});
	});
}

function applyStatsTelemetry(stats: LanStatsTelemetry): void {
	const t = transferStore.telemetry;
	t.dtlsCipher = stats.dtlsCipher;
	t.networkType = stats.networkType;
	t.activePcs = stats.activePcs;
	t.chunkBytes = stats.chunkBytes;
	t.rttMs = stats.rttMs;
	t.packetsDiscarded = stats.packetsDiscarded;
	t.slotDebugSummary = stats.slotDebugSummary ?? '';
	t.activeMode = roomStore.dtlsNativeActive
		? 'DTLS-NATIVE E2EE'
		: roomStore.pqDoubleLock && roomStore.activeRoute === 'LOCAL LAN'
			? 'PQ DOUBLE-LOCK'
			: 'AES-GCM 256';
	t.allocMode = roomStore.sabActive ? 'SAB RING' : 'POOL ZERO-GC';

	const dropBurst = stats.intervalPacketsDiscarded ?? stats.packetsDiscarded;
	if (directOpfsPaused || t.ringQueuedBytes >= (IS_MOBILE_RX ? 28 : 48) * 1024 * 1024) {
		t.bottleneck = 'RECEIVER DISK';
	} else if (
		t.rttMs > 30 ||
		dropBurst > 5 ||
		(stats.maxSlotBufferedBytes > 1024 * 1024 &&
			stats.maxSlotBufferedBytes > Math.max(512 * 1024, stats.minSlotBufferedBytes) * 3)
	) {
		t.bottleneck = 'SCTP CWND';
	} else if (
		t.backpressureStallMs >= 250 &&
		stats.totalBufferedBytes >= stats.totalHeadroomBytes * 0.55 &&
		t.rttMs < 15 &&
		dropBurst === 0
	) {
		t.bottleneck = 'PHY LINK';
	} else if (t.cryptoMs >= 200 && stats.totalBufferedBytes < 1024 * 1024) {
		t.bottleneck = 'CRYPTO CPU';
	} else if (t.diskReadMs >= 200 && stats.totalBufferedBytes < 1024 * 1024) {
		t.bottleneck = 'SENDER DISK';
	} else {
		t.bottleneck = 'OPTIMAL';
	}
}

export function setPqDoubleLock(enabled: boolean): void {
	roomStore.pqDoubleLock = enabled;
	if (activeWire?.isOpen()) {
		activeWire.sendJson({ type: 'dtls_double_lock_pref', dtls_double_lock: enabled });
	}
}

// Live Text room key state
let activeTextKeyRaw: ArrayBuffer | null = null;

// Receiver ordered assembly state
const MAX_PENDING_RX_CHUNKS = 512;
const RX_PAUSE_RESUME_WATERMARK = 128;
const RX_WRITE_COALESCE_BYTES = 2 * 1024 * 1024; // 2 MB coalesced disk + BLAKE3 batching (4 MB on LAN)
const IS_MOBILE_RX =
	typeof navigator !== 'undefined' &&
	/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
// Generous flow_pace buffer above 60% rxSab heap detach (opfs.worker.ts detaches slots before blocking ingress)
const DIRECT_OPFS_PAUSE_BYTES = (IS_MOBILE_RX ? 36 : 64) * 1024 * 1024;
const DIRECT_OPFS_RESUME_BYTES = (IS_MOBILE_RX ? 18 : 32) * 1024 * 1024;
const SW_STREAM_PAUSE_BYTES = 32 * 1024 * 1024; // Service Worker ReadableStream backpressure watermark
const SW_STREAM_RESUME_BYTES = 12 * 1024 * 1024;
let rxFileGeneration = 0;
let opfsFileGeneration = 0;
let rxDirectOpfsMode = false;
let directRxInFlight = 0;
let rxFinalizing = false;
let rxVerifyMs: number | null = null;

if (typeof window !== 'undefined') {
	window.__SHAREENGINE_METRICS__ = () => ({
		role: roomStore.role,
		status: roomStore.status,
		errorMessage: roomStore.errorMessage,
		activeRoute: roomStore.activeRoute,
		progressPercent: transferStore.progressPercent,
		bytesTransferred: transferStore.bytesTransferred,
		fileSize: transferStore.fileSize,
		speedMBps: transferStore.speedMBps,
		integrityStatus: roomStore.integrityStatus,
		blake3Digest: roomStore.blake3Digest,
		dtlsNativeActive: roomStore.dtlsNativeActive,
		crossOriginIsolated: window.crossOriginIsolated,
		verifyMs: rxVerifyMs,
		telemetry: { ...transferStore.telemetry }
	});
}
let directRxPendingLengths = new Map<number, number>();
let directRxContiguousBytes = 0;
let rxContiguousBytes = 0;
let totalUniqueRxBytes = 0;
let directOpfsUnflushedBytes = 0;
let directOpfsPaused = false;
let swStreamPaused = false;
let activeRelayRxWorker: Worker | null = null;
let rxDrainRunning = false;
let rxDrainRequested = false;
let nextWriteIndex = 0;
let pendingRxChunks = new Map<number, ArrayBuffer>();
let rxWriteChain: Promise<void> = Promise.resolve();
let rxFailed = false;
let rxEofExpectedTotal: number | null = null;
let rxExpectedBlake3: string | null = null;
let rxDownloadStarted = false;
let rxQueueActive = false;
let rxCompletedQueueFiles = 0;
let rxGapTimer: ReturnType<typeof setTimeout> | null = null;
let rxPausedByBackpressure = false;
let monthlyCapReachedOnServer = false;
let myRxPeerId = '';
let highestHashedSenderChunk = -1;

function stopRelayRxWorker(): void {
	if (activeRelayRxWorker) {
		try {
			activeRelayRxWorker.postMessage({ type: 'close' });
			activeRelayRxWorker.terminate();
		} catch {
			// ignore
		}
		activeRelayRxWorker = null;
	}
	activeCryptoPool?.clearRxInputPorts();
}

// Multi-file queue tracking & file_ready ACK state on Sender
let activeQueueFiles: QueueFileItem[] = [];
let activeQueueFileIndex = 0;
let waitingFileReadyId: string | null = null;
let resolveFileReady: (() => void) | null = null;

// Swarm chunk byte-range map on Sender for late-joiner on-demand backfill
const senderChunkOffsets = new Map<number, { offset: number; length: number }>();

// Cached sender metadata
let senderMetadataEnvelope: Record<string, unknown> | null = null;
let senderQueueManifest: QueueFileMeta[] = [];

function clearHeartbeatTimer(): void {
	if (heartbeatTimer) {
		clearInterval(heartbeatTimer);
		heartbeatTimer = null;
	}
}

function startHeartbeatTimer(getWire: () => RelayWireSocket | null): void {
	clearHeartbeatTimer();
	heartbeatTimer = setInterval(() => {
		const w = getWire();
		if (!w || !w.isOpen()) return;
		if (
			roomStore.status === 'transferring' ||
			transferController.paused ||
			transferStore.isPaused
		) {
			w.sendJson({ type: 'heartbeat' });
		}
	}, 55_000);
}

function waitForFileReadyAck(fileId: string, timeoutMs = 15_000): Promise<void> {
	return new Promise((resolve) => {
		waitingFileReadyId = fileId;
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (waitingFileReadyId === fileId) {
				waitingFileReadyId = null;
				resolveFileReady = null;
			}
			resolve();
		};
		resolveFileReady = finish;
		const timer = setTimeout(finish, timeoutMs);
	});
}

function bindVisibilityRecovery(): void {
	if (typeof document === 'undefined' || visibilityUnbind) return;
	const handler = () => {
		if (document.visibilityState !== 'visible') return;
		if (
			roomStore.status === 'reconnecting' ||
			(roomStore.status === 'transferring' && (!activeWire || !activeWire.isOpen()))
		) {
			triggerVisibilityReconnect?.();
		}
		if (roomStore.status === 'transferring' && !transferController.paused) {
			transferController.resume();
		}
	};
	document.addEventListener('visibilitychange', handler);
	visibilityUnbind = () => document.removeEventListener('visibilitychange', handler);
}

function unbindVisibilityRecovery(): void {
	visibilityUnbind?.();
	visibilityUnbind = null;
	triggerVisibilityReconnect = null;
}

export async function checkBackendHealth(): Promise<boolean> {
	const { httpBase } = getBackendUrls();
	try {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 2500);
		const res = await fetch(`${httpBase}/health`, { signal: controller.signal });
		clearTimeout(timer);
		return res.ok;
	} catch {
		return false;
	}
}

function clearReconnectTimer(): void {
	if (reconnectTimer) {
		clearTimeout(reconnectTimer);
		reconnectTimer = null;
	}
}

function resolvePqWaiters(): void {
	for (const r of pqResolveWaiters.splice(0)) {
		r();
	}
}

function waitForPqHandshake(timeoutMs = 1500): Promise<void> {
	if (pqHandshakeDone) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			pqResolveWaiters = pqResolveWaiters.filter((fn) => fn !== finish);
			resolve();
		}, timeoutMs);
		const finish = () => {
			clearTimeout(timer);
			resolve();
		};
		pqResolveWaiters.push(finish);
	});
}

export function pauseTransfer(): void {
	transferController.pause();
	transferStore.isPaused = true;
	activeWire?.sendJson({ type: 'pause' });
}

export function resumeTransfer(): void {
	transferController.resume();
	transferStore.isPaused = false;
	activeWire?.sendJson({ type: 'resume' });
}

export function setSpeedCap(mbps: SpeedCapMBps): void {
	transferStore.speedCapMBps = mbps;
	transferController.setSpeedCapMBps(mbps);
}

export async function toggleMobileKeepAlive(enabled: boolean): Promise<boolean> {
	if (!enabled) {
		stopMobileKeepAlive();
		roomStore.keepAliveEnabled = false;
		return false;
	}
	const started = await startMobileKeepAlive(transferStore.fileName || undefined);
	roomStore.keepAliveEnabled = started;
	return started;
}

export function toggleQueueFileSelection(fileId: string): void {
	if (roomStore.selectedFileIds.includes(fileId)) {
		roomStore.selectedFileIds = roomStore.selectedFileIds.filter((id) => id !== fileId);
	} else {
		roomStore.selectedFileIds = [...roomStore.selectedFileIds, fileId];
	}
}

export function selectAllQueueFiles(): void {
	roomStore.selectedFileIds = roomStore.queueFiles.map((f) => f.id);
}

export async function updateLiveText(plainText: string): Promise<void> {
	roomStore.decryptedText = plainText;
	if (!activeWire || !activeWire.isOpen() || !activeTextKeyRaw) return;
	const byteSize = new TextEncoder().encode(plainText).byteLength;
	if (byteSize > 1024 * 1024) {
		roomStore.errorMessage = 'Text payload exceeds 1 MB limit for encrypted clipboard rooms.';
		return;
	}
	const encrypted_text = await encryptTextPayload(activeTextKeyRaw, plainText);
	roomStore.encryptedText = encrypted_text;
	roomStore.textLastUpdatedAt = Date.now();
	activeWire.sendJson({
		type: 'text_sync_update',
		encrypted_text,
		updated_at: roomStore.textLastUpdatedAt
	});
}

export function clearAndBurnTextRoom(): void {
	if (activeWire && activeWire.isOpen()) {
		activeWire.sendJson({ type: 'text_room_clear', burn: true });
	}
	roomStore.decryptedText = '';
	roomStore.encryptedText = '';
	roomStore.status = 'done';
	setTimeout(() => {
		activeWire?.close(1000, 'burned text room');
	}, 80);
}

export async function stopRelaySession(silent = false): Promise<void> {
	const shouldNotifyPeerCancel =
		!silent &&
		roomStore.status !== 'idle' &&
		roomStore.status !== 'done' &&
		roomStore.status !== 'error';

	if (shouldNotifyPeerCancel) {
		const cancelObj = {
			type: 'transfer_cancelled',
			by: roomStore.role === 'receiver' ? 'receiver' : 'sender'
		};
		try {
			activeRtc?.sendControlText(JSON.stringify(cancelObj));
		} catch {
			// ignore
		}
		if (activeWire?.isOpen()) {
			try {
				activeWire.sendJson(cancelObj);
				// Brief flush so peer receives transfer_cancelled cleanly before TCP close triggers peer_reconnecting
				await new Promise((r) => setTimeout(r, 60));
			} catch {
				// ignore
			}
		}
	}

	activeSessionId++;
	clearReconnectTimer();
	clearHeartbeatTimer();
	if (rxGapTimer) {
		clearTimeout(rxGapTimer);
		rxGapTimer = null;
	}
	unbindVisibilityRecovery();
	onReceiverDownloadActivated = null;
	transferController.setRemoteFlowControl({ paused: false, maxMbps: null });
	transferController.resume();
	transferStore.isPaused = false;

	if (activeAbort) {
		activeAbort.abort();
		activeAbort = null;
	}
	if (activeRtc) {
		activeRtc.close();
		activeRtc = null;
	}
	if (activeSwarm) {
		activeSwarm.close();
		activeSwarm = null;
	}
	if (activePreviewer) {
		activePreviewer.dispose();
		activePreviewer = null;
	}
	if (activeWire) {
		const wire = activeWire;
		activeWire = null;
		wire.onopen = null;
		wire.ontext = null;
		wire.onbinary = null;
		wire.onerror = null;
		wire.onclose = null;
		wire.close(1000, 'session ended');
	}
	stopRelayRxWorker();
	if (activeSaver) {
		activeSaver.setWriteAckHandler(null);
		activeSaver.setDirectIngestAckHandler(null);
		activeSaver.setWorkerErrorHandler(null);
		await activeSaver.abort();
		activeSaver = null;
	}
	activeDirHandle = null;
	if (activeCryptoPool) {
		activeCryptoPool.terminate();
		activeCryptoPool = null;
	}

	activePayload = null;
	senderMetadataEnvelope = null;
	senderQueueManifest = [];
	activeQueueFiles = [];
	activeQueueFileIndex = 0;
	waitingFileReadyId = null;
	resolveFileReady?.();
	resolveFileReady = null;
	senderChunkOffsets.clear();
	classicalSessionKeyRaw = null;
	pqCandidateKeyRaw = null;
	activeTransferKeyRaw = null;
	activeSignalingKey = null;
	activeDtlsAuthKey = null;
	activeTextKeyRaw = null;
	rxPqKeyPair = null;
	pqHandshakeDone = false;
	resolvePqWaiters();
	remoteCaps = { proto: 2, dtlsNative: false, maxPcs: 3, sab: false };
	remotePqDoubleLock = false;
	peerCapsKnown = false;
	resolvePeerCapsWaiters();
	outRtcSigSeq = 0;
	lastInRtcSigSeq = 0;
	rtcSigSendChain = Promise.resolve();
	receiverDtlsNativeArmed = false;
	rxFileGeneration++;
	opfsFileGeneration++;
	rxDirectOpfsMode = false;
	directRxInFlight = 0;
	rxFinalizing = false;
	rxVerifyMs = null;
	directRxPendingLengths.clear();
	directRxContiguousBytes = 0;
	rxContiguousBytes = 0;
	totalUniqueRxBytes = 0;
	directOpfsUnflushedBytes = 0;
	directOpfsPaused = false;
	rxDrainRunning = false;
	rxDrainRequested = false;
	nextWriteIndex = 0;
	pendingRxChunks.clear();
	rxWriteChain = Promise.resolve();
	rxFailed = false;
	rxEofExpectedTotal = null;
	rxExpectedBlake3 = null;
	rxDownloadStarted = false;
	rxQueueActive = false;
	rxCompletedQueueFiles = 0;
	rxPausedByBackpressure = false;
	monthlyCapReachedOnServer = false;
	myRxPeerId = '';
	highestHashedSenderChunk = -1;
	stopMobileKeepAlive();
	roomStore.keepAliveEnabled = false;
	await releaseWakeLock();
}

export async function resetAllState(): Promise<void> {
	await stopRelaySession();
	roomStore.reset();
	transferStore.reset();
}

export async function startSenderSession(
	fileOrPayload: File | SenderPayload,
	options: {
		burnAfterRead: boolean;
		stealthMode: boolean;
		swarmMode?: boolean;
		pqDoubleLock?: boolean;
		password?: string;
		ttlSecs?: number;
		maxDownloads?: number | null;
	}
): Promise<void> {
	const preserveKeepAlive = isMobileKeepAliveActive() || roomStore.keepAliveEnabled;
	await stopRelaySession(true);
	roomStore.reset();
	transferStore.reset();

	if (preserveKeepAlive) {
		const resumedKeepAlive = await startMobileKeepAlive(
			fileOrPayload instanceof File ? fileOrPayload.name : undefined
		);
		roomStore.keepAliveEnabled = resumedKeepAlive;
	}

	const payload: SenderPayload =
		fileOrPayload instanceof File ? { kind: 'file', file: fileOrPayload } : fileOrPayload;

	const sessionId = ++activeSessionId;
	activePayload = payload;

	const password = options.password?.trim() ?? '';
	const passwordProtected = password.length > 0;
	const swarmMode = Boolean(options.swarmMode);
	const isFolderZip = payload.kind === 'folder';
	const ttlSecs = options.ttlSecs ?? roomStore.ttlSecs;
	const maxDownloads =
		options.maxDownloads !== undefined ? options.maxDownloads : roomStore.maxDownloads;

	let fileName = '';
	let fileSize = 0;
	let mimeType = 'application/octet-stream';

	if (payload.kind === 'file') {
		fileName = payload.file.name;
		fileSize = payload.file.size;
		mimeType = payload.file.type || 'application/octet-stream';
	} else if (payload.kind === 'folder') {
		fileName = `${payload.archiveName}.zip`;
		fileSize = payload.rawTotalBytes;
		mimeType = 'application/zip';
	} else {
		fileName = `${payload.files.length} FILES QUEUE`;
		fileSize = payload.totalBytes;
		mimeType = 'application/x-shareengine-queue';
		senderQueueManifest = payload.files.map((item) => ({
			id: item.id,
			name: item.name,
			path: item.path,
			size: item.file.size,
			mimeType: item.file.type || 'application/octet-stream',
			totalChunks: item.file.size === 0 ? 0 : Math.ceil(item.file.size / INITIAL_CHUNK_SIZE),
			status: 'pending'
		}));
		roomStore.queueFiles = senderQueueManifest;
		roomStore.selectedFileIds = senderQueueManifest.map((q) => q.id);
		transferStore.queueTotal = senderQueueManifest.length;
		transferStore.queueTotalBytes = fileSize;
	}

	roomStore.role = 'sender';
	roomStore.roomType = 'file';
	roomStore.stealthMode = options.stealthMode;
	roomStore.swarmMode = swarmMode;
	roomStore.pqDoubleLock = Boolean(options.pqDoubleLock);
	roomStore.dtlsNativeActive = false;
	roomStore.sabActive = getLocalDeviceCapabilities().sab;
	roomStore.passwordProtected = passwordProtected;
	roomStore.isFolderZip = isFolderZip;
	roomStore.ttlSecs = ttlSecs;
	roomStore.maxDownloads = maxDownloads;
	roomStore.activeRoute = options.stealthMode ? 'STEALTH RELAY' : 'P2P DIRECT';
	roomStore.burnAfterRead = options.burnAfterRead;
	roomStore.status = 'creating';

	transferStore.fileName = fileName;
	transferStore.fileSize = fileSize;
	transferStore.mimeType = mimeType;
	transferStore.totalChunks = fileSize === 0 ? 0 : Math.ceil(fileSize / INITIAL_CHUNK_SIZE);

	const { httpBase } = getBackendUrls();
	void fetchIceServers();

	try {
		const { rawKey: urlRawKey, hashKey } = await generateKey();
		if (sessionId !== activeSessionId) return;

		let masterRawKey = urlRawKey;
		let passwordSalt: string | undefined;
		let wrappedKey: string | undefined;

		if (passwordProtected) {
			const randomMaster = crypto.getRandomValues(new Uint8Array(32)).buffer;
			masterRawKey = randomMaster;
			const wrapped = await wrapMasterKeyWithPassword(masterRawKey, hashKey, password);
			passwordSalt = wrapped.passwordSalt;
			wrappedKey = wrapped.wrappedKey;
		}

		classicalSessionKeyRaw = masterRawKey;
		// In Swarm mode, pre-mix extra random entropy into the room key so ML-KEM-768 wrapping works uniformly for all peers
		if (swarmMode) {
			const swarmEntropy = crypto.getRandomValues(new Uint8Array(32));
			activeTransferKeyRaw = await derivePqHybridSessionKey(masterRawKey, swarmEntropy, 'swarm-v2');
			roomStore.pqProtected = true;
		} else {
			activeTransferKeyRaw = masterRawKey;
		}

		const cryptoPool = new CryptoWorkerPool();
		await cryptoPool.initFromRawKey(activeTransferKeyRaw, { fileName, mimeType });
		await cryptoPool.initHash();
		if (sessionId !== activeSessionId) {
			cryptoPool.terminate();
			return;
		}
		activeCryptoPool = cryptoPool;

		const res = await fetch(`${httpBase}/api/room`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				burn_after_read: options.burnAfterRead,
				swarm_mode: swarmMode,
				room_type: 'file',
				password_protected: passwordProtected,
				ttl_secs: ttlSecs,
				max_downloads: maxDownloads
			})
		});

		const body = (await res.json().catch(() => ({}))) as {
			pin?: string;
			monthly_cap_reached?: boolean;
			error?: string;
		};
		if (!res.ok || !body.pin) {
			throw new Error(mapServerError(body.error));
		}

		activeSignalingKey = await deriveSignalingKey(urlRawKey, body.pin);
		if (sessionId !== activeSessionId) return;

		monthlyCapReachedOnServer = Boolean(body.monthly_cap_reached);
		if (options.stealthMode && monthlyCapReachedOnServer) {
			throw new Error(mapServerError('MONTHLY_CAP_REACHED'));
		}

		senderMetadataEnvelope = {
			type: 'metadata',
			file_name: fileName,
			file_size: fileSize,
			mime_type: mimeType,
			total_chunks: transferStore.totalChunks,
			burn_after_read: options.burnAfterRead,
			swarm_mode: swarmMode,
			room_type: 'file',
			password_protected: passwordProtected,
			password_salt: passwordSalt,
			wrapped_key: wrappedKey,
			is_folder_zip: isFolderZip,
			caps: getLocalDeviceCapabilities(),
			dtls_double_lock: roomStore.pqDoubleLock
		};

		roomStore.pin = body.pin;
		roomStore.hashKey = hashKey;
		roomStore.shareUrl = `${window.location.origin}/${body.pin}#${hashKey}`;

		bindVisibilityRecovery();
		openSenderSocket(sessionId, body.pin, payload, false);
	} catch (err) {
		if (sessionId !== activeSessionId) return;
		roomStore.status = 'error';
		roomStore.errorMessage = err instanceof Error ? err.message : 'Failed to initialize room.';
	}
}

export async function startTextSyncSession(
	plainText: string,
	options: {
		burnAfterRead: boolean;
		password?: string;
		ttlSecs?: number;
	}
): Promise<void> {
	await stopRelaySession();
	roomStore.reset();
	transferStore.reset();

	const sessionId = ++activeSessionId;
	const trimmed = plainText;
	if (!trimmed.trim()) {
		roomStore.status = 'error';
		roomStore.errorMessage = 'Enter text or code to encrypt before creating a room.';
		return;
	}
	const plainByteSize = new TextEncoder().encode(trimmed).byteLength;
	if (plainByteSize > 1024 * 1024) {
		roomStore.status = 'error';
		roomStore.errorMessage = mapServerError('PAYLOAD_TOO_LARGE');
		return;
	}

	const password = options.password?.trim() ?? '';
	const passwordProtected = password.length > 0;
	const ttlSecs = options.ttlSecs ?? roomStore.ttlSecs;

	roomStore.role = 'sender';
	roomStore.roomType = 'text';
	roomStore.stealthMode = true;
	roomStore.activeRoute = 'STEALTH RELAY';
	roomStore.passwordProtected = passwordProtected;
	roomStore.burnAfterRead = options.burnAfterRead;
	roomStore.ttlSecs = ttlSecs;
	roomStore.status = 'creating';

	const { httpBase } = getBackendUrls();

	try {
		const { rawKey: urlRawKey, hashKey } = await generateKey();
		let masterRawKey = urlRawKey;
		let passwordSalt: string | undefined;
		let wrappedKey: string | undefined;

		if (passwordProtected) {
			masterRawKey = crypto.getRandomValues(new Uint8Array(32)).buffer;
			const wrapped = await wrapMasterKeyWithPassword(masterRawKey, hashKey, password);
			passwordSalt = wrapped.passwordSalt;
			wrappedKey = wrapped.wrappedKey;
		}

		activeTextKeyRaw = masterRawKey;
		const encryptedText = await encryptTextPayload(masterRawKey, trimmed);
		if (sessionId !== activeSessionId) return;

		const res = await fetch(`${httpBase}/api/room`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				burn_after_read: options.burnAfterRead,
				swarm_mode: false,
				room_type: 'text',
				password_protected: passwordProtected,
				ttl_secs: ttlSecs
			})
		});

		const body = (await res.json().catch(() => ({}))) as { pin?: string; error?: string };
		if (!res.ok || !body.pin) {
			throw new Error(mapServerError(body.error));
		}

		roomStore.pin = body.pin;
		roomStore.hashKey = hashKey;
		roomStore.shareUrl = `${window.location.origin}/${body.pin}#${hashKey}`;
		roomStore.decryptedText = trimmed;
		roomStore.encryptedText = encryptedText;
		roomStore.textLastUpdatedAt = Date.now();

		const wire = new RelayWireSocket(`${body.pin}?role=sender`);
		activeWire = wire;

		wire.onopen = () => {
			if (activeWire !== wire || sessionId !== activeSessionId) return;
			roomStore.activeRoute = wire.getActiveRoute();
			roomStore.status = 'waiting';
			wire.sendJson({
				type: 'metadata',
				file_name: 'encrypted-note.txt',
				file_size: plainByteSize,
				mime_type: 'text/plain',
				total_chunks: 1,
				burn_after_read: options.burnAfterRead,
				swarm_mode: false,
				room_type: 'text',
				password_protected: passwordProtected,
				password_salt: passwordSalt,
				wrapped_key: wrappedKey,
				encrypted_text: encryptedText
			});
		};

		wire.ontext = async (raw) => {
			if (activeWire !== wire || sessionId !== activeSessionId) return;
			try {
				const msg = JSON.parse(raw) as ControlEnvelope;
				if (msg.type === 'peer_joined') {
					roomStore.peerConnected = true;
					roomStore.status = 'connected';
				} else if (msg.type === 'text_sync_update' && typeof msg.encrypted_text === 'string' && activeTextKeyRaw) {
					roomStore.encryptedText = msg.encrypted_text;
					roomStore.decryptedText = await decryptTextPayload(activeTextKeyRaw, msg.encrypted_text);
					roomStore.textLastUpdatedAt = msg.updated_at ?? Date.now();
				} else if (msg.type === 'text_room_clear') {
					roomStore.decryptedText = '';
					roomStore.encryptedText = '';
					if (msg.burn) {
						roomStore.status = 'done';
						wire.close(1000, 'burned');
					}
				} else if (msg.type === 'room_destroyed') {
					roomStore.status = msg.reason === 'BURN_AFTER_READ' ? 'done' : 'error';
					roomStore.errorMessage =
						msg.reason === 'BURN_AFTER_READ' ? null : mapServerError(undefined, msg.reason);
					wire.close(1000, 'room destroyed');
				} else if (msg.type === 'transfer_complete' && roomStore.burnAfterRead) {
					roomStore.status = 'done';
					wire.close(1000, 'text synced');
				} else if (msg.type === 'transfer_cancelled') {
					roomStore.cancelledBy = msg.by === 'sender' ? 'sender' : 'receiver';
					roomStore.status = 'error';
					roomStore.errorMessage =
						roomStore.cancelledBy === 'sender'
							? 'Sender cancelled the transfer.'
							: 'Receiver cancelled the transfer.';
					wire.close(1000, 'peer cancelled');
				} else if (msg.type === 'error') {
					roomStore.errorMessage = msg.message || mapServerError(msg.code || msg.error);
				}
			} catch {
				// Ignore malformed packet
			}
		};

		wire.onerror = () => {
			if (activeWire !== wire || sessionId !== activeSessionId) return;
			if (roomStore.status !== 'done') {
				roomStore.status = 'error';
				roomStore.errorMessage = 'Could not connect to relay for Text Sync.';
			}
		};
	} catch (err) {
		if (sessionId !== activeSessionId) return;
		roomStore.status = 'error';
		roomStore.errorMessage = err instanceof Error ? err.message : 'Text encryption failed.';
	}
}

function openSenderSocket(
	sessionId: number,
	pin: string,
	payload: SenderPayload,
	isReconnect: boolean,
	reconnectAttempt = 0
): void {
	if (sessionId !== activeSessionId) return;

	let currentAttempt = reconnectAttempt;
	const wire = new RelayWireSocket(`${pin}?role=sender${isReconnect ? '&reconnect=true' : ''}`);
	activeWire = wire;

	const speed = new SpeedTracker();
	let isStreaming = false;
	let streamRunId = 0;
	let senderTransferStarted = isReconnect || transferStore.chunksTransferred > 0;
	let senderEofSent = false;
	let activeQueueSelectedIds: string[] = [];
	const swarmConnectedPeers = new Set<string>();
	const completedPeerIds = new Set<string>();
	let lastFlowPaceSeq = 0;

	const applyIncomingFlowPace = (msg: ControlEnvelope) => {
		const seq = typeof msg.seq === 'number' ? msg.seq : 0;
		if (seq > 0 && seq <= lastFlowPaceSeq) return;
		if (seq > 0) lastFlowPaceSeq = seq;
		transferController.setRemoteFlowControl({
			paused: Boolean(msg.paused),
			maxMbps: typeof msg.maxMbps === 'number' && msg.maxMbps > 0 ? msg.maxMbps : null
		});
	};

	const sendSignal = (msg: Record<string, unknown>) => {
		if (wire.isOpen()) {
			wire.sendJson(msg);
		}
	};

	const sealAndSendSenderRtcSignal = (msg: Record<string, unknown>) => {
		const msgType = String(msg.type || '');
		const sigKey = activeSignalingKey;
		if (
			sigKey &&
			remoteCaps.proto >= 3 &&
			!roomStore.swarmMode &&
			(msgType === 'webrtc_offer' || msgType === 'webrtc_answer' || msgType === 'ice_candidate')
		) {
			const pcIdx = Number(msg.pcIndex ?? 0);
			const seq = ++outRtcSigSeq;
			const aad = `${msgType}|sender|${pcIdx}|${seq}`;
			rtcSigSendChain = rtcSigSendChain
				.then(async () => {
					if (sessionId !== activeSessionId || !wire.isOpen()) return;
					if (msgType === 'ice_candidate') {
						const candEnc = await sealSignalingPayload(sigKey, aad, {
							candidate: msg.candidate
						});
						sendSignal({
							type: 'ice_candidate',
							pcIndex: pcIdx,
							seq,
							cand_enc: candEnc
						});
					} else {
						const sdpEnc = await sealSignalingPayload(sigKey, aad, { sdp: msg.sdp });
						sendSignal({
							type: msgType,
							pcIndex: pcIdx,
							seq,
							sdp: 'e2ee-v3',
							sdp_enc: sdpEnc
						});
					}
				})
				.catch(() => {});
			return;
		}
		sendSignal(msg);
	};

	triggerVisibilityReconnect = () => {
		if (sessionId !== activeSessionId || wire.isOpen()) return;
		clearReconnectTimer();
		openSenderSocket(sessionId, pin, payload, true, 0);
	};

	const maybeFinalizeSwarmSender = async () => {
		if (!roomStore.swarmMode || !senderEofSent || completedPeerIds.size === 0) {
			return;
		}
		const allCompleted = Array.from(swarmConnectedPeers).every((id) =>
			completedPeerIds.has(id)
		);
		if (!allCompleted) return;

		historyStore.recordReceipt({
			role: 'sent',
			itemName: transferStore.fileName,
			itemCount: payload.kind === 'queue' ? activeQueueSelectedIds.length || payload.files.length : 1,
			totalBytes: transferStore.fileSize,
			blake3Hash: roomStore.blake3Digest,
			route: roomStore.activeRoute,
			pqProtected: roomStore.pqProtected
		});
		transferStore.bytesTransferred = transferStore.fileSize;
		transferStore.speedMBps = 0;
		transferStore.etaSeconds = 0;
		roomStore.status = 'done';
		stopMobileKeepAlive();
		await releaseWakeLock();
		wire.close(1000, 'transfer complete');
	};

	const handlePeerCancelledOnSender = async () => {
		if (roomStore.status === 'done' || roomStore.status === 'error') return;
		clearHeartbeatTimer();
		clearReconnectTimer();
		streamRunId++;
		isStreaming = false;
		if (activeAbort) {
			activeAbort.abort();
			activeAbort = null;
		}
		if (activeRtc) {
			activeRtc.close();
			activeRtc = null;
		}
		transferStore.speedMBps = 0;
		transferStore.etaSeconds = null;
		roomStore.peerConnected = false;
		roomStore.cancelledBy = 'receiver';
		roomStore.status = 'error';
		roomStore.errorMessage = 'Receiver cancelled the transfer.';
		stopMobileKeepAlive();
		await releaseWakeLock();
		if (activeWire === wire && wire.isOpen()) {
			wire.close(1000, 'peer cancelled');
		}
	};

	if (roomStore.swarmMode && !activeSwarm) {
		activeSwarm = new SwarmManager({
			myPeerId: 'sender',
			sendSignal,
			onRouteUpdate: (route) => {
				if (sessionId === activeSessionId && !roomStore.stealthMode) {
					roomStore.activeRoute = route;
				}
			},
			onMissingChunkRequested: async (fromPeerId, chunkIndex) => {
				if (!activeCryptoPool || payload.kind !== 'file') return;
				const range = senderChunkOffsets.get(chunkIndex);
				if (!range) return;
				try {
					const plain = await payload.file.slice(range.offset, range.offset + range.length).arrayBuffer();
					const encrypted = await activeCryptoPool.encryptChunk(chunkIndex, plain, range.offset);
					activeSwarm?.sendToPeer(fromPeerId, encrypted, wire);
				} catch {
					// Ignore transient backfill failure
				}
			}
		});
	}

	const initWebRtcOfferIfNeeded = async (targetPeerId?: string) => {
		if (roomStore.stealthMode) return;
		const [iceServers] = await Promise.all([
			fetchIceServers(),
			roomStore.swarmMode ? Promise.resolve() : waitForPeerCaps(200)
		]);
		if (sessionId !== activeSessionId || !wire.isOpen()) return;

		if (roomStore.swarmMode && activeSwarm && targetPeerId) {
			activeSwarm.setIdentity('sender', iceServers);
			activeSwarm.addSenderPeer(targetPeerId);
			return;
		}

		if (activeRtc) {
			activeRtc.close();
			activeRtc = null;
		}
		const localCaps = getLocalDeviceCapabilities();
		const maxLanPool = Math.min(localCaps.maxPcs, remoteCaps.maxPcs || localCaps.maxPcs);
		const rtc = new WebRtcTransport(
			'sender',
			{
				sendSignal: sealAndSendSenderRtcSignal,
				onControlText: (rawText) => {
					if (sessionId !== activeSessionId) return;
					try {
						const parsed = JSON.parse(rawText) as ControlEnvelope;
						if (parsed.type === 'flow_pace') {
							applyIncomingFlowPace(parsed);
						} else if (parsed.type === 'transfer_cancelled' && !roomStore.swarmMode) {
							void handlePeerCancelledOnSender();
						}
					} catch {
						// Ignore malformed P2P control text
					}
				},
				onRouteDetected: (route) => {
					if (sessionId !== activeSessionId || roomStore.stealthMode) return;
					roomStore.activeRoute = route;
					activeCryptoPool?.setActiveRoute(route);
					sendSignal({ type: 'route_selected', route });
				},
				onStatsTelemetry: (stats) => {
					if (sessionId !== activeSessionId) return;
					applyStatsTelemetry(stats);
				},
				onDisconnect: () => {
					if (sessionId !== activeSessionId || roomStore.swarmMode || roomStore.stealthMode) {
						return;
					}
					if (activeRtc === rtc) {
						activeRtc.close();
						activeRtc = null;
					}
					if (roomStore.status === 'done' || roomStore.status === 'error') {
						return;
					}
					roomStore.stealthMode = true;
					roomStore.dtlsNativeActive = false;
					roomStore.activeRoute = wire.getActiveRoute();
					if (isStreaming && activeAbort) {
						activeAbort.abort();
						streamRunId++;
						isStreaming = false;
					}
					if (wire.isOpen()) {
						roomStore.status = 'transferring';
						sendSignal({ type: 'route_selected', route: roomStore.activeRoute });
					} else {
						roomStore.status = 'reconnecting';
						roomStore.resumeFromChunk = transferStore.chunksTransferred;
					}
				}
			},
			iceServers,
			Math.min(getRecommendedWebRtcPoolSize(), maxLanPool),
			maxLanPool
		);
		if (activeDtlsAuthKey) {
			rtc.setDtlsBindAuthKey(activeDtlsAuthKey);
		}
		activeRtc = rtc;
		void rtc.startOffer();
	};

	const prepareSenderTransport = async (
		abortController: AbortController,
		myRunId: number
	): Promise<ChunkTransport | null> => {
		if (roomStore.stealthMode) {
			if (monthlyCapReachedOnServer) {
				if (myRunId === streamRunId) isStreaming = false;
				roomStore.status = 'error';
				roomStore.errorMessage = mapServerError('MONTHLY_CAP_REACHED');
				return null;
			}
			const relayRoute = wire.getActiveRoute();
			roomStore.dtlsNativeActive = false;
			roomStore.activeRoute = relayRoute;
			activeCryptoPool?.setActiveRoute(relayRoute);
			sendSignal({ type: 'route_selected', route: relayRoute });
			return wire;
		}

		if (roomStore.swarmMode && activeSwarm) {
			await activeSwarm.waitForAnyOpen(5000);
			if (abortController.signal.aborted || sessionId !== activeSessionId || myRunId !== streamRunId) {
				if (myRunId === streamRunId) isStreaming = false;
				return null;
			}
			const transport = activeSwarm.createFanoutTransport(wire);
			roomStore.dtlsNativeActive = false;
			roomStore.activeRoute = transport.getActiveRoute();
			activeCryptoPool?.setActiveRoute(roomStore.activeRoute);
			return transport;
		}

		if (!activeRtc) {
			await initWebRtcOfferIfNeeded();
		}
		const rtcOpen = activeRtc ? await activeRtc.waitUntilOpen(5000) : false;
		if (abortController.signal.aborted || sessionId !== activeSessionId || myRunId !== streamRunId) {
			if (myRunId === streamRunId) isStreaming = false;
			return null;
		}
		if (rtcOpen && activeRtc) {
			const detectedRoute = activeRtc.getActiveRoute();
			roomStore.activeRoute = detectedRoute;
			activeCryptoPool?.setActiveRoute(detectedRoute);
			sendSignal({ type: 'route_selected', route: detectedRoute });

			const canTryDtlsNative =
				detectedRoute === 'LOCAL LAN' &&
				!roomStore.swarmMode &&
				roomStore.pqProtected &&
				remoteCaps.dtlsNative &&
				!roomStore.pqDoubleLock &&
				!remotePqDoubleLock;
			if (canTryDtlsNative) {
				const bound = await activeRtc.waitForDtlsBinding(1200);
				if (bound) {
					activeRtc.setRequireDtlsBound(true);
					roomStore.dtlsNativeActive = true;
					const armedMsg = JSON.stringify({ type: 'dtls_native_armed', active: true });
					activeRtc.sendControlText(armedMsg);
					sendSignal({ type: 'dtls_native_armed', active: true });
				} else {
					activeRtc.setRequireDtlsBound(false);
					roomStore.dtlsNativeActive = false;
				}
			} else {
				activeRtc.setRequireDtlsBound(false);
				roomStore.dtlsNativeActive = false;
			}
			transferStore.telemetry.activeMode = roomStore.dtlsNativeActive
				? 'DTLS-NATIVE E2EE'
				: roomStore.pqDoubleLock && detectedRoute === 'LOCAL LAN'
					? 'PQ DOUBLE-LOCK'
					: 'AES-GCM 256';
			transferStore.telemetry.allocMode = roomStore.sabActive ? 'SAB RING' : 'POOL ZERO-GC';
			return activeRtc;
		}

		if (activeRtc) {
			activeRtc.close();
			activeRtc = null;
		}
		if (monthlyCapReachedOnServer) {
			if (myRunId === streamRunId) isStreaming = false;
			roomStore.status = 'error';
			roomStore.errorMessage = mapServerError('MONTHLY_CAP_REACHED');
			return null;
		}
		roomStore.stealthMode = true;
		const relayRoute = wire.getActiveRoute();
		roomStore.activeRoute = relayRoute;
		activeCryptoPool?.setActiveRoute(relayRoute);
		sendSignal({ type: 'route_selected', route: relayRoute });
		return wire;
	};

	const backfillLateSwarmPeer = async (targetPeerId: string) => {
		if (payload.kind !== 'file' || !activeCryptoPool || !activeSwarm) return;
		const maxIdx = highestHashedSenderChunk;
		for (let i = 0; i <= maxIdx; i++) {
			if (sessionId !== activeSessionId || !wire.isOpen()) return;
			const range = senderChunkOffsets.get(i);
			if (!range) continue;
			const plain = await payload.file.slice(range.offset, range.offset + range.length).arrayBuffer();
			const encrypted = await activeCryptoPool.encryptChunk(i, plain, range.offset);
			activeSwarm.sendToPeer(targetPeerId, encrypted, wire);
			if (i % 12 === 0) await new Promise((r) => setTimeout(r, 4));
		}
		if (senderEofSent && roomStore.blake3Digest) {
			sendSignal({
				type: 'eof',
				target_peer_id: targetPeerId,
				total_chunks: maxIdx + 1,
				final_file_size: transferStore.fileSize,
				blake3: roomStore.blake3Digest
			});
		}
	};

	const runEncryptedStream = async (
		startChunkIndex: number,
		startOffset: number,
		selectedQueueIds?: string[],
		startQueueIdx = 0
	) => {
		if (isStreaming || !activeCryptoPool || !activePayload) return;
		const myRunId = ++streamRunId;
		isStreaming = true;
		senderTransferStarted = true;
		lastFlowPaceSeq = 0;
		transferController.setRemoteFlowControl({ paused: false, maxMbps: null });

		if (activeAbort) activeAbort.abort();
		const abortController = new AbortController();
		activeAbort = abortController;

		roomStore.status = 'transferring';
		await acquireWakeLock();
		if (roomStore.keepAliveEnabled) {
			updateMediaSessionLabel(transferStore.fileName);
		}
		speed.start(startOffset);

		let lastWatchdogBytes =
			payload.kind === 'queue' ? transferStore.queueBytesCompleted : transferStore.bytesTransferred;
		let lastWatchdogAdvanceAt = performance.now();
		const senderWatchdogTimer = setInterval(() => {
			if (abortController.signal.aborted || sessionId !== activeSessionId || myRunId !== streamRunId) {
				return;
			}
			const curBytes =
				payload.kind === 'queue' ? transferStore.queueBytesCompleted : transferStore.bytesTransferred;
			const targetTotal =
				payload.kind === 'queue' ? transferStore.queueTotalBytes : transferStore.fileSize;
			speed.tickIdle(curBytes, targetTotal);

			if (
				curBytes !== lastWatchdogBytes ||
				transferController.paused ||
				transferController.remotePaused ||
				roomStore.status !== 'transferring'
			) {
				lastWatchdogBytes = curBytes;
				lastWatchdogAdvanceAt = performance.now();
				return;
			}

			// Recover automatically if WebRTC SCTP stays silently wedged for 15s without ICE disconnect
			if (
				!roomStore.stealthMode &&
				!roomStore.swarmMode &&
				activeRtc &&
				wire.isOpen() &&
				performance.now() - lastWatchdogAdvanceAt >= 15_000
			) {
				lastWatchdogAdvanceAt = performance.now();
				activeRtc.close();
				activeRtc = null;
				roomStore.stealthMode = true;
				roomStore.dtlsNativeActive = false;
				roomStore.activeRoute = wire.getActiveRoute();
				streamRunId++;
				isStreaming = false;
				abortController.abort();
				sendSignal({ type: 'route_selected', route: roomStore.activeRoute });
			}
		}, 1000);

		try {
			const transport = await prepareSenderTransport(abortController, myRunId);
			if (!transport) return;

			await withTransferWebLock(async () => {
				if (activePayload!.kind === 'queue') {
					const chosenIds =
						selectedQueueIds && selectedQueueIds.length > 0
							? selectedQueueIds
							: activeQueueFiles.length > 0
								? activeQueueFiles.map((f) => f.id)
								: activePayload!.files.map((f) => f.id);
					activeQueueSelectedIds = chosenIds;
					const chosenFiles = activePayload!.files.filter((f) => chosenIds.includes(f.id));
					activeQueueFiles = chosenFiles;
					const totalQueueBytes = chosenFiles.reduce((s, f) => s + f.file.size, 0);
					transferStore.queueTotal = chosenFiles.length;
					transferStore.queueTotalBytes = totalQueueBytes;
					let completedQueueBytes = chosenFiles
						.slice(0, startQueueIdx)
						.reduce((s, f) => s + f.file.size, 0);

					let notifiedQueueStreaming = startQueueIdx > 0;
					for (let i = startQueueIdx; i < chosenFiles.length; i++) {
						const entry = chosenFiles[i];
						activeQueueFileIndex = i;
						const fileStartChunk = i === startQueueIdx ? startChunkIndex : 0;
						const fileStartOffset = i === startQueueIdx ? startOffset : 0;

						roomStore.activeFileId = entry.id;
						transferStore.queueIndex = i + 1;
						transferStore.fileName = entry.name;
						transferStore.fileSize = entry.file.size;
						transferStore.mimeType = entry.file.type || 'application/octet-stream';
						transferStore.chunksTransferred = fileStartChunk;
						transferStore.bytesTransferred = fileStartOffset;
						roomStore.queueFiles = roomStore.queueFiles.map((q) =>
							q.id === entry.id ? { ...q, status: 'transferring' } : q
						);

						const fileChunks =
							entry.file.size === 0 ? 0 : Math.ceil(entry.file.size / INITIAL_CHUNK_SIZE);

						const readyPromise = waitForFileReadyAck(entry.id, 15_000);
						sendSignal({
							type: 'file_start',
							file_id: entry.id,
							file_name: entry.name,
							file_size: entry.file.size,
							mime_type: transferStore.mimeType,
							total_chunks: fileChunks,
							queue_index: i + 1,
							queue_total: chosenFiles.length
						});

						await readyPromise;
						if (abortController.signal.aborted || sessionId !== activeSessionId) {
							return;
						}

						let pendingQueueChunks = 0;
						let latestQueueBytes = fileStartOffset;
						let latestQueueChunkSize = INITIAL_CHUNK_SIZE;
						let lastQueueUiAt = 0;
						const flushQueueUi = (force: boolean) => {
							const now = performance.now();
							if (!force && now - lastQueueUiAt < 60) return;
							lastQueueUiAt = now;
							if (pendingQueueChunks > 0) {
								transferStore.chunksTransferred += pendingQueueChunks;
								pendingQueueChunks = 0;
							}
							transferStore.bytesTransferred = latestQueueBytes;
							transferStore.queueBytesCompleted = completedQueueBytes + latestQueueBytes;
							transferStore.currentChunkSize = latestQueueChunkSize;
							if (transport !== activeRtc) {
								transferStore.telemetry.chunkBytes = latestQueueChunkSize;
							}
							speed.update(
								completedQueueBytes + latestQueueBytes,
								Math.max(totalQueueBytes, 1)
							);
						};

						const senderRelayConfig =
							!roomStore.swarmMode && transport === wire
								? {
										pin,
										wsBase: getBackendUrls().wsBase,
										wtBase: getWtBaseUrl(),
										preferWebTransport: supportsWebTransport() && wire.isWebTransport
									}
								: null;

						const res = await streamFileEncryptedViaWorker({
							file: entry.file,
							cryptoPool: activeCryptoPool!,
							rawKeyBytes: activeTransferKeyRaw ?? undefined,
							transport,
							controller: transferController,
							startChunkIndex: fileStartChunk,
							startOffset: fileStartOffset,
							highestHashedChunk: fileStartChunk - 1,
							dtlsNative: roomStore.dtlsNativeActive,
							relayConfig: senderRelayConfig,
							signal: abortController.signal,
							onWorkerTelemetry: (tel) => {
								transferStore.telemetry.diskReadMs = tel.diskReadMs;
								transferStore.telemetry.cryptoMs = tel.cryptoMs;
								transferStore.telemetry.backpressureStallMs = tel.backpressureStallMs;
								transferStore.telemetry.allocMode = tel.allocMode;
							},
							onStatsProgress: ({ chunksDelta, totalPlainBytesSent, chunkSize }) => {
								if (!notifiedQueueStreaming) {
									notifiedQueueStreaming = true;
									sendSignal({ type: 'streaming_started' });
								}
								pendingQueueChunks += chunksDelta;
								latestQueueBytes = totalPlainBytesSent;
								latestQueueChunkSize = chunkSize;
								flushQueueUi(false);
							},
							onChunkSent: ({ totalPlainBytesSent, chunkSize }) => {
								if (!notifiedQueueStreaming) {
									notifiedQueueStreaming = true;
									sendSignal({ type: 'streaming_started' });
								}
								pendingQueueChunks++;
								latestQueueBytes = totalPlainBytesSent;
								latestQueueChunkSize = chunkSize;
								flushQueueUi(false);
							}
						});
						flushQueueUi(true);

						let blake3 = res.blake3Hash ?? '';
						if (!blake3) {
							blake3 = await activeCryptoPool!.digestHash();
						}
						completedQueueBytes += entry.file.size;
						transferStore.queueBytesCompleted = completedQueueBytes;
						roomStore.blake3Digest = blake3;
						roomStore.queueFiles = roomStore.queueFiles.map((q) =>
							q.id === entry.id ? { ...q, status: 'done' } : q
						);

						sendSignal({
							type: 'eof',
							file_id: entry.id,
							total_chunks: res.totalChunks,
							final_file_size: entry.file.size,
							blake3
						});
					}

					roomStore.integrityStatus = 'verified';
					senderEofSent = true;
					return;
				}

				let sentTotalChunks = 0;
				let finalFileSize = transferStore.fileSize;
				let computedBlake3: string | null = null;

				if (activePayload!.kind === 'file') {
					const targetFile = activePayload!.file;
					let notifiedStreaming = startChunkIndex > 0;
					if (startChunkIndex === 0) {
						await activeCryptoPool!.initHash();
						highestHashedSenderChunk = -1;
						senderChunkOffsets.clear();
					}

					let pendingSenderChunks = 0;
					let latestSenderBytes = startOffset;
					let latestSenderChunkSize = INITIAL_CHUNK_SIZE;
					let lastSenderUiAt = 0;
					const flushSenderUi = (force: boolean) => {
						const now = performance.now();
						if (!force && now - lastSenderUiAt < 60) return;
						lastSenderUiAt = now;
						if (pendingSenderChunks > 0) {
							transferStore.chunksTransferred += pendingSenderChunks;
							pendingSenderChunks = 0;
						}
						transferStore.bytesTransferred = latestSenderBytes;
						transferStore.currentChunkSize = latestSenderChunkSize;
						if (transport !== activeRtc) {
							transferStore.telemetry.chunkBytes = latestSenderChunkSize;
						}
						speed.update(latestSenderBytes, targetFile.size);
					};

					const senderRelayConfig =
						!roomStore.swarmMode && transport === wire
							? {
									pin,
									wsBase: getBackendUrls().wsBase,
									wtBase: getWtBaseUrl(),
									preferWebTransport: supportsWebTransport() && wire.isWebTransport
								}
							: null;

					const workerRes = await streamFileEncryptedViaWorker({
						file: targetFile,
						cryptoPool: activeCryptoPool!,
						rawKeyBytes: activeTransferKeyRaw ?? undefined,
						transport,
						controller: transferController,
						startChunkIndex,
						startOffset,
						highestHashedChunk: highestHashedSenderChunk,
						dtlsNative: roomStore.dtlsNativeActive,
						relayConfig: senderRelayConfig,
						signal: abortController.signal,
						onWorkerTelemetry: (tel) => {
							transferStore.telemetry.diskReadMs = tel.diskReadMs;
							transferStore.telemetry.cryptoMs = tel.cryptoMs;
							transferStore.telemetry.backpressureStallMs = tel.backpressureStallMs;
							transferStore.telemetry.allocMode = tel.allocMode;
						},
						onStatsProgress: ({ chunksDelta, totalPlainBytesSent, chunkSize }) => {
							if (!notifiedStreaming) {
								notifiedStreaming = true;
								sendSignal({ type: 'streaming_started' });
							}
							pendingSenderChunks += chunksDelta;
							latestSenderBytes = totalPlainBytesSent;
							latestSenderChunkSize = chunkSize;
							flushSenderUi(false);
						},
						onChunkSent: ({
							chunkIndex,
							plainBytesInChunk,
							totalPlainBytesSent,
							chunkSize,
							hashedNewChunk
						}) => {
							if (!notifiedStreaming && chunkIndex >= 0) {
								notifiedStreaming = true;
								sendSignal({ type: 'streaming_started' });
							}
							if (roomStore.swarmMode) {
								senderChunkOffsets.set(chunkIndex, {
									offset: totalPlainBytesSent - plainBytesInChunk,
									length: plainBytesInChunk
								});
							}
							if (hashedNewChunk && chunkIndex > highestHashedSenderChunk) {
								highestHashedSenderChunk = chunkIndex;
							}
							pendingSenderChunks++;
							latestSenderBytes = totalPlainBytesSent;
							latestSenderChunkSize = chunkSize;
							flushSenderUi(false);
						}
					});
					flushSenderUi(true);

					sentTotalChunks = workerRes.totalChunks;
					computedBlake3 = workerRes.blake3Hash;
				} else {
					let notifiedStreaming = false;
					const zipRes = await streamZipEncrypted({
						entries: activePayload!.entries,
						cryptoPool: activeCryptoPool!,
						transport,
						controller: transferController,
						signal: abortController.signal,
						onChunkSent: ({ chunkIndex, totalZipBytesSent }) => {
							if (!notifiedStreaming && chunkIndex >= 0) {
								notifiedStreaming = true;
								sendSignal({ type: 'streaming_started' });
							}
							highestHashedSenderChunk = chunkIndex;
							transferStore.chunksTransferred++;
							transferStore.bytesTransferred = totalZipBytesSent;
							transferStore.currentChunkSize = 256 * 1024;
							speed.update(
								totalZipBytesSent,
								Math.max(transferStore.fileSize, totalZipBytesSent)
							);
						}
					});
					sentTotalChunks = zipRes.totalChunks;
					finalFileSize = zipRes.totalZipBytes;
					transferStore.fileSize = finalFileSize;
					transferStore.bytesTransferred = finalFileSize;
				}

				const blake3 = computedBlake3 || (await activeCryptoPool!.digestHash());
				roomStore.blake3Digest = blake3;
				roomStore.integrityStatus = 'verified';
				senderEofSent = true;

				if (wire.isOpen()) {
					sendSignal({
						type: 'eof',
						total_chunks: sentTotalChunks,
						final_file_size: finalFileSize,
						blake3
					});
				}
			});
		} catch (err) {
			if (
				(err as Error).name !== 'AbortError' &&
				!abortController.signal.aborted &&
				!roomStore.errorMessage &&
				sessionId === activeSessionId
			) {
				roomStore.status = 'reconnecting';
				roomStore.resumeFromChunk = transferStore.chunksTransferred;
			}
		} finally {
			clearInterval(senderWatchdogTimer);
			if (myRunId === streamRunId) {
				isStreaming = false;
				transferController.setRemoteFlowControl({ paused: false, maxMbps: null });
			}
		}
	};

	wire.onopen = () => {
		if (activeWire !== wire || sessionId !== activeSessionId) return;
		currentAttempt = 0;
		startHeartbeatTimer(() => activeWire);
		if (!isReconnect) {
			roomStore.status = 'waiting';
		}
		if (senderMetadataEnvelope) {
			sendSignal(senderMetadataEnvelope);
		}
		if (senderQueueManifest.length > 0) {
			sendSignal({ type: 'queue_manifest', files: senderQueueManifest });
		}
	};

	wire.ontext = async (raw) => {
		if (activeWire !== wire || sessionId !== activeSessionId) return;
		let msg: ControlEnvelope;
		try {
			msg = JSON.parse(raw) as ControlEnvelope;
		} catch {
			return;
		}

		if (msg.type === 'peer_joined') {
			roomStore.peerConnected = true;
			if (!senderTransferStarted) {
				roomStore.status = 'connected';
			}
			if (senderQueueManifest.length > 0) {
				sendSignal({ type: 'queue_manifest', files: senderQueueManifest });
			}
			if (!roomStore.swarmMode) {
				void initWebRtcOfferIfNeeded();
			}
		} else if (msg.type === 'swarm_peer_joined' && msg.peer_id) {
			if (Array.isArray(msg.existing_peers)) {
				for (const existing of msg.existing_peers) {
					swarmConnectedPeers.add(existing);
				}
			}
			swarmConnectedPeers.add(msg.peer_id);
			roomStore.swarmPeerCount = msg.peer_count ?? swarmConnectedPeers.size;
			if (senderQueueManifest.length > 0) {
				sendSignal({ type: 'queue_manifest', files: senderQueueManifest });
			}
			void initWebRtcOfferIfNeeded(msg.peer_id);
		} else if (msg.type === 'swarm_peer_left' && msg.peer_id) {
			swarmConnectedPeers.delete(msg.peer_id);
			roomStore.swarmPeerCount = msg.peer_count ?? swarmConnectedPeers.size;
			activeSwarm?.removePeer(msg.peer_id);
			await maybeFinalizeSwarmSender();
		} else if (msg.type === 'peer_caps' && msg.caps) {
			remoteCaps = msg.caps;
			if (typeof msg.dtls_double_lock === 'boolean') {
				remotePqDoubleLock = msg.dtls_double_lock;
			}
			peerCapsKnown = true;
			resolvePeerCapsWaiters();
			activeRtc?.setMaxLanPoolSize(
				Math.min(getLocalDeviceCapabilities().maxPcs, remoteCaps.maxPcs || 3)
			);
		} else if (msg.type === 'dtls_double_lock_pref' && typeof msg.dtls_double_lock === 'boolean') {
			remotePqDoubleLock = msg.dtls_double_lock;
		} else if (msg.type === 'pq_public_key' && msg.pq_public_key && classicalSessionKeyRaw) {
			if (msg.caps) {
				remoteCaps = msg.caps;
				peerCapsKnown = true;
				resolvePeerCapsWaiters();
			}
			try {
				const { ciphertextB64, sharedSecret } = await encapsulatePqSecret(msg.pq_public_key);
				if (roomStore.swarmMode && activeTransferKeyRaw) {
					const wrapped = await wrapSessionKeyWithPq(
						activeTransferKeyRaw,
						classicalSessionKeyRaw,
						sharedSecret,
						pin
					);
					roomStore.pqProtected = true;
					sendSignal({
						type: 'pq_ciphertext',
						target_peer_id: msg.from_peer_id,
						pq_ciphertext: ciphertextB64,
						wrapped_session_key: wrapped
					});
				} else {
					const hybridKey = await derivePqHybridSessionKey(
						classicalSessionKeyRaw,
						sharedSecret,
						pin
					);
					pqCandidateKeyRaw = hybridKey;
					activeDtlsAuthKey = await deriveDtlsBindAuthKey(
						classicalSessionKeyRaw,
						sharedSecret,
						pin
					);
					activeRtc?.setDtlsBindAuthKey(activeDtlsAuthKey);
					roomStore.pqProtected = true;
					sendSignal({
						type: 'pq_ciphertext',
						target_peer_id: msg.from_peer_id,
						pq_ciphertext: ciphertextB64
					});
				}
			} catch {
				// Graceful classical fallback if KEM encapsulation fails
			}
		} else if (msg.type === 'webrtc_answer') {
			let answerSdp = msg.sdp;
			const pcIdx = msg.pcIndex ?? msg.pc_index ?? 0;
			if (msg.sdp_enc && activeSignalingKey && !roomStore.swarmMode) {
				const seq = msg.seq ?? 0;
				if (seq <= lastInRtcSigSeq) return;
				try {
					const plain = await unsealSignalingPayload<{ sdp?: string }>(
						activeSignalingKey,
						`webrtc_answer|receiver|${pcIdx}|${seq}`,
						msg.sdp_enc
					);
					lastInRtcSigSeq = seq;
					answerSdp = plain.sdp;
				} catch {
					return;
				}
			}
			if (!answerSdp || answerSdp === 'e2ee-v3') return;
			if (roomStore.swarmMode && activeSwarm && msg.from_peer_id) {
				await activeSwarm.handleAnswerFromPeer(msg.from_peer_id, answerSdp);
			} else if (activeRtc) {
				await activeRtc.handleAnswer(answerSdp, pcIdx);
			}
		} else if (msg.type === 'ice_candidate') {
			let cand = msg.candidate;
			const pcIdx = msg.pcIndex ?? msg.pc_index ?? 0;
			if (msg.cand_enc && activeSignalingKey && !roomStore.swarmMode) {
				const seq = msg.seq ?? 0;
				if (seq <= lastInRtcSigSeq) return;
				try {
					const plain = await unsealSignalingPayload<{ candidate?: RTCIceCandidateInit }>(
						activeSignalingKey,
						`ice_candidate|receiver|${pcIdx}|${seq}`,
						msg.cand_enc
					);
					lastInRtcSigSeq = seq;
					cand = plain.candidate;
				} catch {
					return;
				}
			}
			if (!cand) return;
			if (roomStore.swarmMode && activeSwarm && msg.from_peer_id) {
				await activeSwarm.handleIceFromPeer(msg.from_peer_id, cand);
			} else if (activeRtc) {
				await activeRtc.addIceCandidate(cand, pcIdx);
			}
		} else if (msg.type === 'request_chunk' && typeof msg.chunk_index === 'number' && msg.from_peer_id) {
			activeSwarm?.handleChunkRequest(msg.from_peer_id, msg.chunk_index);
		} else if (msg.type === 'flow_pace') {
			applyIncomingFlowPace(msg);
		} else if (msg.type === 'pause') {
			transferController.pause();
			transferStore.isPaused = true;
		} else if (msg.type === 'resume') {
			transferController.resume();
			transferStore.isPaused = false;
		} else if (msg.type === 'file_ready') {
			if (msg.caps) {
				remoteCaps = msg.caps;
				peerCapsKnown = true;
				resolvePeerCapsWaiters();
			}
			if (!msg.file_id || msg.file_id === waitingFileReadyId) {
				resolveFileReady?.();
			}
		} else if (msg.type === 'queue_select' && Array.isArray(msg.file_ids)) {
			if (msg.caps) {
				remoteCaps = msg.caps;
				peerCapsKnown = true;
				resolvePeerCapsWaiters();
			}
			if (!roomStore.swarmMode && classicalSessionKeyRaw) {
				if (msg.pq_active === true && pqCandidateKeyRaw) {
					activeTransferKeyRaw = pqCandidateKeyRaw;
					await activeCryptoPool?.rekeyFromRawKey(pqCandidateKeyRaw, {
						fileName: transferStore.fileName,
						mimeType: transferStore.mimeType
					});
					roomStore.pqProtected = true;
				} else if (msg.pq_active === false) {
					activeTransferKeyRaw = classicalSessionKeyRaw;
					await activeCryptoPool?.rekeyFromRawKey(classicalSessionKeyRaw, {
						fileName: transferStore.fileName,
						mimeType: transferStore.mimeType
					});
					roomStore.pqProtected = false;
				}
			}
			if (msg.stealth && !roomStore.swarmMode) {
				roomStore.stealthMode = true;
				roomStore.activeRoute = wire.getActiveRoute();
				if (activeRtc) {
					activeRtc.close();
					activeRtc = null;
				}
			}
			if (!isStreaming && !senderEofSent) {
				void runEncryptedStream(0, 0, msg.file_ids, 0);
			}
		} else if (msg.type === 'ready_to_receive') {
			if (msg.caps) {
				remoteCaps = msg.caps;
				peerCapsKnown = true;
				resolvePeerCapsWaiters();
			}
			if (!roomStore.swarmMode && classicalSessionKeyRaw) {
				if (msg.pq_active === true && pqCandidateKeyRaw) {
					activeTransferKeyRaw = pqCandidateKeyRaw;
					await activeCryptoPool?.rekeyFromRawKey(pqCandidateKeyRaw, {
						fileName: transferStore.fileName,
						mimeType: transferStore.mimeType
					});
					roomStore.pqProtected = true;
				} else if (msg.pq_active === false) {
					activeTransferKeyRaw = classicalSessionKeyRaw;
					await activeCryptoPool?.rekeyFromRawKey(classicalSessionKeyRaw, {
						fileName: transferStore.fileName,
						mimeType: transferStore.mimeType
					});
					roomStore.pqProtected = false;
				}
			}
			if (msg.stealth && !roomStore.swarmMode) {
				roomStore.stealthMode = true;
				roomStore.activeRoute = wire.getActiveRoute();
				if (activeRtc) {
					activeRtc.close();
					activeRtc = null;
				}
			}
			if (!isStreaming && transferStore.chunksTransferred === 0 && !senderEofSent) {
				void runEncryptedStream(0, 0);
			} else if (roomStore.swarmMode && msg.from_peer_id && (isStreaming || senderEofSent)) {
				void backfillLateSwarmPeer(msg.from_peer_id);
			}
		} else if (msg.type === 'resume_from') {
			const idx = msg.chunkIndex ?? msg.chunk_index ?? 0;
			const rawOffset = msg.byteOffset ?? msg.byte_offset;
			const hasExplicitOffset =
				typeof rawOffset === 'number' && Number.isFinite(rawOffset) && rawOffset >= 0;
			if (idx > 0 && !hasExplicitOffset) {
				if (activeAbort) activeAbort.abort();
				streamRunId++;
				isStreaming = false;
				roomStore.status = 'error';
				roomStore.errorMessage = 'Adaptive resume failed: receiver did not provide byteOffset.';
				return;
			}
			const offset = hasExplicitOffset ? rawOffset : 0;
			if (!roomStore.swarmMode) {
				roomStore.stealthMode = true;
				roomStore.activeRoute = wire.getActiveRoute();
				if (activeRtc) {
					activeRtc.close();
					activeRtc = null;
				}
			}
			transferStore.chunksTransferred = idx;
			transferStore.bytesTransferred = offset;
			roomStore.resumeFromChunk = idx;
			if (isStreaming) {
				if (activeAbort) activeAbort.abort();
				streamRunId++;
				isStreaming = false;
			}
			if (activePayload?.kind === 'queue') {
				const resumedIdx = msg.file_id
					? Math.max(
							0,
							activeQueueFiles.findIndex((f) => f.id === msg.file_id)
						)
					: activeQueueFileIndex;
				activeQueueFileIndex = resumedIdx;
				void runEncryptedStream(
					idx,
					offset,
					activeQueueFiles.map((f) => f.id),
					resumedIdx
				);
			} else {
				void runEncryptedStream(idx, offset);
			}
		} else if (
			msg.type === 'route_selected' &&
			(msg.route === 'STEALTH RELAY' || msg.route === 'WEBTRANSPORT QUIC') &&
			!roomStore.swarmMode
		) {
			roomStore.stealthMode = true;
			roomStore.activeRoute = msg.route;
			if (activeRtc) {
				activeRtc.close();
				activeRtc = null;
			}
		} else if (msg.type === 'peer_reconnecting') {
			if (activeAbort) activeAbort.abort();
			isStreaming = false;
			if (roomStore.status !== 'done' && roomStore.status !== 'error') {
				roomStore.peerConnected = false;
				roomStore.status = 'reconnecting';
				roomStore.resumeFromChunk = transferStore.chunksTransferred;
			}
		} else if (msg.type === 'transfer_complete') {
			if (!roomStore.swarmMode) {
				historyStore.recordReceipt({
					role: 'sent',
					itemName:
						payload.kind === 'queue'
							? `${activeQueueSelectedIds.length || payload.files.length} FILES`
							: transferStore.fileName,
					itemCount:
						payload.kind === 'queue' ? activeQueueSelectedIds.length || payload.files.length : 1,
					totalBytes:
						payload.kind === 'queue' ? transferStore.queueTotalBytes : transferStore.fileSize,
					blake3Hash: roomStore.blake3Digest,
					route: roomStore.activeRoute,
					pqProtected: roomStore.pqProtected
				});
				transferStore.bytesTransferred = transferStore.fileSize;
				transferStore.speedMBps = 0;
				transferStore.etaSeconds = 0;
				roomStore.status = 'done';
				stopMobileKeepAlive();
				await releaseWakeLock();
				wire.close(1000, 'transfer complete');
			} else {
				completedPeerIds.add(msg.from_peer_id ?? 'rx-1');
				await maybeFinalizeSwarmSender();
			}
		} else if (msg.type === 'transfer_cancelled') {
			if (roomStore.swarmMode && msg.from_peer_id) {
				swarmConnectedPeers.delete(msg.from_peer_id);
				roomStore.swarmPeerCount = swarmConnectedPeers.size;
				activeSwarm?.removePeer(msg.from_peer_id);
				await maybeFinalizeSwarmSender();
			} else {
				await handlePeerCancelledOnSender();
			}
		} else if (msg.type === 'room_destroyed') {
			if (roomStore.status !== 'done') {
				if (activeAbort) activeAbort.abort();
				roomStore.status = 'error';
				roomStore.errorMessage = mapServerError(undefined, msg.reason);
				stopMobileKeepAlive();
				await releaseWakeLock();
			}
		} else if (msg.type === 'peer_disconnected') {
			if (roomStore.status !== 'done' && roomStore.status !== 'error') {
				if (activeAbort) activeAbort.abort();
				roomStore.peerConnected = false;
				roomStore.status = 'error';
				roomStore.errorMessage = 'Peer connection timed out after 30s grace window.';
				stopMobileKeepAlive();
				await releaseWakeLock();
			}
		} else if (msg.type === 'error') {
			if (activeAbort) activeAbort.abort();
			roomStore.status = 'error';
			roomStore.errorMessage = msg.message || mapServerError(msg.code || msg.error);
			stopMobileKeepAlive();
			await releaseWakeLock();
		}
	};

	wire.onclose = () => {
		if (activeWire !== wire || sessionId !== activeSessionId) return;
		activeWire = null;
		clearHeartbeatTimer();
		waitingFileReadyId = null;
		resolveFileReady?.();
		resolveFileReady = null;
		if (activeAbort) activeAbort.abort();
		if (activeRtc && !activeRtc.isOpen()) {
			activeRtc.close();
			activeRtc = null;
		}
		isStreaming = false;

		if (roomStore.status === 'done' || roomStore.status === 'error') {
			return;
		}

		roomStore.status = 'reconnecting';
		roomStore.resumeFromChunk = transferStore.chunksTransferred;
		scheduleReconnect(() => {
			if (sessionId !== activeSessionId || !activePayload) return;
			openSenderSocket(sessionId, pin, payload, true, currentAttempt + 1);
		}, currentAttempt);
	};
}

function scheduleReconnect(fn: () => void, attempt = 0): void {
	clearReconnectTimer();
	if (attempt > 10) {
		roomStore.status = 'error';
		roomStore.errorMessage = 'Connection lost and could not reconnect within 30 seconds.';
		stopMobileKeepAlive();
		void releaseWakeLock();
		return;
	}
	const delayMs = attempt === 0 ? 350 : Math.min(1000 + attempt * 500, 3000);
	reconnectTimer = setTimeout(() => {
		reconnectTimer = null;
		fn();
	}, delayMs);
}

export async function connectReceiverSession(
	pin: string,
	hashKey: string,
	stealthOverride?: boolean
): Promise<void> {
	await stopRelaySession(true);
	roomStore.reset();
	transferStore.reset();

	const sessionId = ++activeSessionId;

	roomStore.role = 'receiver';
	if (typeof stealthOverride === 'boolean') {
		roomStore.stealthMode = stealthOverride;
	}
	roomStore.activeRoute = roomStore.stealthMode ? 'STEALTH RELAY' : 'P2P DIRECT';
	roomStore.pin = pin;
	roomStore.hashKey = hashKey;
	roomStore.status = 'creating';

	if (!/^\d{6}$/.test(pin)) {
		roomStore.status = 'error';
		roomStore.errorMessage = 'Invalid 6-digit room PIN.';
		return;
	}

	try {
		const rawUrlBytes = decodeHashKeyBytes(hashKey);
		activeSignalingKey = await deriveSignalingKey(rawUrlBytes.buffer, pin);
	} catch (err) {
		roomStore.status = 'error';
		roomStore.errorMessage =
			err instanceof Error ? err.message : 'Missing or invalid decryption key in URL #hash.';
		return;
	}

	roomStore.sabActive = getLocalDeviceCapabilities().sab;
	void fetchIceServers();

	activeSaver = new DiskSaver();
	rxFileGeneration++;
	opfsFileGeneration++;
	rxDirectOpfsMode = false;
	directRxInFlight = 0;
	rxFinalizing = false;
	rxVerifyMs = null;
	directRxPendingLengths.clear();
	directRxContiguousBytes = 0;
	rxContiguousBytes = 0;
	totalUniqueRxBytes = 0;
	directOpfsUnflushedBytes = 0;
	directOpfsPaused = false;
	stopRelayRxWorker();
	rxDrainRunning = false;
	rxDrainRequested = false;
	nextWriteIndex = 0;
	pendingRxChunks.clear();
	rxWriteChain = Promise.resolve();
	rxFailed = false;
	rxEofExpectedTotal = null;
	rxExpectedBlake3 = null;
	rxDownloadStarted = false;
	rxQueueActive = false;
	rxCompletedQueueFiles = 0;

	bindVisibilityRecovery();
	openReceiverSocket(sessionId, pin, hashKey, false, 0);
}

async function initReceiverCrypto(
	rawMasterKey: ArrayBuffer,
	fileName: string,
	mimeType: string
): Promise<void> {
	activeTransferKeyRaw = rawMasterKey;
	const pool = new CryptoWorkerPool();
	await pool.initFromRawKey(rawMasterKey, { fileName, mimeType });
	await pool.initHash();
	if (activeCryptoPool) activeCryptoPool.terminate();
	activeCryptoPool = pool;
}

async function initiateReceiverPqHandshake(wire: RelayWireSocket, sessionId: number): Promise<void> {
	if (rxPqKeyPair || pqHandshakeDone) return;
	try {
		rxPqKeyPair = await generatePqKeyPair();
		if (sessionId !== activeSessionId || !wire.isOpen()) return;
		wire.sendJson({
			type: 'pq_public_key',
			target_peer_id: 'sender',
			pq_public_key: rxPqKeyPair.publicKeyB64,
			caps: getLocalDeviceCapabilities(),
			dtls_double_lock: roomStore.pqDoubleLock
		});
	} catch {
		pqHandshakeDone = true;
		resolvePqWaiters();
	}
}

export async function unlockReceiverWithPassword(password: string): Promise<void> {
	if (!roomStore.passwordProtected || roomStore.passwordUnlocked) return;
	const trimmed = password.trim();
	if (!trimmed) {
		throw new Error('INVALID PASSWORD');
	}

	const masterRawKey = await unwrapMasterKeyWithPassword(
		roomStore.hashKey,
		trimmed,
		roomStore.passwordSalt,
		roomStore.wrappedKey
	);

	classicalSessionKeyRaw = masterRawKey;

	if (roomStore.roomType === 'text') {
		activeTextKeyRaw = masterRawKey;
		const decrypted = await decryptTextPayload(masterRawKey, roomStore.encryptedText);
		roomStore.decryptedText = decrypted;
		roomStore.passwordUnlocked = true;
		roomStore.status = 'connected';
		return;
	}

	await initReceiverCrypto(masterRawKey, transferStore.fileName, transferStore.mimeType);
	roomStore.passwordUnlocked = true;
	roomStore.status = 'connected';
	if (activeWire) {
		void initiateReceiverPqHandshake(activeWire, activeSessionId);
	}
}

function openReceiverSocket(
	sessionId: number,
	pin: string,
	hashKey: string,
	isReconnect: boolean,
	reconnectAttempt = 0
): void {
	if (sessionId !== activeSessionId) return;

	let currentAttempt = reconnectAttempt;
	const peerParam = myRxPeerId ? `&peer_id=${encodeURIComponent(myRxPeerId)}` : '';
	const wire = new RelayWireSocket(
		`${pin}?role=receiver${isReconnect ? '&reconnect=true' : ''}${peerParam}`
	);
	activeWire = wire;

	const speed = new SpeedTracker();
	let pendingGapChunkRequested = -1;
	let lastGapRequestedAt = 0;
	let rxPendingUiChunks = 0;
	let rxPendingUiBytes = 0;
	let rxPendingContiguousIdx = -1;
	let rxLastUiUpdateAt = 0;
	let rxDiskWriteTail: Promise<void> = Promise.resolve();
	let rxHashTail: Promise<void> = Promise.resolve();
	let rxPipelineInFlight: Promise<void>[] = [];
	let pendingRtcPromise: Promise<WebRtcTransport | null> | null = null;
	let rxRawMicroBatch: ArrayBuffer[] = [];
	let rxRawBatchScheduled = false;
	let rxFastPathVerifyPromise: Promise<boolean> | null = null;
	let rxFastPathPendingQueue: ArrayBuffer[] = [];

	const flushRxRawMicroBatch = () => {
		rxRawBatchScheduled = false;
		if (rxRawMicroBatch.length === 0) return;
		const batch = rxRawMicroBatch.splice(0, rxRawMicroBatch.length);
		if (rxFailed || sessionId !== activeSessionId || !activeSaver?.supportsDirectOpfs) {
			return;
		}
		try {
			activeSaver.ingestDirectLanBatch(batch, opfsFileGeneration);
		} catch (err) {
			void handleRxError(err);
		}
	};

	const syncRxUiProgress = (force: boolean) => {
		if (!force && rxPendingUiChunks === 0) return;
		const now = performance.now();
		if (!force && now - rxLastUiUpdateAt < 60) return;
		rxLastUiUpdateAt = now;
		if (rxPendingUiChunks > 0) {
			transferStore.lastContiguousChunkIndex = rxPendingContiguousIdx;
			transferStore.chunksTransferred += rxPendingUiChunks;
			transferStore.bytesTransferred = Math.max(transferStore.bytesTransferred, totalUniqueRxBytes);
			if (rxQueueActive) {
				transferStore.queueBytesCompleted += rxPendingUiBytes;
			}
			rxPendingUiChunks = 0;
			rxPendingUiBytes = 0;
		}
		if (rxQueueActive) {
			speed.update(
				transferStore.queueBytesCompleted,
				Math.max(transferStore.queueTotalBytes, transferStore.queueBytesCompleted)
			);
		} else {
			speed.update(
				transferStore.bytesTransferred,
				Math.max(transferStore.fileSize, transferStore.bytesTransferred)
			);
		}
	};

	const sendSignal = (msg: Record<string, unknown>) => {
		if (wire.isOpen()) {
			wire.sendJson(msg);
		}
	};

	const sealAndSendSenderRtcSignal = (msg: Record<string, unknown>) => {
		const msgType = String(msg.type || '');
		const sigKey = activeSignalingKey;
		if (
			sigKey &&
			remoteCaps.proto >= 3 &&
			!roomStore.swarmMode &&
			(msgType === 'webrtc_offer' || msgType === 'webrtc_answer' || msgType === 'ice_candidate')
		) {
			const pcIdx = Number(msg.pcIndex ?? 0);
			const seq = ++outRtcSigSeq;
			const aad = `${msgType}|sender|${pcIdx}|${seq}`;
			rtcSigSendChain = rtcSigSendChain
				.then(async () => {
					if (sessionId !== activeSessionId || !wire.isOpen()) return;
					if (msgType === 'ice_candidate') {
						const candEnc = await sealSignalingPayload(sigKey, aad, {
							candidate: msg.candidate
						});
						sendSignal({
							type: 'ice_candidate',
							pcIndex: pcIdx,
							seq,
							cand_enc: candEnc
						});
					} else {
						const sdpEnc = await sealSignalingPayload(sigKey, aad, { sdp: msg.sdp });
						sendSignal({
							type: msgType,
							pcIndex: pcIdx,
							seq,
							sdp: 'e2ee-v3',
							sdp_enc: sdpEnc
						});
					}
				})
				.catch(() => {});
			return;
		}
		sendSignal(msg);
	};

	let flowControlSeq = 0;
	let effectiveRxPauseSent = false;
	const sendFlowControl = (opts: { maxMbps: number | null; paused: boolean }) => {
		effectiveRxPauseSent = opts.paused;
		const payload = {
			type: 'flow_pace',
			seq: ++flowControlSeq,
			maxMbps: opts.maxMbps,
			paused: opts.paused
		};
		if (activeRtc?.isOpen() && activeRtc.sendControlText(JSON.stringify(payload))) {
			return;
		}
		sendSignal(payload);
	};

	const publishCombinedFlowPause = () => {
		const wantPaused = directOpfsPaused || rxPausedByBackpressure || swStreamPaused;
		if (wantPaused !== effectiveRxPauseSent) {
			sendFlowControl({ maxMbps: null, paused: wantPaused });
		}
	};

	const resetFlowControlState = (notifyPeer: boolean) => {
		directOpfsUnflushedBytes = 0;
		const hadFlowRestriction =
			effectiveRxPauseSent || directOpfsPaused || rxPausedByBackpressure || swStreamPaused;
		directOpfsPaused = false;
		rxPausedByBackpressure = false;
		swStreamPaused = false;
		if (notifyPeer && hadFlowRestriction) {
			sendFlowControl({ maxMbps: null, paused: false });
		}
	};

	const syncDirectOpfsFlowControl = () => {
		if (!directOpfsPaused && directOpfsUnflushedBytes >= DIRECT_OPFS_PAUSE_BYTES) {
			directOpfsPaused = true;
		} else if (directOpfsPaused && directOpfsUnflushedBytes < DIRECT_OPFS_RESUME_BYTES) {
			directOpfsPaused = false;
		}
		publishCombinedFlowPause();
	};

	const syncSwStreamFlowControl = (unackedBytes: number) => {
		if (!swStreamPaused && unackedBytes >= SW_STREAM_PAUSE_BYTES) {
			swStreamPaused = true;
		} else if (swStreamPaused && unackedBytes < SW_STREAM_RESUME_BYTES) {
			swStreamPaused = false;
		}
		publishCombinedFlowPause();
	};

	const clearProvisionalPreviewerForLan = () => {
		if (!activePreviewer || nextWriteIndex !== 0) return;
		activePreviewer.dispose();
		activePreviewer = null;
		transferStore.previewKind = null;
		transferStore.previewUrl = null;
		transferStore.previewUnsupported = false;
		if (rxDownloadStarted) {
			configureDirectOpfsForCurrentFile();
		}
	};

	triggerVisibilityReconnect = () => {
		if (sessionId !== activeSessionId || wire.isOpen()) return;
		clearReconnectTimer();
		openReceiverSocket(sessionId, pin, hashKey, true, 0);
	};

	const scheduleSwarmGapRecovery = () => {
		if (!roomStore.swarmMode || rxGapTimer || rxFailed || !rxDownloadStarted) return;
		const delay = pendingGapChunkRequested === nextWriteIndex ? 3000 : 350;
		rxGapTimer = setTimeout(() => {
			rxGapTimer = null;
			if (rxFailed || sessionId !== activeSessionId || !rxDownloadStarted) return;
			const now = Date.now();
			if (pendingGapChunkRequested === nextWriteIndex && now - lastGapRequestedAt < 2800) {
				scheduleSwarmGapRecovery();
				return;
			}
			const useMesh = pendingGapChunkRequested !== nextWriteIndex;
			pendingGapChunkRequested = nextWriteIndex;
			lastGapRequestedAt = now;

			const meshPeer = useMesh ? activeSwarm?.findMeshPeerWithChunk(nextWriteIndex) : null;
			if (meshPeer) {
				sendSignal({
					type: 'request_chunk',
					target_peer_id: meshPeer,
					chunk_index: nextWriteIndex
				});
			} else {
				sendSignal({
					type: 'request_chunk',
					target_peer_id: 'sender',
					chunk_index: nextWriteIndex
				});
			}
			if (pendingRxChunks.size > 0) {
				scheduleSwarmGapRecovery();
			}
		}, delay);
	};

	const tryFinalizeIfComplete = async () => {
		if (
			rxFinalizing ||
			rxEofExpectedTotal === null ||
			nextWriteIndex < rxEofExpectedTotal ||
			(rxDirectOpfsMode && directRxInFlight > 0) ||
			(!rxDirectOpfsMode && rxPipelineInFlight.length > 0) ||
			rxFailed ||
			sessionId !== activeSessionId
		) {
			return;
		}

		rxFinalizing = true;
		const verifyStartedAt = performance.now();
		try {
			syncRxUiProgress(true);
			if (rxGapTimer) {
				clearTimeout(rxGapTimer);
				rxGapTimer = null;
			}
			activeSwarm?.flushHaveBatch();

			let digest = '';
			if (rxDirectOpfsMode && activeSaver?.supportsDirectOpfs) {
				flushRxRawMicroBatch();
				if (activeCryptoPool) {
					await activeCryptoPool.flushOpfsPorts();
				}
				const ver = await activeSaver.verifyOpfsBlake3(transferStore.fileSize);
				digest = ver.digest;
				transferStore.telemetry.hashMode = ver.hashMode;
				await activeSaver.finish();
				activeSaver.setWriteAckHandler(null);
				activeSaver.setDirectIngestAckHandler(null);
				activeSaver.setSwFlowHandler(null);
				activeSaver.setWorkerErrorHandler(null);
				activeCryptoPool?.clearOpfsPorts();
				activeCryptoPool?.setDirectRxAckHandler(null);
				directOpfsUnflushedBytes = 0;
				directOpfsPaused = false;
				swStreamPaused = false;
				effectiveRxPauseSent = false;
			} else {
				if (activeSaver) {
					await activeSaver.finish();
					activeSaver.setSwFlowHandler(null);
					activeSaver.setWorkerErrorHandler(null);
				}
				swStreamPaused = false;
				effectiveRxPauseSent = false;
				if (activeCryptoPool) {
					digest = await activeCryptoPool.digestHash();
				}
			}
			if (activePreviewer) {
				activePreviewer.finish();
			}

			if (digest) {
				roomStore.blake3Digest = digest;
				if (rxExpectedBlake3) {
					roomStore.integrityStatus = digest === rxExpectedBlake3 ? 'verified' : 'mismatch';
				} else {
					roomStore.integrityStatus = 'verified';
				}
			}

			if (rxQueueActive) {
				rxCompletedQueueFiles++;
				if (roomStore.activeFileId) {
					roomStore.queueFiles = roomStore.queueFiles.map((q) =>
						q.id === roomStore.activeFileId ? { ...q, status: 'done' } : q
					);
				}
				const expectedCount =
					transferStore.queueTotal || roomStore.selectedFileIds.length || roomStore.queueFiles.length;
				if (rxCompletedQueueFiles < expectedCount) {
					// More selected queue files remain in this session
					return;
				}
			}

			stopRelayRxWorker();
			historyStore.recordReceipt({
				role: 'received',
				itemName: rxQueueActive
					? `${rxCompletedQueueFiles} FILES QUEUE`
					: transferStore.fileName,
				itemCount: rxQueueActive ? rxCompletedQueueFiles : 1,
				totalBytes: rxQueueActive
					? transferStore.queueBytesCompleted || transferStore.queueTotalBytes
					: transferStore.fileSize,
				blake3Hash: roomStore.blake3Digest,
				route: roomStore.activeRoute,
				pqProtected: roomStore.pqProtected
			});

			transferStore.speedMBps = 0;
			transferStore.etaSeconds = 0;
			rxVerifyMs = Math.round((performance.now() - verifyStartedAt) * 100) / 100;
			sendSignal({ type: 'transfer_complete' });
			roomStore.status = 'done';
			stopMobileKeepAlive();
			await releaseWakeLock();
			setTimeout(() => {
				if (activeWire === wire && wire.isOpen()) {
					wire.close(1000, 'transfer complete');
				}
			}, 150);
		} finally {
			rxFinalizing = false;
		}
	};

	const handleRxError = async (err: unknown) => {
		if (rxFailed || sessionId !== activeSessionId) return;
		rxFailed = true;
		rxRawMicroBatch = [];
		rxRawBatchScheduled = false;
		rxFastPathPendingQueue = [];
		rxFastPathVerifyPromise = null;
		stopRelayRxWorker();
		activeSaver?.setWriteAckHandler(null);
		activeSaver?.setDirectIngestAckHandler(null);
		activeSaver?.setSwFlowHandler(null);
		activeSaver?.setWorkerErrorHandler(null);
		activeCryptoPool?.clearOpfsPorts();
		activeCryptoPool?.setDirectRxAckHandler(null);
		directOpfsUnflushedBytes = 0;
		directOpfsPaused = false;
		swStreamPaused = false;
		effectiveRxPauseSent = false;
		await activeSaver?.abort();
		stopMobileKeepAlive();
		await releaseWakeLock();
		roomStore.status = 'error';
		roomStore.errorMessage =
			err instanceof Error
				? err.message
				: 'Decryption failed. Verify your URL #hash key matches the sender.';
		wire.close(1008, 'decryption error');
	};

	const onDirectChunkWritten = (ack: {
		chunkIndex: number;
		byteOffset: number;
		byteLength: number;
		generation: number;
	}) => {
		if (rxFailed || sessionId !== activeSessionId || ack.generation !== opfsFileGeneration) {
			return;
		}
		if (ack.chunkIndex < nextWriteIndex || directRxPendingLengths.has(ack.chunkIndex)) {
			return;
		}
		if (transferStore.chunksTransferred === 0 && rxPendingUiChunks === 0 && nextWriteIndex === 0) {
			speed.start(0);
		}
		directRxPendingLengths.set(ack.chunkIndex, ack.byteLength);
		directOpfsUnflushedBytes += ack.byteLength;
		totalUniqueRxBytes += ack.byteLength;
		if (!activeRtc && ack.byteLength >= 64 * 1024) {
			transferStore.telemetry.chunkBytes = ack.byteLength;
		}
		rxPendingUiChunks++;
		rxPendingUiBytes += ack.byteLength;
		syncDirectOpfsFlowControl();

		while (directRxPendingLengths.has(nextWriteIndex)) {
			const len = directRxPendingLengths.get(nextWriteIndex)!;
			directRxPendingLengths.delete(nextWriteIndex);
			rxPendingContiguousIdx = nextWriteIndex;
			nextWriteIndex++;
			directRxContiguousBytes += len;
			rxContiguousBytes += len;
		}
		syncRxUiProgress(false);
		void tryFinalizeIfComplete();
	};

	const configureDirectOpfsForCurrentFile = () => {
		const canDirect =
			Boolean(activeSaver?.supportsDirectOpfs) &&
			!roomStore.isFolderZip &&
			!roomStore.swarmMode &&
			!(activePreviewer && !activePreviewer.isUnsupported);

		resetFlowControlState(true);

		if (activeSaver) {
			activeSaver.setWorkerErrorHandler((errMsg) => {
				void handleRxError(new Error(errMsg));
			});
			activeSaver.setSwFlowHandler(
				activeSaver.activeMode === 'sw-stream' ? syncSwStreamFlowControl : null
			);
		}

		if (canDirect && activeCryptoPool && activeSaver) {
			rxDirectOpfsMode = true;
			directRxPendingLengths.clear();
			directRxContiguousBytes = 0;
			activeSaver.setWriteAckHandler((bytesWritten, ackGen, tel) => {
				if (rxFailed || sessionId !== activeSessionId || ackGen !== opfsFileGeneration) {
					return;
				}
				directOpfsUnflushedBytes = Math.max(0, directOpfsUnflushedBytes - bytesWritten);
				if (tel) {
					transferStore.telemetry.opfsWriteMs = tel.opfsWriteMs;
					transferStore.telemetry.ringQueuedBytes = tel.ringQueuedBytes;
					transferStore.telemetry.spilledCount = tel.spilledCount;
					transferStore.telemetry.hashMode = tel.hashMode;
				}
				transferStore.telemetry.allocMode = activeSaver?.hasRxSab ? 'SAB RING' : 'POOL ZERO-GC';
				transferStore.telemetry.activeMode = roomStore.dtlsNativeActive
					? 'DTLS-NATIVE E2EE'
					: roomStore.pqDoubleLock && roomStore.activeRoute === 'LOCAL LAN'
						? 'PQ DOUBLE-LOCK'
						: 'AES-GCM 256';
				syncDirectOpfsFlowControl();
			});
			activeSaver.setDirectIngestAckHandler((items, ackGen) => {
				for (const item of items) {
					onDirectChunkWritten({ ...item, generation: ackGen });
				}
			});
			activeCryptoPool.setDirectRxAckHandler(onDirectChunkWritten);
			activeCryptoPool.bindOpfsPorts((port) => activeSaver!.attachDecryptPort(port));
		} else {
			rxDirectOpfsMode = false;
			activeSaver?.setWriteAckHandler(null);
			activeSaver?.setDirectIngestAckHandler(null);
			activeSaver?.setWorkerErrorHandler(null);
			activeCryptoPool?.clearOpfsPorts();
			activeCryptoPool?.setDirectRxAckHandler(null);
		}
		if (activeRelayRxWorker) {
			activeRelayRxWorker.postMessage({ type: 'set_generation', generation: opfsFileGeneration });
			activeRelayRxWorker.postMessage({ type: 'set_direct_mode', directToWorkers: rxDirectOpfsMode });
		}
	};

	const startRelayRxWorkerIfNeeded = () => {
		if (
			activeRelayRxWorker ||
			!rxDownloadStarted ||
			roomStore.swarmMode ||
			typeof Worker === 'undefined' ||
			(!roomStore.stealthMode && activeRtc?.isOpen())
		) {
			return;
		}
		const worker = new Worker(new URL('../workers/relay-rx.worker.ts', import.meta.url), {
			type: 'module'
		});
		worker.onmessage = (event: MessageEvent<{ type: string; buffer?: ArrayBuffer }>) => {
			if (sessionId !== activeSessionId || rxFailed) return;
			if (event.data.type === 'frame' && event.data.buffer) {
				if (roomStore.status === 'reconnecting') {
					roomStore.status = 'transferring';
				}
				enqueueIncomingFrame(event.data.buffer);
			}
		};
		activeRelayRxWorker = worker;
		const rxPorts = rxDirectOpfsMode && activeCryptoPool ? activeCryptoPool.createRxInputPorts() : [];
		worker.postMessage(
			{
				type: 'start',
				pin,
				wsBase: getBackendUrls().wsBase,
				wtBase: getWtBaseUrl(),
				preferWebTransport: supportsWebTransport() && wire.isWebTransport,
				generation: opfsFileGeneration,
				directToWorkers: rxDirectOpfsMode,
				rxPorts
			},
			rxPorts
		);
	};

	onReceiverDownloadActivated = () => {
		if (sessionId !== activeSessionId) return;
		configureDirectOpfsForCurrentFile();
		const usingRelay =
			roomStore.stealthMode ||
			roomStore.activeRoute === 'STEALTH RELAY' ||
			roomStore.activeRoute === 'WEBTRANSPORT QUIC';
		if (usingRelay && !roomStore.swarmMode) {
			startRelayRxWorkerIfNeeded();
		}
	};

	const drainContiguousChunks = async () => {
		if (rxFailed || sessionId !== activeSessionId || !activeSaver || !activeCryptoPool) return;
		const myDrainGen = rxFileGeneration;
		const coalesceTargetBytes =
			roomStore.activeRoute === 'LOCAL LAN' ? 4 * 1024 * 1024 : RX_WRITE_COALESCE_BYTES;
		const saver = activeSaver;
		const pool = activeCryptoPool;

		while (pendingRxChunks.has(nextWriteIndex)) {
			if (rxFailed || sessionId !== activeSessionId || myDrainGen !== rxFileGeneration) {
				return;
			}
			while (rxPipelineInFlight.length >= 2) {
				const oldest = rxPipelineInFlight[0];
				await oldest;
				if (rxFailed || sessionId !== activeSessionId || myDrainGen !== rxFileGeneration) {
					return;
				}
			}

			const readyBatch: ArrayBuffer[] = [];
			let batchBytes = 0;

			while (pendingRxChunks.has(nextWriteIndex)) {
				const orderedBuf = pendingRxChunks.get(nextWriteIndex)!;
				pendingRxChunks.delete(nextWriteIndex);
				if (pendingGapChunkRequested === nextWriteIndex) {
					pendingGapChunkRequested = -1;
					lastGapRequestedAt = 0;
				}
				readyBatch.push(orderedBuf);
				batchBytes += orderedBuf.byteLength;
				nextWriteIndex++;
				if (batchBytes >= coalesceTargetBytes) {
					break;
				}
			}

			let mergedBuf: ArrayBuffer;
			if (readyBatch.length === 1) {
				mergedBuf = readyBatch[0];
			} else {
				const merged = new Uint8Array(batchBytes);
				let pos = 0;
				for (const chunk of readyBatch) {
					merged.set(new Uint8Array(chunk), pos);
					pos += chunk.byteLength;
				}
				mergedBuf = merged.buffer;
			}

			if (activePreviewer) {
				activePreviewer.appendChunk(mergedBuf);
				transferStore.previewUnsupported = activePreviewer.isUnsupported;
			}

			const batchLastIdx = nextWriteIndex - 1;
			const batchChunks = readyBatch.length;
			const hashCopy = mergedBuf.slice(0);

			const writeStep = rxDiskWriteTail.then(() => {
				if (rxFailed || sessionId !== activeSessionId || myDrainGen !== rxFileGeneration) {
					return;
				}
				return saver.writeChunk(mergedBuf);
			});
			rxDiskWriteTail = writeStep.catch(() => {});

			const hashStep = rxHashTail.then(() => {
				if (rxFailed || sessionId !== activeSessionId || myDrainGen !== rxFileGeneration) {
					return;
				}
				return pool.updateHash(hashCopy);
			});
			rxHashTail = hashStep.catch(() => {});

			let batchPromise: Promise<void>;
			batchPromise = Promise.all([writeStep, hashStep])
				.then(() => {
					const idx = rxPipelineInFlight.indexOf(batchPromise);
					if (idx >= 0) rxPipelineInFlight.splice(idx, 1);
					if (rxFailed || sessionId !== activeSessionId || myDrainGen !== rxFileGeneration) {
						return;
					}
					rxPendingContiguousIdx = batchLastIdx;
					rxContiguousBytes += batchBytes;
					totalUniqueRxBytes += batchBytes;
					rxPendingUiChunks += batchChunks;
					rxPendingUiBytes += batchBytes;
					syncRxUiProgress(false);
					if (
						rxEofExpectedTotal !== null &&
						nextWriteIndex >= rxEofExpectedTotal &&
						rxPipelineInFlight.length === 0
					) {
						void tryFinalizeIfComplete();
					}
				})
				.catch((err) => {
					const idx = rxPipelineInFlight.indexOf(batchPromise);
					if (idx >= 0) rxPipelineInFlight.splice(idx, 1);
					void handleRxError(err);
				});
			rxPipelineInFlight.push(batchPromise);
		}

		if (myDrainGen !== rxFileGeneration) return;

		if (rxPausedByBackpressure && pendingRxChunks.size <= RX_PAUSE_RESUME_WATERMARK) {
			rxPausedByBackpressure = false;
			publishCombinedFlowPause();
		}

		if (pendingRxChunks.size > 0) {
			scheduleSwarmGapRecovery();
		} else if (rxGapTimer) {
			clearTimeout(rxGapTimer);
			rxGapTimer = null;
		}

		if (rxPipelineInFlight.length === 0) {
			await tryFinalizeIfComplete();
		}
	};

	const triggerRxDrain = (): Promise<void> => {
		rxDrainRequested = true;
		if (rxDrainRunning) {
			return rxWriteChain;
		}
		rxDrainRunning = true;
		rxWriteChain = rxWriteChain
			.then(async () => {
				while (rxDrainRequested && !rxFailed && sessionId === activeSessionId) {
					rxDrainRequested = false;
					await drainContiguousChunks();
				}
			})
			.catch(handleRxError)
			.finally(() => {
				rxDrainRunning = false;
				if (rxDrainRequested && !rxFailed && sessionId === activeSessionId) {
					void triggerRxDrain();
				}
			});
		return rxWriteChain;
	};

	const enqueueIncomingFrame = (frameBuffer: ArrayBuffer) => {
		if (rxFailed || sessionId !== activeSessionId || !activeCryptoPool || !activeSaver) {
			return;
		}

		// DTLS-Native 13-byte raw LAN fast-path (bypasses encrypt.worker.ts completely, 2 fewer worker hops)
		const flagByte =
			frameBuffer.byteLength >= RAW_LAN_HEADER_LENGTH ? new Uint8Array(frameBuffer)[12] : -1;
		if (flagByte === FLAG_DTLS_NATIVE) {
			const baseGate =
				!roomStore.pqDoubleLock &&
				!remotePqDoubleLock &&
				!roomStore.swarmMode &&
				!roomStore.stealthMode &&
				roomStore.pqProtected &&
				Boolean(activeRtc) &&
				Boolean(activeSaver.supportsDirectOpfs);
			if (!baseGate) {
				void handleRxError(
					new Error('Security check failed: rejected DTLS-Native frame outside verified PQ LAN session.')
				);
				return;
			}
			const readyNow =
				roomStore.activeRoute === 'LOCAL LAN' && Boolean(activeRtc?.areOpenSlotsDtlsBound());
			if (!readyNow) {
				rxFastPathPendingQueue.push(frameBuffer);
				if (!rxFastPathVerifyPromise) {
					rxFastPathVerifyPromise = activeRtc!.verifyLanFastPathReady().then((ok) => {
						rxFastPathVerifyPromise = null;
						const queued = rxFastPathPendingQueue.splice(0, rxFastPathPendingQueue.length);
						if (!ok || rxFailed || sessionId !== activeSessionId) {
							void handleRxError(
								new Error('Security check failed: could not verify DTLS fingerprint proof on LAN.')
							);
							return false;
						}
						roomStore.dtlsNativeActive = true;
						transferStore.telemetry.activeMode = 'DTLS-NATIVE E2EE';
						clearProvisionalPreviewerForLan();
						if (queued.length > 0 && activeSaver?.supportsDirectOpfs) {
							activeSaver.ingestDirectLanBatch(queued, opfsFileGeneration);
						}
						return true;
					});
				}
				return;
			}
			roomStore.dtlsNativeActive = true;
			transferStore.telemetry.activeMode = 'DTLS-NATIVE E2EE';
			clearProvisionalPreviewerForLan();
			rxRawMicroBatch.push(frameBuffer);
			if (!rxRawBatchScheduled) {
				rxRawBatchScheduled = true;
				queueMicrotask(flushRxRawMicroBatch);
			}
			return;
		}

		if (rxDirectOpfsMode && !roomStore.swarmMode) {
			const targetGen = opfsFileGeneration;
			directRxInFlight++;
			activeCryptoPool
				.decryptChunkDirect(frameBuffer, targetGen)
				.then((ack) => {
					directRxInFlight = Math.max(0, directRxInFlight - 1);
					onDirectChunkWritten({ ...ack, generation: targetGen });
				})
				.catch((err) => {
					directRxInFlight = Math.max(0, directRxInFlight - 1);
					void handleRxError(err);
				});
			return;
		}

		const frameFileGen = rxFileGeneration;
		const swarmCopy = roomStore.swarmMode ? frameBuffer.slice(0) : null;
		activeCryptoPool
			.decryptChunk(frameBuffer)
			.then(({ chunkIndex, data }) => {
				if (rxFailed || sessionId !== activeSessionId || frameFileGen !== rxFileGeneration) {
					return;
				}
				if (swarmCopy && activeSwarm) {
					activeSwarm.recordReceivedChunk(chunkIndex, swarmCopy);
				}
				if (chunkIndex < nextWriteIndex) {
					return;
				}
				if (
					!pendingRxChunks.has(chunkIndex) &&
					pendingRxChunks.size >= MAX_PENDING_RX_CHUNKS
				) {
					if (!rxPausedByBackpressure) {
						rxPausedByBackpressure = true;
						publishCombinedFlowPause();
					}
					// Only drop ahead-of-window chunks in Swarm mode (has gap recovery); in 1-to-1 reliable streams keep every chunk
					if (roomStore.swarmMode && chunkIndex >= nextWriteIndex + MAX_PENDING_RX_CHUNKS) {
						scheduleSwarmGapRecovery();
						return;
					}
				}
				if (
					transferStore.chunksTransferred === 0 &&
					rxPendingUiChunks === 0 &&
					nextWriteIndex === 0
				) {
					speed.start(0);
				}

				pendingRxChunks.set(chunkIndex, data);
				if (chunkIndex > nextWriteIndex) {
					scheduleSwarmGapRecovery();
				}
				void triggerRxDrain();
			})
			.catch(handleRxError);
	};

	const fallbackToRelayAndResume = () => {
		if (
			sessionId !== activeSessionId ||
			roomStore.swarmMode ||
			rxFailed ||
			roomStore.status === 'done' ||
			roomStore.status === 'error'
		) {
			return;
		}
		if (rxEofExpectedTotal !== null && nextWriteIndex >= rxEofExpectedTotal) {
			return;
		}
		if (activeRtc) {
			activeRtc.close();
			activeRtc = null;
		}
		pendingRtcPromise = null;
		syncRxUiProgress(true);
		const switchedFromP2p = !roomStore.stealthMode;
		roomStore.stealthMode = true;
		roomStore.dtlsNativeActive = false;
		receiverDtlsNativeArmed = false;
		const relayRoute = wire.getActiveRoute();
		roomStore.activeRoute = relayRoute;
		activeSaver?.setWriteBatchBytes(2 * 1024 * 1024);
		activeCryptoPool?.setActiveRoute(relayRoute);
		startRelayRxWorkerIfNeeded();
		if (rxDownloadStarted && wire.isOpen() && switchedFromP2p) {
			if (rxQueueActive) {
				transferStore.queueBytesCompleted = Math.max(
					0,
					transferStore.queueBytesCompleted - Math.max(0, transferStore.bytesTransferred - rxContiguousBytes)
				);
			}
			totalUniqueRxBytes = rxContiguousBytes;
			transferStore.bytesTransferred = rxContiguousBytes;
			rxFileGeneration++;
			rxPipelineInFlight = [];
			rxDiskWriteTail = Promise.resolve();
			rxHashTail = Promise.resolve();
			pendingRxChunks.clear();
			directRxPendingLengths.clear();
			resetFlowControlState(true);
			activeSaver?.setOpfsStartOffset(rxContiguousBytes, opfsFileGeneration);
			const resumeChunk = transferStore.lastContiguousChunkIndex + 1;
			nextWriteIndex = resumeChunk;
			roomStore.resumeFromChunk = resumeChunk;
			roomStore.status = 'transferring';
			speed.start(rxContiguousBytes);
			sendSignal({ type: 'route_selected', route: relayRoute });
			sendSignal({
				type: 'resume_from',
				chunkIndex: resumeChunk,
				byteOffset: rxContiguousBytes,
				file_id: roomStore.activeFileId ?? undefined
			});
		}
	};

	const sealAndSendReceiverRtcSignal = (msg: Record<string, unknown>) => {
		const msgType = String(msg.type || '');
		const sigKey = activeSignalingKey;
		if (
			sigKey &&
			remoteCaps.proto >= 3 &&
			!roomStore.swarmMode &&
			(msgType === 'webrtc_offer' || msgType === 'webrtc_answer' || msgType === 'ice_candidate')
		) {
			const pcIdx = Number(msg.pcIndex ?? 0);
			const seq = ++outRtcSigSeq;
			const aad = `${msgType}|receiver|${pcIdx}|${seq}`;
			rtcSigSendChain = rtcSigSendChain
				.then(async () => {
					if (sessionId !== activeSessionId || !wire.isOpen()) return;
					if (msgType === 'ice_candidate') {
						const candEnc = await sealSignalingPayload(sigKey, aad, {
							candidate: msg.candidate
						});
						sendSignal({
							type: 'ice_candidate',
							pcIndex: pcIdx,
							seq,
							cand_enc: candEnc
						});
					} else {
						const sdpEnc = await sealSignalingPayload(sigKey, aad, { sdp: msg.sdp });
						sendSignal({
							type: msgType,
							pcIndex: pcIdx,
							seq,
							sdp: 'e2ee-v3',
							sdp_enc: sdpEnc
						});
					}
				})
				.catch(() => {});
			return;
		}
		sendSignal(msg);
	};

	const ensureReceiverRtc = async (): Promise<WebRtcTransport | null> => {
		if (roomStore.stealthMode) return null;
		if (activeRtc) return activeRtc;
		if (pendingRtcPromise) return pendingRtcPromise;

		pendingRtcPromise = (async () => {
			const iceServers = await fetchIceServers();
			if (sessionId !== activeSessionId || roomStore.stealthMode) return null;
			if (activeRtc) return activeRtc;

			const localCaps = getLocalDeviceCapabilities();
			const maxLanPool = Math.min(localCaps.maxPcs, remoteCaps.maxPcs || localCaps.maxPcs);
			const rtc = new WebRtcTransport(
				'receiver',
				{
					sendSignal: sealAndSendReceiverRtcSignal,
					onControlText: (rawText) => {
						if (sessionId !== activeSessionId) return;
						try {
							const parsed = JSON.parse(rawText) as ControlEnvelope;
							if (parsed.type === 'dtls_native_armed' && parsed.active === true) {
								if (
									!roomStore.pqDoubleLock &&
									!remotePqDoubleLock &&
									!roomStore.swarmMode &&
									!roomStore.stealthMode &&
									roomStore.pqProtected &&
									rtc.areOpenSlotsDtlsBound()
								) {
									receiverDtlsNativeArmed = true;
									roomStore.dtlsNativeActive = true;
									transferStore.telemetry.activeMode = 'DTLS-NATIVE E2EE';
								}
							} else if (parsed.type === 'transfer_cancelled') {
								void handleSenderCancelledOnReceiver();
							}
						} catch {
							// Ignore malformed P2P control text
						}
					},
					onRouteDetected: (route) => {
						if (sessionId === activeSessionId && !roomStore.stealthMode) {
							roomStore.activeRoute = route;
							activeSaver?.setWriteBatchBytes(
								route === 'LOCAL LAN' ? 4 * 1024 * 1024 : 2 * 1024 * 1024
							);
							activeCryptoPool?.setActiveRoute(route);
							if (route === 'LOCAL LAN' && activePreviewer && nextWriteIndex === 0) {
								clearProvisionalPreviewerForLan();
								sendSignal({
									type: 'peer_caps',
									caps: {
										...getLocalDeviceCapabilities(),
										dtlsNative: Boolean(activeSaver?.supportsDirectOpfs)
									},
									dtls_double_lock: roomStore.pqDoubleLock
								});
							}
						}
					},
					onBinaryChunk: (buf) => {
						if (roomStore.status === 'reconnecting') {
							roomStore.status = 'transferring';
						}
						enqueueIncomingFrame(buf);
					},
					onStatsTelemetry: (stats) => {
						if (sessionId !== activeSessionId) return;
						applyStatsTelemetry(stats);
					},
					onDisconnect: () => {
						fallbackToRelayAndResume();
					}
				},
				iceServers,
				getRecommendedWebRtcPoolSize(),
				maxLanPool
			);
			if (activeDtlsAuthKey) {
				rtc.setDtlsBindAuthKey(activeDtlsAuthKey);
			}
			activeRtc = rtc;
			return rtc;
		})().finally(() => {
			pendingRtcPromise = null;
		});

		return pendingRtcPromise;
	};

	let rxWatchdogBytes = 0;
	let rxWatchdogAdvanceAt = performance.now();
	const rxWatchdogTimer = setInterval(() => {
		if (
			rxFailed ||
			sessionId !== activeSessionId ||
			roomStore.status === 'done' ||
			roomStore.status === 'error'
		) {
			clearInterval(rxWatchdogTimer);
			return;
		}
		if (!rxDownloadStarted || roomStore.status !== 'transferring') {
			rxWatchdogAdvanceAt = performance.now();
			return;
		}
		syncRxUiProgress(false);
		const curBytes = rxQueueActive
			? transferStore.queueBytesCompleted
			: transferStore.bytesTransferred;
		const totalTarget = rxQueueActive
			? Math.max(transferStore.queueTotalBytes, curBytes)
			: Math.max(transferStore.fileSize, curBytes);
		speed.tickIdle(curBytes, totalTarget);

		if (curBytes !== rxWatchdogBytes || transferStore.isPaused) {
			rxWatchdogBytes = curBytes;
			rxWatchdogAdvanceAt = performance.now();
			return;
		}

		// Auto-clear stuck non-direct backpressure flag if reorder map already drained below low watermark
		if (rxPausedByBackpressure && pendingRxChunks.size <= RX_PAUSE_RESUME_WATERMARK) {
			rxPausedByBackpressure = false;
			publishCombinedFlowPause();
		}

		if (
			!roomStore.stealthMode &&
			!roomStore.swarmMode &&
			activeRtc &&
			!directOpfsPaused &&
			!rxPausedByBackpressure &&
			!swStreamPaused &&
			wire.isOpen() &&
			performance.now() - rxWatchdogAdvanceAt >= 15_000
		) {
			rxWatchdogAdvanceAt = performance.now();
			fallbackToRelayAndResume();
		}
	}, 1000);

	const handleSenderCancelledOnReceiver = async () => {
		if (rxFailed || roomStore.status === 'done' || roomStore.status === 'error') return;
		rxFailed = true;
		clearInterval(rxWatchdogTimer);
		clearHeartbeatTimer();
		clearReconnectTimer();
		rxRawMicroBatch = [];
		rxRawBatchScheduled = false;
		rxFastPathPendingQueue = [];
		rxFastPathVerifyPromise = null;
		stopRelayRxWorker();
		activeSaver?.setWriteAckHandler(null);
		activeSaver?.setDirectIngestAckHandler(null);
		activeSaver?.setSwFlowHandler(null);
		activeSaver?.setWorkerErrorHandler(null);
		await activeSaver?.abort();
		if (activeRtc) {
			activeRtc.close();
			activeRtc = null;
		}
		transferStore.speedMBps = 0;
		transferStore.etaSeconds = null;
		roomStore.peerConnected = false;
		roomStore.cancelledBy = 'sender';
		roomStore.status = 'error';
		roomStore.errorMessage = 'Sender cancelled the transfer.';
		stopMobileKeepAlive();
		await releaseWakeLock();
		if (activeWire === wire && wire.isOpen()) {
			wire.close(1000, 'peer cancelled');
		}
	};

	wire.onopen = () => {
		if (activeWire !== wire || sessionId !== activeSessionId) return;
		currentAttempt = 0;
		startHeartbeatTimer(() => activeWire);

		if (isReconnect && rxDownloadStarted) {
			syncRxUiProgress(true);
			if (rxQueueActive) {
				transferStore.queueBytesCompleted = Math.max(
					0,
					transferStore.queueBytesCompleted - Math.max(0, transferStore.bytesTransferred - rxContiguousBytes)
				);
			}
			totalUniqueRxBytes = rxContiguousBytes;
			transferStore.bytesTransferred = rxContiguousBytes;
			rxFileGeneration++;
			rxPipelineInFlight = [];
			rxDiskWriteTail = Promise.resolve();
			rxHashTail = Promise.resolve();
			pendingRxChunks.clear();
			directRxPendingLengths.clear();
			resetFlowControlState(true);
			activeSaver?.setOpfsStartOffset(rxContiguousBytes, opfsFileGeneration);
			const resumeChunk = transferStore.lastContiguousChunkIndex + 1;
			nextWriteIndex = resumeChunk;
			roomStore.resumeFromChunk = resumeChunk;
			roomStore.status = 'transferring';
			speed.start(rxContiguousBytes);
			if (
				!roomStore.swarmMode &&
				(roomStore.stealthMode ||
					roomStore.activeRoute === 'STEALTH RELAY' ||
					roomStore.activeRoute === 'WEBTRANSPORT QUIC')
			) {
				stopRelayRxWorker();
				startRelayRxWorkerIfNeeded();
			}
			sendSignal({
				type: 'resume_from',
				chunkIndex: resumeChunk,
				byteOffset: rxContiguousBytes,
				file_id: roomStore.activeFileId ?? undefined
			});
		} else {
			roomStore.status = 'waiting';
		}
	};

	wire.ontext = async (raw) => {
		if (activeWire !== wire || sessionId !== activeSessionId) return;
		let msg: ControlEnvelope;
		try {
			msg = JSON.parse(raw) as ControlEnvelope;
		} catch {
			return;
		}

		if (msg.type === 'welcome' && msg.peer_id) {
			myRxPeerId = msg.peer_id;
			sendSignal({
				type: 'peer_caps',
				caps: getLocalDeviceCapabilities(),
				dtls_double_lock: roomStore.pqDoubleLock
			});
			if (msg.swarm_mode) {
				roomStore.swarmMode = true;
				roomStore.swarmPeerCount = (msg.existing_peers?.length ?? 0) + 1;
				const iceServers = await fetchIceServers();
				if (sessionId !== activeSessionId) return;
				if (!activeSwarm) {
					activeSwarm = new SwarmManager({
						myPeerId: msg.peer_id,
						iceServers,
						sendSignal,
						onRouteUpdate: (route) => {
							if (!roomStore.stealthMode) roomStore.activeRoute = route;
						},
						onBinaryChunk: (buf) => {
							if (roomStore.status === 'reconnecting') roomStore.status = 'transferring';
							enqueueIncomingFrame(buf);
						}
					});
				} else {
					activeSwarm.setIdentity(msg.peer_id, iceServers);
				}
				if (Array.isArray(msg.existing_peers)) {
					for (const sibling of msg.existing_peers) {
						activeSwarm.ensureMeshPeer(sibling);
					}
				}
			}
		} else if (msg.type === 'metadata') {
			if (msg.caps) {
				remoteCaps = msg.caps;
				peerCapsKnown = true;
				resolvePeerCapsWaiters();
				activeRtc?.setMaxLanPoolSize(
					Math.min(getLocalDeviceCapabilities().maxPcs, remoteCaps.maxPcs || 3)
				);
			}
			if (typeof msg.dtls_double_lock === 'boolean') {
				remotePqDoubleLock = msg.dtls_double_lock;
			}
			const size = msg.file_size ?? 0;
			const fileName = msg.file_name ?? 'download.bin';
			const mimeType = msg.mime_type ?? 'application/octet-stream';

			transferStore.fileName = fileName;
			transferStore.fileSize = size;
			transferStore.mimeType = mimeType;
			transferStore.totalChunks = msg.total_chunks ?? 0;

			const hasSwFallback =
				typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
			transferStore.memoryWarning =
				!supportsFileSystemAccess() &&
				!supportsOpfsStaging() &&
				!hasSwFallback &&
				size > FALLBACK_MEMORY_WARN_BYTES;

			roomStore.burnAfterRead = Boolean(msg.burn_after_read);
			roomStore.swarmMode = Boolean(msg.swarm_mode);
			roomStore.roomType = msg.room_type === 'text' ? 'text' : 'file';
			roomStore.isFolderZip = Boolean(msg.is_folder_zip);
			roomStore.passwordProtected = Boolean(msg.password_protected);
			roomStore.passwordSalt = msg.password_salt ?? '';
			roomStore.wrappedKey = msg.wrapped_key ?? '';
			roomStore.encryptedText = msg.encrypted_text ?? '';
			roomStore.peerConnected = true;

			if (roomStore.passwordProtected) {
				roomStore.passwordUnlocked = false;
				roomStore.status = 'connected';
				return;
			}

			roomStore.passwordUnlocked = true;
			const rawKeyBytes = decodeHashKeyBytes(hashKey);
			classicalSessionKeyRaw = rawKeyBytes.buffer;

			if (roomStore.roomType === 'text') {
				activeTextKeyRaw = rawKeyBytes.buffer;
				try {
					roomStore.decryptedText = await decryptTextPayload(
						rawKeyBytes.buffer,
						roomStore.encryptedText
					);
					roomStore.status = 'connected';
				} catch {
					roomStore.status = 'error';
					roomStore.errorMessage = 'Failed to decrypt text payload.';
				}
				return;
			}

			await initReceiverCrypto(rawKeyBytes.buffer, fileName, mimeType);
			if (!rxDownloadStarted) {
				roomStore.status = 'connected';
			}
			void initiateReceiverPqHandshake(wire, sessionId);
		} else if (msg.type === 'queue_manifest' && Array.isArray(msg.files)) {
			roomStore.queueFiles = msg.files;
			roomStore.selectedFileIds = msg.files.map((f) => f.id);
			transferStore.queueTotal = msg.files.length;
			transferStore.queueTotalBytes = msg.files.reduce((s, f) => s + f.size, 0);
		} else if (msg.type === 'file_start') {
			rxQueueActive = true;
			const nextFileId = msg.file_id ?? null;
			const nextName = msg.file_name ?? 'download.bin';
			const nextSize = msg.file_size ?? 0;
			const nextMime = msg.mime_type ?? 'application/octet-stream';
			const nextTotalChunks = msg.total_chunks ?? 0;
			const nextQueueIndex = msg.queue_index ?? transferStore.queueIndex + 1;
			const nextQueueTotal = msg.queue_total ?? transferStore.queueTotal;

			rxWriteChain = rxWriteChain.then(async () => {
				if (rxFailed || sessionId !== activeSessionId) return;

				if (rxGapTimer) {
					clearTimeout(rxGapTimer);
					rxGapTimer = null;
				}
				pendingGapChunkRequested = -1;
				lastGapRequestedAt = 0;
				rxPausedByBackpressure = false;
				directOpfsUnflushedBytes = 0;
				directOpfsPaused = false;
				rxFileGeneration++;
				opfsFileGeneration++;
				rxPipelineInFlight = [];
				rxDiskWriteTail = Promise.resolve();
				rxHashTail = Promise.resolve();
				directRxInFlight = 0;
				rxFinalizing = false;
				rxVerifyMs = null;
				directRxPendingLengths.clear();
				directRxContiguousBytes = 0;
				rxContiguousBytes = 0;
				totalUniqueRxBytes = 0;
				rxPendingUiChunks = 0;
				rxPendingUiBytes = 0;
				rxPendingContiguousIdx = -1;
				rxRawMicroBatch = [];
				rxRawBatchScheduled = false;
				rxFastPathPendingQueue = [];
				rxFastPathVerifyPromise = null;
				nextWriteIndex = 0;
				pendingRxChunks.clear();
				rxEofExpectedTotal = null;
				rxExpectedBlake3 = null;

				roomStore.activeFileId = nextFileId;
				if (nextFileId) {
					roomStore.queueFiles = roomStore.queueFiles.map((q) =>
						q.id === nextFileId ? { ...q, status: 'transferring' } : q
					);
				}
				transferStore.queueIndex = nextQueueIndex;
				transferStore.queueTotal = nextQueueTotal;
				transferStore.fileName = nextName;
				transferStore.fileSize = nextSize;
				transferStore.mimeType = nextMime;
				transferStore.totalChunks = nextTotalChunks;
				transferStore.bytesTransferred = 0;
				transferStore.chunksTransferred = 0;
				transferStore.lastContiguousChunkIndex = -1;

				const isFirstQueueFile = nextQueueIndex <= 1;
				if (activeTransferKeyRaw && activeCryptoPool) {
					await activeCryptoPool.rekeyFromRawKey(activeTransferKeyRaw, {
						fileName: nextName,
						mimeType: nextMime,
						activeRoute: roomStore.activeRoute
					});
					await activeCryptoPool.initHash();
				}
				if (activeSaver) {
					if (!isFirstQueueFile && !activeDirHandle) {
						activeSaver = new DiskSaver();
					}
					const mode = await activeSaver.prepare(nextName, nextSize, nextMime, {
						dirHandle: activeDirHandle,
						skipPicker: !isFirstQueueFile && !activeDirHandle,
						generation: opfsFileGeneration,
						writeBatchBytes:
							roomStore.activeRoute === 'LOCAL LAN' ? 4 * 1024 * 1024 : 2 * 1024 * 1024
					});
					transferStore.saverMode = mode;
				}
				configureDirectOpfsForCurrentFile();
				if (roomStore.stealthMode && !roomStore.swarmMode) {
					startRelayRxWorkerIfNeeded();
				}

				sendSignal({
					type: 'file_ready',
					file_id: nextFileId ?? undefined,
					caps: {
						...getLocalDeviceCapabilities(),
						dtlsNative: Boolean(activeSaver?.supportsDirectOpfs)
					}
				});
			});
		} else if (msg.type === 'pq_ciphertext' && msg.pq_ciphertext && rxPqKeyPair && classicalSessionKeyRaw) {
			try {
				const ss = await decapsulatePqSecret(rxPqKeyPair.secretKey, msg.pq_ciphertext);
				const sessionKeyRaw = msg.wrapped_session_key
					? await unwrapSessionKeyWithPq(
							msg.wrapped_session_key,
							classicalSessionKeyRaw,
							ss,
							pin
						)
					: await derivePqHybridSessionKey(classicalSessionKeyRaw, ss, pin);
				activeTransferKeyRaw = sessionKeyRaw;
				activeDtlsAuthKey = await deriveDtlsBindAuthKey(classicalSessionKeyRaw, ss, pin);
				activeRtc?.setDtlsBindAuthKey(activeDtlsAuthKey);
				await activeCryptoPool?.rekeyFromRawKey(sessionKeyRaw, {
					fileName: transferStore.fileName,
					mimeType: transferStore.mimeType
				});
				roomStore.pqProtected = true;
			} catch {
				// Graceful classical fallback if KEM mismatch
			} finally {
				pqHandshakeDone = true;
				resolvePqWaiters();
			}
		} else if (msg.type === 'text_sync_update' && typeof msg.encrypted_text === 'string' && activeTextKeyRaw) {
			try {
				roomStore.encryptedText = msg.encrypted_text;
				roomStore.decryptedText = await decryptTextPayload(activeTextKeyRaw, msg.encrypted_text);
				roomStore.textLastUpdatedAt = msg.updated_at ?? Date.now();
			} catch {
				// Ignore mismatched frame
			}
		} else if (msg.type === 'text_room_clear') {
			roomStore.decryptedText = '';
			roomStore.encryptedText = '';
			if (msg.burn) {
				roomStore.status = 'done';
				wire.close(1000, 'burned');
			}
		} else if (msg.type === 'swarm_peer_joined') {
			roomStore.swarmPeerCount = msg.peer_count ?? roomStore.swarmPeerCount;
			if (msg.peer_id && activeSwarm) {
				activeSwarm.ensureMeshPeer(msg.peer_id);
			}
		} else if (msg.type === 'swarm_peer_left') {
			roomStore.swarmPeerCount = msg.peer_count ?? roomStore.swarmPeerCount;
			if (msg.peer_id) activeSwarm?.removePeer(msg.peer_id);
		} else if (msg.type === 'have_chunk' && msg.from_peer_id && Array.isArray(msg.chunks)) {
			activeSwarm?.recordPeerHave(msg.from_peer_id, msg.chunks);
		} else if (msg.type === 'request_chunk' && msg.from_peer_id && typeof msg.chunk_index === 'number') {
			activeSwarm?.handleChunkRequest(msg.from_peer_id, msg.chunk_index);
		} else if (msg.type === 'pause') {
			transferStore.isPaused = true;
		} else if (msg.type === 'resume') {
			transferStore.isPaused = false;
		} else if (msg.type === 'peer_joined') {
			roomStore.peerConnected = true;
			if (rxDownloadStarted) {
				syncRxUiProgress(true);
				if (rxQueueActive) {
					transferStore.queueBytesCompleted = Math.max(
						0,
						transferStore.queueBytesCompleted - Math.max(0, transferStore.bytesTransferred - rxContiguousBytes)
					);
				}
				totalUniqueRxBytes = rxContiguousBytes;
				transferStore.bytesTransferred = rxContiguousBytes;
				rxFileGeneration++;
				rxPipelineInFlight = [];
				rxDiskWriteTail = Promise.resolve();
				rxHashTail = Promise.resolve();
				pendingRxChunks.clear();
				directRxPendingLengths.clear();
				resetFlowControlState(true);
				activeSaver?.setOpfsStartOffset(rxContiguousBytes, opfsFileGeneration);
				const resumeChunk = transferStore.lastContiguousChunkIndex + 1;
				nextWriteIndex = resumeChunk;
				roomStore.status = 'transferring';
				sendSignal({
					type: 'resume_from',
					chunkIndex: resumeChunk,
					byteOffset: rxContiguousBytes,
					file_id: roomStore.activeFileId ?? undefined
				});
			}
		} else if (msg.type === 'dtls_double_lock_pref' && typeof msg.dtls_double_lock === 'boolean') {
			remotePqDoubleLock = msg.dtls_double_lock;
		} else if (msg.type === 'dtls_native_armed' && msg.active === true) {
			if (
				!roomStore.pqDoubleLock &&
				!remotePqDoubleLock &&
				!roomStore.swarmMode &&
				!roomStore.stealthMode &&
				roomStore.pqProtected &&
				activeRtc?.areOpenSlotsDtlsBound()
			) {
				receiverDtlsNativeArmed = true;
				roomStore.dtlsNativeActive = true;
				transferStore.telemetry.activeMode = 'DTLS-NATIVE E2EE';
			}
		} else if (msg.type === 'webrtc_offer') {
			let offerSdp = msg.sdp;
			const pcIdx = msg.pcIndex ?? msg.pc_index ?? 0;
			if (msg.sdp_enc && activeSignalingKey && !roomStore.swarmMode) {
				const seq = msg.seq ?? 0;
				if (seq <= lastInRtcSigSeq) return;
				try {
					const plain = await unsealSignalingPayload<{ sdp?: string }>(
						activeSignalingKey,
						`webrtc_offer|sender|${pcIdx}|${seq}`,
						msg.sdp_enc
					);
					lastInRtcSigSeq = seq;
					offerSdp = plain.sdp;
				} catch {
					return;
				}
			}
			if (!offerSdp || offerSdp === 'e2ee-v3') return;
			if (roomStore.swarmMode && activeSwarm && msg.from_peer_id) {
				await activeSwarm.handleOfferFromPeer(msg.from_peer_id, offerSdp);
			} else {
				const rtc = await ensureReceiverRtc();
				if (rtc) {
					await rtc.handleOffer(offerSdp, pcIdx);
				}
			}
		} else if (msg.type === 'ice_candidate') {
			let cand = msg.candidate;
			const pcIdx = msg.pcIndex ?? msg.pc_index ?? 0;
			if (msg.cand_enc && activeSignalingKey && !roomStore.swarmMode) {
				const seq = msg.seq ?? 0;
				if (seq <= lastInRtcSigSeq) return;
				try {
					const plain = await unsealSignalingPayload<{ candidate?: RTCIceCandidateInit }>(
						activeSignalingKey,
						`ice_candidate|sender|${pcIdx}|${seq}`,
						msg.cand_enc
					);
					lastInRtcSigSeq = seq;
					cand = plain.candidate;
				} catch {
					return;
				}
			}
			if (!cand) return;
			if (roomStore.swarmMode && activeSwarm && msg.from_peer_id) {
				await activeSwarm.handleIceFromPeer(msg.from_peer_id, cand);
			} else {
				const rtc = activeRtc ?? (await ensureReceiverRtc());
				if (rtc) {
					await rtc.addIceCandidate(cand, pcIdx);
				}
			}
		} else if (msg.type === 'route_selected' && msg.route) {
			if (
				(msg.route === 'STEALTH RELAY' || msg.route === 'WEBTRANSPORT QUIC') &&
				!roomStore.swarmMode &&
				rxDownloadStarted &&
				!roomStore.stealthMode
			) {
				fallbackToRelayAndResume();
			} else {
				roomStore.activeRoute = msg.route;
				activeSaver?.setWriteBatchBytes(
					msg.route === 'LOCAL LAN' ? 4 * 1024 * 1024 : 2 * 1024 * 1024
				);
				activeCryptoPool?.setActiveRoute(msg.route);
			}
		} else if (msg.type === 'peer_reconnecting') {
			if (roomStore.status !== 'done' && roomStore.status !== 'error') {
				syncRxUiProgress(true);
				roomStore.peerConnected = false;
				roomStore.status = 'reconnecting';
				roomStore.resumeFromChunk = transferStore.lastContiguousChunkIndex + 1;
			}
		} else if (msg.type === 'eof') {
			rxEofExpectedTotal = msg.total_chunks ?? nextWriteIndex;
			if (typeof msg.final_file_size === 'number') {
				transferStore.fileSize = msg.final_file_size;
			}
			rxExpectedBlake3 = msg.blake3 ?? null;
			if (rxDirectOpfsMode) {
				void tryFinalizeIfComplete();
			} else {
				void triggerRxDrain();
			}
		} else if (msg.type === 'transfer_cancelled') {
			await handleSenderCancelledOnReceiver();
		} else if (msg.type === 'room_destroyed') {
			if (roomStore.status !== 'done') {
				rxFailed = true;
				await activeSaver?.abort();
				stopMobileKeepAlive();
				await releaseWakeLock();
				roomStore.status = msg.reason === 'BURN_AFTER_READ' ? 'done' : 'error';
				roomStore.errorMessage =
					msg.reason === 'BURN_AFTER_READ' ? null : mapServerError(undefined, msg.reason);
			}
		} else if (msg.type === 'peer_disconnected') {
			if (roomStore.status !== 'done' && roomStore.status !== 'error') {
				rxFailed = true;
				await activeSaver?.abort();
				stopMobileKeepAlive();
				await releaseWakeLock();
				roomStore.peerConnected = false;
				roomStore.status = 'error';
				roomStore.errorMessage = 'Sender disconnected (30s resume window expired).';
			}
		} else if (msg.type === 'error') {
			rxFailed = true;
			await activeSaver?.abort();
			stopMobileKeepAlive();
			await releaseWakeLock();
			roomStore.status = 'error';
			roomStore.errorMessage = msg.message || mapServerError(msg.code || msg.error);
		}
	};

	wire.onbinary = (buffer) => {
		if (activeWire !== wire || sessionId !== activeSessionId) return;
		roomStore.activeRoute = wire.getActiveRoute();
		if (roomStore.status === 'reconnecting') {
			roomStore.status = 'transferring';
		}
		enqueueIncomingFrame(buffer);
	};

	wire.onclose = () => {
		clearInterval(rxWatchdogTimer);
		if (activeWire !== wire || sessionId !== activeSessionId) return;
		activeWire = null;
		clearHeartbeatTimer();
		if (roomStore.status === 'done' || roomStore.status === 'error') {
			return;
		}

		if (rxDownloadStarted) {
			syncRxUiProgress(true);
			roomStore.status = 'reconnecting';
			roomStore.resumeFromChunk = transferStore.lastContiguousChunkIndex + 1;
			scheduleReconnect(() => {
				if (sessionId !== activeSessionId) return;
				openReceiverSocket(sessionId, pin, hashKey, true, currentAttempt + 1);
			}, currentAttempt);
		} else {
			roomStore.status = 'error';
			roomStore.errorMessage = 'Connection closed before download started.';
		}
	};
}

/**
 * Must be invoked directly inside the receiver's Download button click handler
 * so window.showSaveFilePicker / window.showDirectoryPicker receives user activation.
 */
export async function beginReceiverDownload(selectedIds?: string[]): Promise<void> {
	if (!activeWire || !activeWire.isOpen() || !activeSaver) {
		throw new Error('Receiver session is not connected.');
	}
	if (roomStore.passwordProtected && !roomStore.passwordUnlocked) {
		throw new Error('Unlock room with the password before downloading.');
	}

	const isQueue = roomStore.queueFiles.length > 0;
	const chosenIds =
		selectedIds ??
		(roomStore.selectedFileIds.length > 0
			? roomStore.selectedFileIds
			: roomStore.queueFiles.map((f) => f.id));

	if (isQueue && chosenIds.length === 0) {
		throw new Error('Select at least one file to download.');
	}

	if (isQueue) {
		rxQueueActive = true;
		rxCompletedQueueFiles = 0;
		transferStore.queueTotal = chosenIds.length;
		const chosenMeta = roomStore.queueFiles.filter((f) => chosenIds.includes(f.id));
		transferStore.queueTotalBytes = chosenMeta.reduce((s, f) => s + f.size, 0);
		transferStore.queueBytesCompleted = 0;

		if (chosenIds.length > 1) {
			try {
				activeDirHandle = await pickSaveDirectoryIfSupported();
			} catch {
				// User dismissed directory picker or unsupported -> fall back to OPFS/SW per file
				activeDirHandle = null;
			}
		}
	} else {
		opfsFileGeneration++;
		const mode = await activeSaver.prepare(
			transferStore.fileName,
			transferStore.fileSize,
			transferStore.mimeType,
			{
				generation: opfsFileGeneration,
				writeBatchBytes:
					roomStore.activeRoute === 'LOCAL LAN' ? 4 * 1024 * 1024 : 2 * 1024 * 1024
			}
		);
		transferStore.saverMode = mode;

		const allowMediaPreview =
			roomStore.activeRoute !== 'LOCAL LAN' &&
			transferStore.fileSize <= 500 * 1024 * 1024;
		const mediaKind = allowMediaPreview
			? detectMediaKind(transferStore.mimeType, transferStore.fileName)
			: null;
		if (mediaKind) {
			const previewer = new MediaPreviewer();
			const url = previewer.init(transferStore.mimeType, transferStore.fileName);
			activePreviewer = previewer;
			transferStore.previewKind = mediaKind;
			transferStore.previewUrl = url;
			transferStore.previewUnsupported = previewer.isUnsupported;
		}
	}

	// Wait deterministically for ML-KEM-768 hybrid session key negotiation before requesting chunks
	await waitForPqHandshake(3000);

	rxDownloadStarted = true;
	roomStore.status = 'transferring';
	if (roomStore.stealthMode && activeRtc) {
		activeRtc.close();
		activeRtc = null;
		roomStore.activeRoute = activeWire.getActiveRoute();
	}
	onReceiverDownloadActivated?.();
	await acquireWakeLock();
	const receiverCaps = {
		...getLocalDeviceCapabilities(),
		dtlsNative: Boolean(activeSaver.supportsDirectOpfs)
	};
	if (isQueue) {
		activeWire.sendJson({
			type: 'queue_select',
			file_ids: chosenIds,
			stealth: roomStore.stealthMode,
			pq_active: roomStore.pqProtected,
			caps: receiverCaps,
			dtls_double_lock: roomStore.pqDoubleLock
		});
	} else {
		activeWire.sendJson({
			type: 'ready_to_receive',
			stealth: roomStore.stealthMode,
			pq_active: roomStore.pqProtected,
			caps: receiverCaps,
			dtls_double_lock: roomStore.pqDoubleLock
		});
	}
}
