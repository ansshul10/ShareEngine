<script lang="ts">
	import EngineTelemetryDrawer from '#lib/components/shared/EngineTelemetryDrawer.svelte';
	import HairlineRow from '#lib/components/shared/HairlineRow.svelte';
	import PillButton from '#lib/components/shared/PillButton.svelte';
	import PinDisplay from '#lib/components/shared/PinDisplay.svelte';
	import ProgressBar from '#lib/components/shared/ProgressBar.svelte';
	import StatusDot from '#lib/components/shared/StatusDot.svelte';
	import ToggleSwitch from '#lib/components/shared/ToggleSwitch.svelte';
	import {
		formatBytes,
		formatEta,
		getShareUiContext
	} from '#lib/components/shared/ui-context.ts';
	import {
		clearAndBurnTextRoom,
		pauseTransfer,
		resetAllState,
		resumeTransfer,
		setSpeedCap,
		toggleMobileKeepAlive,
		updateLiveText
	} from '#lib/engine/relay.ts';
	import { nearbyStore } from '#lib/stores/nearby.svelte.ts';
	import { roomStore } from '#lib/stores/room.svelte.ts';
	import { transferStore, type SpeedCapMBps } from '#lib/stores/transfer.svelte.ts';

	const ui = getShareUiContext();
	let invitedPeerId = $state<string | null>(null);
	let clipboardCopied = $state(false);
	let textSyncTimer: ReturnType<typeof setTimeout> | null = null;

	const SPEED_OPTIONS: { v: SpeedCapMBps; label: string }[] = [
		{ v: 0, label: 'UNLIM' },
		{ v: 25, label: '25M' },
		{ v: 10, label: '10M' },
		{ v: 5, label: '5M' },
		{ v: 2, label: '2M' }
	];

	function handleLiveTextEdit(nextVal: string) {
		roomStore.decryptedText = nextVal;
		if (textSyncTimer) clearTimeout(textSyncTimer);
		textSyncTimer = setTimeout(() => {
			void updateLiveText(nextVal);
		}, 250);
	}

	async function copyLiveText() {
		if (!roomStore.decryptedText) return;
		try {
			await navigator.clipboard.writeText(roomStore.decryptedText);
			clipboardCopied = true;
			setTimeout(() => (clipboardCopied = false), 2000);
		} catch {
			clipboardCopied = false;
		}
	}

	async function handleKeepAliveToggle() {
		const started = await toggleMobileKeepAlive(!ui.keepAliveEnabled);
		ui.keepAliveEnabled = started;
	}

	const statusText = $derived.by(() => {
		if (roomStore.roomType === 'text') {
			return roomStore.status === 'done'
				? 'TEXT BURNED & CLEARED'
				: roomStore.status === 'connected'
					? '2-WAY CLIPBOARD LIVE'
					: 'WAITING FOR RECEIVER';
		}
		if (transferStore.isPaused && roomStore.status === 'transferring') {
			return 'PAUSED BY USER';
		}
		switch (roomStore.status) {
			case 'creating':
				return 'ALLOCATING ROOM';
			case 'waiting':
				return 'WAITING FOR RECEIVER';
			case 'connected':
				return 'PEER CONNECTED';
			case 'transferring':
				return `STREAMING (${roomStore.activeRoute})`;
			case 'reconnecting':
				return 'RECONNECTING (30S GRACE)';
			case 'done':
				return 'TRANSFER COMPLETE';
			case 'error':
				if (roomStore.cancelledBy === 'receiver') return 'CANCELLED BY RECEIVER';
				if (roomStore.cancelledBy === 'sender') return 'CANCELLED BY SENDER';
				return 'ERROR';
			default:
				return 'STANDBY';
		}
	});

	const statusTone = $derived(
		roomStore.status === 'done'
			? 'ready'
			: roomStore.status === 'error'
				? 'alert'
				: 'signal'
	);

	function sendNearbyInvite(peerId: string) {
		if (!roomStore.pin || !roomStore.hashKey) return;
		const ok = nearbyStore.sendInvite(peerId, {
			pin: roomStore.pin,
			hashKey: roomStore.hashKey,
			fileName:
				roomStore.roomType === 'text'
					? 'Encrypted Text Note'
					: transferStore.fileName,
			fileSize: roomStore.roomType === 'text' ? 0 : transferStore.fileSize
		});
		if (ok) {
			invitedPeerId = peerId;
			setTimeout(() => (invitedPeerId = null), 2500);
		}
	}
