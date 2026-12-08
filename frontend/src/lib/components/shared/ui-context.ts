import { getContext, setContext } from 'svelte';

export type WorkspaceTab = 'send' | 'receive' | 'nearby' | 'text' | 'receipts';

export interface ShareUiState {
	activeTab: WorkspaceTab;
	stealthMode: boolean;
	swarmMode: boolean;
	pqDoubleLock: boolean;
	passwordEnabled: boolean;
	roomPassword: string;
	burnAfterRead: boolean;
	ttlSecs: number;
	maxDownloads: number | null;
	multiFileMode: 'queue' | 'zip';
	keepAliveEnabled: boolean;
	qrScannerOpen: boolean;
	selectedFiles: File[];
	sharedTextDraft: string;
	backendOnline: boolean;
}

const UI_CONTEXT_KEY = Symbol('shareengine-ui');

export function setShareUiContext(state: ShareUiState): void {
	setContext(UI_CONTEXT_KEY, state);
}

export function getShareUiContext(): ShareUiState {
	return getContext<ShareUiState>(UI_CONTEXT_KEY);
}

export function formatBytes(bytes: number): string {
	if (bytes === 0) return '0 B';
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
	const value = bytes / 1024 ** exp;
	return `${value >= 100 || exp === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exp]}`;
}

export function formatEta(seconds: number | null): string {
	if (seconds === null || !Number.isFinite(seconds)) return '--';
	if (seconds < 60) return `${seconds}s`;
	const mins = Math.floor(seconds / 60);
	const rem = seconds % 60;
	return `${mins}m ${rem.toString().padStart(2, '0')}s`;
}

export function parseReceiveTarget(raw: string): { pin: string; hashKey: string } | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;

	try {
		if (/^https?:\/\//i.test(trimmed)) {
			const parsed = new URL(trimmed);
			const match = parsed.pathname.match(/\/(\d{6})$/);
			if (match) {
				return {
					pin: match[1],
					hashKey: parsed.hash.replace(/^#/, '')
				};
			}
		}
	} catch {
		// Fall through to PIN extraction
	}

	const hashParts = trimmed.split('#');
	const digits = hashParts[0].replace(/\D/g, '');
	if (digits.length === 6) {
		return {
			pin: digits,
			hashKey: (hashParts[1] ?? '').trim()
		};
	}

	return null;
}
