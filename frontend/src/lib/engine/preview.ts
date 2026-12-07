export function detectMediaKind(mimeType: string, fileName: string): 'video' | 'audio' | null {
	const mime = mimeType.toLowerCase();
	const lower = fileName.toLowerCase();

	if (
		mime.startsWith('video/mp4') ||
		mime.startsWith('video/webm') ||
		lower.endsWith('.mp4') ||
		lower.endsWith('.webm')
	) {
		return 'video';
	}
	if (
		mime.startsWith('audio/mpeg') ||
		mime.startsWith('audio/mp3') ||
		mime.startsWith('audio/wav') ||
		mime.startsWith('audio/webm') ||
		mime.startsWith('audio/ogg') ||
		lower.endsWith('.mp3') ||
		lower.endsWith('.wav') ||
		lower.endsWith('.ogg')
	) {
		return 'audio';
	}
	return null;
}

function getMseCodecString(mimeType: string, fileName: string): string | null {
	const mime = mimeType.toLowerCase();
	const lower = fileName.toLowerCase();
	if (mime.includes('webm') || lower.endsWith('.webm')) {
		return mime.startsWith('audio/')
			? 'audio/webm; codecs="opus"'
			: 'video/webm; codecs="vp8, opus"';
	}
	if (mime.includes('mp4') || lower.endsWith('.mp4')) {
		return 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"';
	}
	if (mime.includes('mpeg') || lower.endsWith('.mp3')) {
		return 'audio/mpeg';
	}
	return null;
}

/**
 * Feeds incoming decrypted chunks sequentially into a MediaSource SourceBuffer
 * for live in-browser preview playback when the codec/container supports MSE streaming.
 */
export class MediaPreviewer {
	private mediaSource: MediaSource | null = null;
	private sourceBuffer: SourceBuffer | null = null;
	private queue: Uint8Array<ArrayBuffer>[] = [];
	private objectUrl: string | null = null;
	private disabled = false;
	private ended = false;
	private mimeCodec: string | null = null;

	get url(): string | null {
		return this.objectUrl;
	}

	get isUnsupported(): boolean {
		return this.disabled;
	}

	init(mimeType: string, fileName: string): string | null {
		this.dispose();
		this.disabled = false;
		this.ended = false;
		this.queue = [];

		if (typeof MediaSource === 'undefined') {
			this.disabled = true;
			return null;
		}

		const candidate = getMseCodecString(mimeType, fileName);
		if (!candidate || !MediaSource.isTypeSupported(candidate)) {
			this.disabled = true;
			return null;
		}

		this.mimeCodec = candidate;
		const ms = new MediaSource();
		this.mediaSource = ms;
		this.objectUrl = URL.createObjectURL(ms);

		ms.addEventListener('sourceopen', () => {
			if (this.disabled || !this.mediaSource || !this.mimeCodec) return;
			try {
				const sb = this.mediaSource.addSourceBuffer(this.mimeCodec);
				this.sourceBuffer = sb;
				sb.addEventListener('updateend', () => {
					this.drainQueue();
				});
				sb.addEventListener('error', () => {
					this.disabled = true;
				});
				this.drainQueue();
			} catch {
				this.disabled = true;
			}
		});

		return this.objectUrl;
	}

	appendChunk(plainBuffer: ArrayBuffer): void {
		if (this.disabled || !this.mediaSource) return;
		const copy = new Uint8Array(plainBuffer.byteLength);
		copy.set(new Uint8Array(plainBuffer));
		this.queue.push(copy);
		this.drainQueue();
	}

	private drainQueue(): void {
		if (this.disabled || !this.sourceBuffer || this.sourceBuffer.updating) {
			return;
		}
		const next = this.queue.shift();
		if (next) {
			try {
				this.sourceBuffer.appendBuffer(next);
			} catch {
				// Non-fragmented MP4 / incompatible codec -> disable MSE safely without touching download
				this.disabled = true;
				this.queue = [];
			}
			return;
		}

		if (this.ended && this.mediaSource && this.mediaSource.readyState === 'open') {
			try {
				this.mediaSource.endOfStream();
			} catch {
				// Ignore endOfStream error
			}
		}
	}

	finish(): void {
		this.ended = true;
		this.drainQueue();
	}

	dispose(): void {
		this.disabled = true;
		this.queue = [];
		if (this.objectUrl) {
			URL.revokeObjectURL(this.objectUrl);
			this.objectUrl = null;
		}
		this.sourceBuffer = null;
		this.mediaSource = null;
	}
}

