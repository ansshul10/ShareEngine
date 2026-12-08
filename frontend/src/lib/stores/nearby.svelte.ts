import { getNearbyWsUrl } from '#lib/config.ts';
import { resolveNearbyDisplayNames } from '#lib/engine/deviceIdentity.ts';

export interface NearbyPeer {
	peer_id: string;
	device_name: string;
}

export interface IncomingInvite {
	from_peer_id: string;
	from_device_name: string;
	pin: string;
	hash_key: string;
	file_name: string;
	file_size: number;
}

type NearbyInbound =
	| { type: 'welcome'; peer_id: string; device_name: string }
	| { type: 'peers'; peers: NearbyPeer[] }
	| {
			type: 'incoming_invite';
			from_peer_id: string;
			from_device_name: string;
			pin: string;
			hash_key: string;
			file_name: string;
			file_size: number;
	  };

class NearbyStore {
	connected = $state<boolean>(false);
	myPeerId = $state<string>('');
	myDeviceName = $state<string>('');
	peers = $state<NearbyPeer[]>([]);
	incomingInvite = $state<IncomingInvite | null>(null);

	private rawMyDeviceName = '';
	private rawPeers: NearbyPeer[] = [];
	private rawIncomingInvite: IncomingInvite | null = null;
	private ws: WebSocket | null = null;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private reconnectAttempt = 0;
	private active = false;

	private syncDisplayNames(): void {
		const entries: NearbyPeer[] = [];
		if (this.myPeerId) {
			entries.push({ peer_id: this.myPeerId, device_name: this.rawMyDeviceName });
		}
		for (const p of this.rawPeers) {
			entries.push(p);
		}
		if (
			this.rawIncomingInvite &&
			!entries.some((e) => e.peer_id === this.rawIncomingInvite!.from_peer_id)
		) {
			entries.push({
				peer_id: this.rawIncomingInvite.from_peer_id,
				device_name: this.rawIncomingInvite.from_device_name
			});
		}

		const resolved = resolveNearbyDisplayNames(entries);
		this.myDeviceName = this.myPeerId
			? (resolved.get(this.myPeerId) ?? this.rawMyDeviceName)
			: '';
		this.peers = this.rawPeers.map((p) => ({
			peer_id: p.peer_id,
			device_name: resolved.get(p.peer_id) ?? p.device_name
		}));
		this.incomingInvite = this.rawIncomingInvite
			? {
					...this.rawIncomingInvite,
					from_device_name:
						resolved.get(this.rawIncomingInvite.from_peer_id) ??
						this.rawIncomingInvite.from_device_name
				}
			: null;
	}

	connect(): () => void {
		if (typeof window === 'undefined') return () => {};
		this.active = true;
		this.reconnectAttempt = 0;
		this.openSocket();

		return () => {
			this.active = false;
			if (this.reconnectTimer) {
				clearTimeout(this.reconnectTimer);
				this.reconnectTimer = null;
			}
			if (this.ws) {
				this.ws.onclose = null;
				this.ws.close(1000, 'unmount');
				this.ws = null;
			}
			this.connected = false;
		};
	}

	private openSocket(): void {
		if (!this.active || this.ws) return;
		const ws = new WebSocket(getNearbyWsUrl());
		this.ws = ws;

		ws.onopen = () => {
			if (this.ws !== ws) return;
			this.reconnectAttempt = 0;
			this.connected = true;
		};

		ws.onmessage = (event) => {
			if (this.ws !== ws || typeof event.data !== 'string') return;
			let msg: NearbyInbound;
			try {
				msg = JSON.parse(event.data) as NearbyInbound;
			} catch {
				return;
			}

			if (msg.type === 'welcome') {
				this.myPeerId = msg.peer_id;
				this.rawMyDeviceName = msg.device_name;
				this.syncDisplayNames();
			} else if (msg.type === 'peers') {
				this.rawPeers = msg.peers;
				this.syncDisplayNames();
			} else if (msg.type === 'incoming_invite') {
				this.rawIncomingInvite = {
					from_peer_id: msg.from_peer_id,
					from_device_name: msg.from_device_name,
					pin: msg.pin,
					hash_key: msg.hash_key,
					file_name: msg.file_name,
					file_size: msg.file_size
				};
				this.syncDisplayNames();
			}
		};

		ws.onerror = () => {
			if (this.ws !== ws) return;
			this.connected = false;
		};

		ws.onclose = () => {
			if (this.ws !== ws) return;
			this.ws = null;
			this.connected = false;
			this.rawPeers = [];
			this.peers = [];
			if (this.active) {
				const attempt = this.reconnectAttempt++;
				const delayMs = Math.min(3000 * Math.pow(1.5, Math.min(attempt, 6)), 30_000);
				this.reconnectTimer = setTimeout(() => {
					this.reconnectTimer = null;
					this.openSocket();
				}, delayMs);
			}
		};
	}

	sendInvite(
		targetPeerId: string,
		payload: { pin: string; hashKey: string; fileName: string; fileSize: number }
	): boolean {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
		this.ws.send(
			JSON.stringify({
				type: 'invite',
				target_peer_id: targetPeerId,
				pin: payload.pin,
				hash_key: payload.hashKey,
				file_name: payload.fileName,
				file_size: payload.fileSize
			})
		);
		return true;
	}

	dismissInvite(): void {
		this.rawIncomingInvite = null;
		this.incomingInvite = null;
	}
}

export const nearbyStore = new NearbyStore();

