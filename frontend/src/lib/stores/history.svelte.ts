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

/**
 * Privacy-preserving local-only transfer receipts.
 * Never persists PINs, share URLs, #hash keys, passwords, or decrypted file/text contents.
 */
class HistoryStore {
	receipts = $state<TransferReceipt[]>(loadReceipts());

	recordReceipt(input: Omit<TransferReceipt, 'id' | 'timestamp'>): void {
		const entry: TransferReceipt = {
			id:
				typeof crypto !== 'undefined' && crypto.randomUUID
					? crypto.randomUUID()
					: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
			timestamp: Date.now(),
			...input
		};
		this.receipts = [entry, ...this.receipts].slice(0, MAX_RECEIPTS);
		saveReceipts(this.receipts);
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

