let keepAliveAudio: HTMLAudioElement | null = null;
let keepAliveUrl: string | null = null;
let keepAliveActive = false;

/**
 * Acquires an exclusive Web Lock for the lifetime of an active transfer so the
 * browser deprioritizes throttling when the tab is backgrounded or minimized.
 */
export async function withTransferWebLock<T>(task: () => Promise<T>): Promise<T> {
	if (typeof navigator === 'undefined' || !('locks' in navigator) || !navigator.locks?.request) {
		return task();
	}

	return navigator.locks.request('shareengine-active-transfer', () => task());
}

/**
 * Generates a tiny 1-second 8 kHz 16-bit mono PCM WAV buffer filled with pure digital silence.
 */
function createSilentWavBlob(): Blob {
	const sampleRate = 8000;
	const numSamples = sampleRate;
	const dataSize = numSamples * 2;
	const buffer = new ArrayBuffer(44 + dataSize);
	const view = new DataView(buffer);

	const writeAscii = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i++) {
			view.setUint8(offset + i, text.charCodeAt(i));
		}
	};

	writeAscii(0, 'RIFF');
	view.setUint32(4, 36 + dataSize, true);
	writeAscii(8, 'WAVE');
	writeAscii(12, 'fmt ');
	view.setUint32(16, 16, true); // PCM header length
	view.setUint16(20, 1, true); // PCM format
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true); // byte rate
	view.setUint16(32, 2, true); // block align
	view.setUint16(34, 16, true); // bits per sample
	writeAscii(36, 'data');
	view.setUint32(40, dataSize, true);

	return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Opt-in keep-alive for mobile browsers (iOS Safari / Android Chrome) that suspend
 * background tabs within seconds when the user switches apps to share a link.
 * Must be triggered within or right after a user interaction.
 */
export async function startMobileKeepAlive(label?: string): Promise<boolean> {
	if (typeof window === 'undefined' || typeof Audio === 'undefined') {
		return false;
	}

	if (keepAliveActive && keepAliveAudio) {
		updateMediaSessionLabel(label);
		return true;
	}

	try {
		const blob = createSilentWavBlob();
		keepAliveUrl = URL.createObjectURL(blob);
		const audio = new Audio(keepAliveUrl);
		audio.loop = true;
		audio.volume = 0.001;
		audio.setAttribute('playsinline', 'true');

		await audio.play();
		keepAliveAudio = audio;
		keepAliveActive = true;
		updateMediaSessionLabel(label);
		return true;
	} catch {
		stopMobileKeepAlive();
		return false;
	}
}

export function updateMediaSessionLabel(label?: string): void {
	if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
	try {
		if (typeof MediaMetadata !== 'undefined') {
			navigator.mediaSession.metadata = new MediaMetadata({
				title: 'ShareEngine P2P Transfer Running',
				artist: label || 'End-to-End Encrypted Transfer',
				album: 'Zero-Knowledge Relay'
			});
		}
		navigator.mediaSession.playbackState = 'playing';
	} catch {
		// Ignore unsupported MediaSession implementations
	}
}

export function stopMobileKeepAlive(): void {
	keepAliveActive = false;
	if (keepAliveAudio) {
		try {
			keepAliveAudio.pause();
			keepAliveAudio.removeAttribute('src');
			keepAliveAudio.load();
		} catch {
			// Ignore teardown errors
		}
		keepAliveAudio = null;
	}
	if (keepAliveUrl) {
		URL.revokeObjectURL(keepAliveUrl);
		keepAliveUrl = null;
	}
	if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
		try {
			navigator.mediaSession.playbackState = 'none';
			navigator.mediaSession.metadata = null;
		} catch {
			// Ignore cleanup errors
		}
	}
}

export function isMobileKeepAliveActive(): boolean {
	return keepAliveActive;
}

