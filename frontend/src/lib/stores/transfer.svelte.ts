import type { SaverMode } from '#lib/engine/saver.ts';

export type SpeedCapMBps = 0 | 25 | 10 | 5 | 2;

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
	}
}

export const transferStore = new TransferStore();
