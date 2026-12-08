export type RoomStatus =
	| 'idle'
	| 'creating'
	| 'waiting'
	| 'connected'
	| 'transferring'
	| 'reconnecting'
	| 'done'
	| 'error';

export type RoomRole = 'sender' | 'receiver' | null;
export type ActiveRoute =
	| 'LOCAL LAN'
	| 'P2P DIRECT'
	| 'STEALTH RELAY'
	| 'WEBTRANSPORT QUIC'
	| 'SWARM MESH';
export type RoomType = 'file' | 'text';
export type IntegrityStatus = 'pending' | 'verified' | 'mismatch';
export type MultiFileMode = 'queue' | 'zip';

export interface QueueFileMeta {
	id: string;
	name: string;
	path: string;
	size: number;
	mimeType: string;
	totalChunks?: number;
	status: 'pending' | 'transferring' | 'done';
}

class RoomStore {
	pin = $state<string>('');
	hashKey = $state<string>('');
	shareUrl = $state<string>('');
	role = $state<RoomRole>(null);
	roomType = $state<RoomType>('file');
	stealthMode = $state<boolean>(false);
	swarmMode = $state<boolean>(false);
	swarmPeerCount = $state<number>(0);
	pqProtected = $state<boolean>(false);
	pqDoubleLock = $state<boolean>(false);
	dtlsNativeActive = $state<boolean>(false);
	sabActive = $state<boolean>(false);
	ttlSecs = $state<number>(900);
	maxDownloads = $state<number | null>(null);
	keepAliveEnabled = $state<boolean>(false);
	multiFileMode = $state<MultiFileMode>('queue');
	queueFiles = $state<QueueFileMeta[]>([]);
	selectedFileIds = $state<string[]>([]);
	activeFileId = $state<string | null>(null);
	passwordProtected = $state<boolean>(false);
	passwordUnlocked = $state<boolean>(true);
	passwordSalt = $state<string>('');
	wrappedKey = $state<string>('');
	isFolderZip = $state<boolean>(false);
	encryptedText = $state<string>('');
	decryptedText = $state<string>('');
	textLastUpdatedAt = $state<number>(0);
	integrityStatus = $state<IntegrityStatus>('pending');
	blake3Digest = $state<string>('');
	activeRoute = $state<ActiveRoute>('P2P DIRECT');
	burnAfterRead = $state<boolean>(false);
	status = $state<RoomStatus>('idle');
	peerConnected = $state<boolean>(false);
	cancelledBy = $state<'sender' | 'receiver' | null>(null);
	resumeFromChunk = $state<number>(0);
	errorMessage = $state<string | null>(null);

	reset(): void {
		this.pin = '';
		this.hashKey = '';
		this.shareUrl = '';
		this.role = null;
		this.roomType = 'file';
		this.swarmMode = false;
		this.swarmPeerCount = 0;
		this.pqProtected = false;
		this.dtlsNativeActive = false;
		this.sabActive = false;
		this.multiFileMode = 'queue';
		this.queueFiles = [];
		this.selectedFileIds = [];
		this.activeFileId = null;
		this.passwordProtected = false;
		this.passwordUnlocked = true;
		this.passwordSalt = '';
		this.wrappedKey = '';
		this.isFolderZip = false;
		this.encryptedText = '';
		this.decryptedText = '';
		this.textLastUpdatedAt = 0;
		this.integrityStatus = 'pending';
		this.blake3Digest = '';
		this.activeRoute = this.stealthMode ? 'STEALTH RELAY' : 'P2P DIRECT';
		this.status = 'idle';
		this.peerConnected = false;
		this.cancelledBy = null;
		this.resumeFromChunk = 0;
		this.errorMessage = null;
	}
}

export const roomStore = new RoomStore();