</script>

<section
	class="mobile-card soft-stage hairline-border"
	class:is-done={roomStore.status === 'done'}
	class:is-error={roomStore.status === 'error'}
	aria-label="Mobile Transfer Card"
>
	<div class="card-top hairline-bottom">
		<div class="signal-inline">
			<StatusDot tone={statusTone} />
			<span class="type-caption-sm status-text">{statusText}</span>
		</div>
		{#if roomStore.roomType === 'file'}
			<span class="type-caption-sm tabular-nums speed-badge">
				{transferStore.speedMBps.toFixed(1)} MB/S
			</span>
		{/if}
	</div>

	{#if roomStore.pqProtected || roomStore.swarmMode || roomStore.passwordProtected}
		<div class="route-strip">
			{#if roomStore.pqProtected}
				<span class="pill-badge accent-pill type-caption-sm">PQ ML-KEM-768</span>
			{/if}
			{#if roomStore.swarmMode}
				<span class="pill-badge accent-pill type-caption-sm tabular-nums">
					SWARM · {roomStore.swarmPeerCount} PEERS
				</span>
			{/if}
			{#if roomStore.passwordProtected}
				<span class="pill-badge accent-pill type-caption-sm">LOCKED</span>
			{/if}
		</div>
	{/if}

	{#if roomStore.status === 'done' && roomStore.roomType === 'file'}
		<div class="integrity-row">
			<span class="pill-badge type-caption-sm">
				<StatusDot tone={roomStore.integrityStatus === 'mismatch' ? 'alert' : 'ready'} />
				<span>{roomStore.integrityStatus === 'mismatch' ? 'MISMATCH · BLAKE3' : 'VERIFIED · BLAKE3'}</span>
			</span>
		</div>
	{/if}

	{#if roomStore.status === 'reconnecting'}
		<div class="resume-banner" role="status">
			<StatusDot tone="signal" />
			<span class="type-caption-sm tabular-nums">
				CONNECTION INTERRUPTED — RESUMING FROM CHUNK #{roomStore.resumeFromChunk}...
			</span>
		</div>
	{/if}

	{#if roomStore.roomType === 'file'}
		<div class="file-summary hairline-bottom">
			<span class="type-caption-sm tx-kicker">OUTGOING ENCRYPTED STREAM</span>
			<span class="type-body-strong file-name">{transferStore.fileName}</span>
			<div class="meter-row type-caption-sm tabular-nums">
				<span class="file-meta">
					{formatBytes(transferStore.bytesTransferred)} / {formatBytes(transferStore.fileSize)}
					{transferStore.queueTotal > 1 ? ` · ${transferStore.queueIndex || 1}/${transferStore.queueTotal}` : ''}
				</span>
				<span class="speed-badge">{transferStore.progressPercent.toFixed(1)}%</span>
			</div>
			<ProgressBar
				percent={transferStore.progressPercent}
				complete={roomStore.status === 'done'}
			/>

			{#if roomStore.status === 'transferring'}
				<div class="mobile-tx-controls">
					<PillButton
						variant={transferStore.isPaused ? 'primary' : 'outline'}
						size="sm"
						onclick={() => (transferStore.isPaused ? resumeTransfer() : pauseTransfer())}
					>
						{transferStore.isPaused ? 'RESUME' : 'PAUSE'}
					</PillButton>
					<div class="cap-group tabular-nums" role="group" aria-label="Speed cap MB/s">
						{#each SPEED_OPTIONS as opt}
							<button
								type="button"
								class="cap-pill"
								class:is-active={transferStore.speedCapMBps === opt.v}
								onclick={() => setSpeedCap(opt.v)}
							>
								{opt.label}
							</button>
						{/each}
					</div>
				</div>
			{/if}
		</div>
	{:else}
		<div class="file-summary hairline-bottom">
			<span class="type-caption-sm tx-kicker">2-WAY E2EE LIVE CLIPBOARD</span>
			<span class="type-body-strong">LIVE ENCRYPTED SCRATCHPAD</span>
			<textarea
				rows="4"
				class="clipboard-editor flat-panel hairline-border"
				value={roomStore.decryptedText}
				oninput={(e) => handleLiveTextEdit(e.currentTarget.value)}
				placeholder="Edits sync live with connected peer..."
			></textarea>
			<div class="clipboard-btn-row">
				<PillButton variant="outline" size="sm" onclick={() => void copyLiveText()}>
					{clipboardCopied ? 'COPIED' : 'COPY'}
				</PillButton>
				<PillButton variant="danger" size="sm" onclick={clearAndBurnTextRoom}>
					CLEAR &amp; BURN
				</PillButton>
			</div>
		</div>
	{/if}

	{#if roomStore.pin}
		<div class="pin-section hairline-bottom">
			<PinDisplay pin={roomStore.pin} shareUrl={roomStore.shareUrl} compact />
		</div>
	{/if}

	{#if nearbyStore.peers.length > 0 && (roomStore.status === 'waiting' || roomStore.status === 'creating')}
		<div class="nearby-quick hairline-bottom">
			<span class="type-caption-sm chunk-meta">TAP TO INVITE NEARBY DEVICE</span>
			{#each nearbyStore.peers as peer (peer.peer_id)}
				<PillButton
					variant="outline"
					size="sm"
					fullWidth
					onclick={() => sendNearbyInvite(peer.peer_id)}
				>
					{invitedPeerId === peer.peer_id ? `INVITED ${peer.device_name}` : `SEND TO ${peer.device_name}`}
				</PillButton>
			{/each}
		</div>
	{/if}

	{#if roomStore.errorMessage}
		<div class="error-box" role="alert">
			<span class="type-caption-sm">{roomStore.errorMessage}</span>
		</div>
	{/if}

	<div class="card-rows">
		{#if roomStore.roomType === 'file'}
			<HairlineRow
				compact
				label="ETA"
				value={formatEta(transferStore.etaSeconds)}
				valueTone={roomStore.status === 'transferring' ? 'signal' : 'ink'}
			/>
		{/if}
		<HairlineRow
			compact
			label="Encryption"
			value={roomStore.dtlsNativeActive
				? 'DTLS-NATIVE E2EE (PQ-BOUND)'
				: roomStore.pqDoubleLock && roomStore.activeRoute === 'LOCAL LAN'
					? 'PQ DOUBLE-LOCK (2x AES-GCM)'
					: roomStore.pqProtected
						? 'PQ ML-KEM-768'
						: roomStore.passwordProtected
							? 'AES-GCM + PBKDF2'
							: 'AES-GCM 256'}
			valueTone="signal"
		/>
		<HairlineRow
			compact
			label="Keep Alive in Background"
		>
			{#snippet right()}
				<ToggleSwitch
					checked={ui.keepAliveEnabled}
					label="Keep Alive in Background"
					tone="signal"
					ontoggle={() => void handleKeepAliveToggle()}
				/>
			{/snippet}
		</HairlineRow>
		<HairlineRow
			compact
			label="Burn After Read"
			value={roomStore.burnAfterRead ? 'ARMED' : 'OFF'}
			valueTone={roomStore.burnAfterRead ? 'alert' : 'mute'}
		/>
	</div>

	{#if roomStore.roomType === 'file'}
		<EngineTelemetryDrawer />
	{/if}

	{#if roomStore.status === 'done' || roomStore.status === 'error'}
		<PillButton variant="primary" fullWidth onclick={() => void resetAllState()}>
			{#snippet leading()}
				<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
					<path d="M3 12A9 9 0 1 0 6 5.3L3 8" />
					<path d="M3 3V8H8" />
				</svg>
			{/snippet}
			NEW TRANSFER
		</PillButton>
	{:else}
		<PillButton variant="danger" fullWidth onclick={() => void resetAllState()}>
			CANCEL TRANSFER
		</PillButton>
	{/if}
</section>

<style>
	.mobile-card {
		padding: var(--space-lg);
		border-top: 3px solid var(--accent-orange);
		width: 100%;
		min-width: 0;
		max-width: 100%;
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
	}

	.mobile-card.is-done {
		border-top-color: var(--status-success);
	}

	.mobile-card.is-error {
		border-top-color: var(--status-danger);
	}

	.accent-pill {
		border-color: var(--accent-orange);
	}

	.tx-kicker {
		color: var(--accent-orange);
		letter-spacing: 0.04em;
	}

	.meter-row {
		width: 100%;
		display: flex;
		align-items: center;
		justify-content: space-between;
	}

	.card-top {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
		padding-bottom: var(--space-md);
		min-width: 0;
	}

	.signal-inline {
		display: inline-flex;
		align-items: center;
		gap: var(--space-sm);
		min-width: 0;
	}

	.status-text {
		color: var(--text-primary);
		letter-spacing: 0.03em;
		overflow-wrap: anywhere;
	}

	.speed-badge {
		color: var(--accent-orange);
	}

	.route-strip,
	.integrity-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: center;
		gap: var(--space-sm);
	}

	.chunk-meta {
		color: var(--text-muted);
	}

	.resume-banner {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: var(--space-sm);
		padding: var(--space-md) var(--space-lg);
		border: 1px solid var(--accent-orange);
		border-radius: var(--rounded-lg);
		color: var(--accent-orange);
		text-align: center;
	}

	.file-summary {
		display: flex;
		flex-direction: column;
		align-items: center;
		text-align: center;
		gap: var(--space-sm);
		padding-bottom: var(--space-md);
		width: 100%;
		min-width: 0;
		max-width: 100%;
	}

	.file-name {
		width: 100%;
		max-width: 100%;
		min-width: 0;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
		overflow-wrap: anywhere;
		word-break: break-word;
	}

	.file-meta {
		color: var(--text-muted);
	}

	.pin-section {
		padding: var(--space-sm) 0 var(--space-md);
	}

	.nearby-quick {
		display: flex;
		flex-direction: column;
		align-items: center;
		text-align: center;
		gap: var(--space-sm);
		padding-bottom: var(--space-md);
	}

	.error-box {
		padding: var(--space-md) var(--space-lg);
		border: 1px solid var(--status-danger);
		border-radius: var(--rounded-lg);
		color: var(--status-danger);
		text-align: center;
		width: 100%;
		min-width: 0;
		overflow-wrap: anywhere;
	}

	.card-rows {
		display: flex;
		flex-direction: column;
		width: 100%;
		min-width: 0;
	}

	.mobile-tx-controls {
		width: 100%;
		padding-top: var(--space-sm);
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: var(--space-xs);
	}

	.cap-group {
		display: inline-flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 4px;
	}

	.cap-pill {
		border: 1px solid var(--border-hairline);
		border-radius: var(--rounded-full);
		background-color: var(--bg-canvas);
		color: var(--text-muted);
		padding: 3px 8px;
		font-family: var(--font-sans);
		font-size: 10px;
		font-weight: 500;
		cursor: pointer;
	}

	.cap-pill.is-active {
		background-color: var(--btn-primary-bg);
		border-color: var(--btn-primary-bg);
		color: var(--btn-primary-text);
	}

	.clipboard-editor {
		width: 100%;
		min-width: 0;
		padding: var(--space-md) var(--space-lg);
		border-radius: var(--rounded-md);
		font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
		font-size: 16px;
		line-height: 1.45;
		color: var(--text-primary);
		resize: vertical;
		outline: none;
		text-align: left;
	}

	.clipboard-btn-row {
		width: 100%;
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: var(--space-sm);
	}
</style>
