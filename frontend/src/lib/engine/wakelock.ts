let sentinel: WakeLockSentinel | null = null;
let wantWakeLock = false;
let visibilityBound = false;

async function requestLock(): Promise<void> {
	if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
	if (!wantWakeLock || sentinel) return;

	try {
		sentinel = await navigator.wakeLock.request('screen');
		sentinel.addEventListener('release', () => {
			sentinel = null;
		});
	} catch {
		// Battery saver or OS policy may deny Wake Lock; fail silently.
	}
}

function handleVisibilityChange(): void {
	if (typeof document !== 'undefined' && document.visibilityState === 'visible' && wantWakeLock) {
		void requestLock();
	}
}

export async function acquireWakeLock(): Promise<void> {
	wantWakeLock = true;
	if (typeof document !== 'undefined' && !visibilityBound) {
		document.addEventListener('visibilitychange', handleVisibilityChange);
		visibilityBound = true;
	}
	await requestLock();
}

export async function releaseWakeLock(): Promise<void> {
	wantWakeLock = false;
	if (typeof document !== 'undefined' && visibilityBound) {
		document.removeEventListener('visibilitychange', handleVisibilityChange);
		visibilityBound = false;
	}
	if (sentinel) {
		try {
			await sentinel.release();
		} catch {
			// Ignore release errors
		}
		sentinel = null;
	}
}

