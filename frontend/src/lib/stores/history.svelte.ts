import type { ActiveRoute } from '#lib/stores/room.svelte.ts';

const STORAGE_KEY = 'shareengine-receipts';
const MAX_RECEIPTS = 50;

export interface TransferReceipt {
	id: string;
	timestamp: number;
	role: 'sent' | 'received';
	itemName: string;
	itemCount: number;
	totalBytes: number;
	blake3Hash: string;
	route: ActiveRoute;
	pqProtected: boolean;
}

function loadReceipts(): TransferReceipt[] {
	if (typeof window === 'undefined') return [];
	try {
		const raw = window.localStorage.getItem(STORAGE_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed
			.filter(
				(entry): entry is TransferReceipt =>
					typeof entry === 'object' &&
					entry !== null &&
					typeof entry.id === 'string' &&
					typeof entry.timestamp === 'number' &&
					typeof entry.itemName === 'string'
			)
			.slice(0, MAX_RECEIPTS);
	} catch {
		return [];
	}
}

function saveReceipts(items: TransferReceipt[]): void {
	if (typeof window === 'undefined') return;
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items.slice(0, MAX_RECEIPTS)));
	} catch {
		// Ignore QuotaExceededError gracefully
	}
}

function mergeReceipts(primary: TransferReceipt[], secondary: TransferReceipt[]): TransferReceipt[] {
	const byId = new Map<string, TransferReceipt>();
	for (const item of [...primary, ...secondary]) {
		if (!byId.has(item.id)) {
			byId.set(item.id, item);
		}
	}
	return Array.from(byId.values())
		.sort((a, b) => b.timestamp - a.timestamp)
		.slice(0, MAX_RECEIPTS);
}

/**
 * Privacy-preserving local-only transfer receipts.
 * Never persists PINs, share URLs, #hash keys, passwords, or decrypted file/text contents.
 */
class HistoryStore {
	receipts = $state<TransferReceipt[]>(loadReceipts());

	constructor() {
		if (typeof window !== 'undefined') {
			window.addEventListener('storage', (event) => {
				if (event.key === STORAGE_KEY) {
					this.receipts = loadReceipts();
				}
			});
		}
	}

	recordReceipt(input: Omit<TransferReceipt, 'id' | 'timestamp'>): void {
		const entry: TransferReceipt = {
			id:
				typeof crypto !== 'undefined' && crypto.randomUUID
					? crypto.randomUUID()
					: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
			timestamp: Date.now(),
			...input
		};
		// Re-read localStorage before saving so concurrent tabs on the same origin never clobber each other
		const latestDisk = loadReceipts();
		const merged = mergeReceipts([entry], [...this.receipts, ...latestDisk]);
		this.receipts = merged;
		saveReceipts(merged);
	}

	clear(): void {
		this.receipts = [];
		if (typeof window !== 'undefined') {
			try {
				window.localStorage.removeItem(STORAGE_KEY);
			} catch {
				// Ignore storage removal errors
			}
		}
	}
}

export const historyStore = new HistoryStore();

