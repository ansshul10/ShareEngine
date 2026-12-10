// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare global {
	namespace App {
		// interface Error {}
		// interface Locals {}
		// interface PageData {}
		// interface PageState {}
		// interface Platform {}
	}

	interface ShareEngineMetricsSnapshot {
		role: string | null;
		status: string;
		errorMessage: string | null;
		activeRoute: string;
		progressPercent: number;
		bytesTransferred: number;
		fileSize: number;
		speedMBps: number;
		integrityStatus: string;
		blake3Digest: string;
		dtlsNativeActive: boolean;
		crossOriginIsolated: boolean;
		verifyMs: number | null;
		telemetry: {
			bottleneck: string;
			activeMode: string;
			hashMode: string;
			allocMode: string;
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
		};
	}

	interface Window {
		__SHAREENGINE_METRICS__?: () => ShareEngineMetricsSnapshot;
	}
}

export {};
