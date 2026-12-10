import type { SaverMode } from '#lib/engine/saver.ts';

export type SpeedCapMBps = 0 | 25 | 10 | 5 | 2;

export type BottleneckBadge =
	| 'OPTIMAL'
	| 'PHY LINK'
	| 'RECEIVER DISK'
	| 'SCTP CWND'
	| 'CRYPTO CPU'
	| 'SENDER DISK';

export interface EngineTelemetrySnapshot {
	bottleneck: BottleneckBadge;
	activeMode: 'DTLS-NATIVE E2EE' | 'PQ DOUBLE-LOCK' | 'AES-GCM 256';
	hashMode: 'IN-FLIGHT 0MS' | 'READBACK' | 'PARALLEL SLAB';
	allocMode: 'SAB RING' | 'POOL ZERO-GC';
	dtlsCipher: string;
	networkType: string;
	activePcs: number;
	chunkBytes: number;
	rttMs: number;
	diskReadMs: number;
	hashMs: number;
	cryptoMs: number;
	opfsWriteMs: number;
	ringQueuedBytes: number;
	backpressureStallMs: number;
	spilledCount: number;
	packetsDiscarded: number;
	slotDebugSummary?: string;
}

function defaultTelemetry(): EngineTelemetrySnapshot {
	return {
		bottleneck: 'OPTIMAL',
		activeMode: 'AES-GCM 256',
		hashMode: 'PARALLEL SLAB',
		allocMode: 'POOL ZERO-GC',
		dtlsCipher: '--',
		networkType: '--',
		activePcs: 0,
		chunkBytes: 64 * 1024,
		rttMs: 0,
		diskReadMs: 0,
		hashMs: 0,
		cryptoMs: 0,
		opfsWriteMs: 0,
		ringQueuedBytes: 0,
		backpressureStallMs: 0,
		spilledCount: 0,
		packetsDiscarded: 0,
		slotDebugSummary: ''
	};
}

class TransferStore {
	fileName = $state<string>('');
	fileSize = $state<number>(0);
	mimeType = $state<string>('application/octet-stream');
	bytesTransferred = $state<number>(0);
	chunksTransferred = $state<number>(0);
	lastContiguousChunkIndex = $state<number>(-1);
	totalChunks = $state<number>(0);
	currentChunkSize = $state<number>(64 * 1024);
	speedMBps = $state<number>(0);
	isPaused = $state<boolean>(false);
	speedCapMBps = $state<SpeedCapMBps>(0);
	queueIndex = $state<number>(0);
	queueTotal = $state<number>(0);
	queueBytesCompleted = $state<number>(0);
	queueTotalBytes = $state<number>(0);
	etaSeconds = $state<number | null>(null);
	elapsedSeconds = $state<number>(0);
	saverMode = $state<SaverMode | null>(null);
	memoryWarning = $state<boolean>(false);
	previewUrl = $state<string | null>(null);
	previewKind = $state<'video' | 'audio' | null>(null);
	previewUnsupported = $state<boolean>(false);
	telemetry = $state<EngineTelemetrySnapshot>(defaultTelemetry());

	get progressPercent(): number {
		if (this.fileSize <= 0) {
			return this.chunksTransferred > 0 ? 100 : 0;
		}
		return Math.min(100, Math.round((this.bytesTransferred / this.fileSize) * 1000) / 10);
	}

	reset(): void {
		this.fileName = '';
		this.fileSize = 0;
		this.mimeType = 'application/octet-stream';
		this.bytesTransferred = 0;
		this.chunksTransferred = 0;
		this.lastContiguousChunkIndex = -1;
		this.totalChunks = 0;
		this.currentChunkSize = 64 * 1024;
		this.speedMBps = 0;
		this.isPaused = false;
		this.queueIndex = 0;
		this.queueTotal = 0;
		this.queueBytesCompleted = 0;
		this.queueTotalBytes = 0;
		this.etaSeconds = null;
		this.elapsedSeconds = 0;
		this.saverMode = null;
		this.memoryWarning = false;
		this.previewUrl = null;
		this.previewKind = null;
		this.previewUnsupported = false;
		this.telemetry = defaultTelemetry();
	}
}

export const transferStore = new TransferStore();
