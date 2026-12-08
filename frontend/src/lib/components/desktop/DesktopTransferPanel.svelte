<script lang="ts">
	import EngineTelemetryDrawer from '#lib/components/shared/EngineTelemetryDrawer.svelte';
	import HairlineRow from '#lib/components/shared/HairlineRow.svelte';
	import PillButton from '#lib/components/shared/PillButton.svelte';
	import PinDisplay from '#lib/components/shared/PinDisplay.svelte';
	import ProgressBar from '#lib/components/shared/ProgressBar.svelte';
	import StatusDot from '#lib/components/shared/StatusDot.svelte';
	import { formatBytes, formatEta } from '#lib/components/shared/ui-context.ts';
	import {
		clearAndBurnTextRoom,
		pauseTransfer,
		resetAllState,
		resumeTransfer,
		setSpeedCap,
		updateLiveText
	} from '#lib/engine/relay.ts';
	import { nearbyStore } from '#lib/stores/nearby.svelte.ts';
	import { roomStore } from '#lib/stores/room.svelte.ts';
	import { transferStore, type SpeedCapMBps } from '#lib/stores/transfer.svelte.ts';

	let invitedPeerId = $state<string | null>(null);
	let clipboardCopied = $state(false);
	let textSyncTimer: ReturnType<typeof setTimeout> | null = null;

	const SPEED_OPTIONS: { v: SpeedCapMBps; label: string }[] = [
		{ v: 0, label: 'UNLIMITED' },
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

	const statusLabel = $derived.by(() => {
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
				return 'ALLOCATING 6-DIGIT ROOM';
			case 'waiting':
				return 'WAITING FOR RECEIVER';
			case 'connected':
				return 'PEER JOINED · NEGOTIATING ROUTE';
			case 'transferring':
				return `STREAMING VIA ${roomStore.activeRoute}`;
			case 'reconnecting':
				return 'RECONNECTING (30S GRACE)';
			case 'done':
				return 'TRANSFER COMPLETE';
			case 'error':
				if (roomStore.cancelledBy === 'receiver') return 'CANCELLED BY RECEIVER';
				if (roomStore.cancelledBy === 'sender') return 'CANCELLED BY SENDER';
				return 'TRANSFER INTERRUPTED';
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

<div class="transfer-grid">
	<!-- Left: Active Room PIN, QR & Shareable URL -->
	<section
		class="room-stage soft-stage hairline-border room-accent-card"
		class:is-done={roomStore.status === 'done'}
		class:is-error={roomStore.status === 'error'}
		aria-label="Active Room Details"
	>
		<div class="room-top hairline-bottom">
			<div class="file-meta">
				<span class="type-caption-sm kicker">OUTGOING ENCRYPTED STREAM</span>
				{#if roomStore.pqProtected || roomStore.swarmMode || roomStore.passwordProtected || (roomStore.status === 'done' && roomStore.roomType === 'file')}
					<div class="meta-badges">
						{#if roomStore.pqProtected}
							<span class="pill-badge accent-pill type-caption-sm">PQ-HYBRID · ML-KEM-768 + AES-256</span>
						{/if}
						{#if roomStore.swarmMode}
							<span class="pill-badge accent-pill type-caption-sm tabular-nums">
								<StatusDot tone={roomStore.swarmPeerCount > 0 ? 'ready' : 'signal'} />
								<span>SWARM · {roomStore.swarmPeerCount} {roomStore.swarmPeerCount === 1 ? 'PEER' : 'PEERS'}</span>
							</span>
						{/if}
						{#if roomStore.passwordProtected}
							<span class="pill-badge accent-pill type-caption-sm">PASSWORD LOCKED</span>
						{/if}
						{#if roomStore.status === 'done' && roomStore.roomType === 'file'}
							<span class="pill-badge type-caption-sm">
								<StatusDot tone={roomStore.integrityStatus === 'mismatch' ? 'alert' : 'ready'} />
								<span>{roomStore.integrityStatus === 'mismatch' ? 'MISMATCH · BLAKE3' : 'VERIFIED · BLAKE3'}</span>
							</span>
						{/if}
					</div>
				{/if}

				<h2 class="type-heading-lg file-title">
					{roomStore.roomType === 'text'
						? '2-WAY E2EE LIVE CLIPBOARD'
						: transferStore.fileName}
				</h2>
				<span class="type-caption-md tabular-nums file-size">
					{#if roomStore.roomType === 'text'}
						Real-time AES-GCM 256 scratchpad · 1 MB cap
					{:else}
						{formatBytes(transferStore.fileSize)}
						{transferStore.queueTotal > 1 ? ` · FILE ${transferStore.queueIndex || 1}/${transferStore.queueTotal}` : ''}
						{roomStore.isFolderZip ? ' · STREAMING ZIP' : ''}
					{/if}
				</span>
			</div>

			{#if roomStore.status === 'done' || roomStore.status === 'error'}
				<PillButton variant="primary" size="sm" onclick={() => void resetAllState()}>
					{#snippet leading()}
						<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
							<path d="M3 12A9 9 0 1 0 6 5.3L3 8" />
							<path d="M3 3V8H8" />
						</svg>
					{/snippet}
					NEW TRANSFER
				</PillButton>
			{:else}
				<PillButton variant="danger" size="sm" onclick={() => void resetAllState()}>
					CANCEL
				</PillButton>
			{/if}
		</div>

		{#if roomStore.status === 'reconnecting'}
			<div class="resume-banner flat-panel" role="status">
				<StatusDot tone="signal" />
				<span class="type-caption-md tabular-nums">
					CONNECTION INTERRUPTED — RESUMING FROM CHUNK #{roomStore.resumeFromChunk}...
				</span>
			</div>
		{/if}

		{#if roomStore.pin}
			<PinDisplay pin={roomStore.pin} shareUrl={roomStore.shareUrl} />
		{:else}
			<div class="allocating type-body-md">Generating 256-bit key and allocating PIN room…</div>
		{/if}

		{#if roomStore.roomType === 'text'}
			<div class="live-clipboard hairline-top">
				<div class="clipboard-head">
					<span class="type-caption-sm kicker">LIVE SHARED SCRATCHPAD (2-WAY E2EE)</span>
					<div class="clipboard-actions">
						<PillButton variant="outline" size="sm" onclick={() => void copyLiveText()}>
							{clipboardCopied ? 'COPIED' : 'COPY'}
						</PillButton>
						<PillButton variant="danger" size="sm" onclick={clearAndBurnTextRoom}>
							CLEAR &amp; BURN
						</PillButton>
					</div>
				</div>
				<textarea
					rows="5"
					class="clipboard-editor flat-panel hairline-border"
					value={roomStore.decryptedText}
					oninput={(e) => handleLiveTextEdit(e.currentTarget.value)}
					placeholder="Edits sync live with connected peer..."
				></textarea>
			</div>
		{/if}

		{#if roomStore.queueFiles.length > 0}
			<div class="queue-box hairline-top">
				<span class="type-caption-sm kicker tabular-nums">
					MULTI-FILE QUEUE ({roomStore.queueFiles.length})
				</span>
				<div class="queue-list">
					{#each roomStore.queueFiles as item (item.id)}
						<div class="queue-row flat-panel hairline-border">
							<span class="type-caption-md queue-name">{item.path}</span>
							<span class="type-caption-sm tabular-nums queue-status" class:is-done={item.status === 'done'}>
								{formatBytes(item.size)} · {item.status.toUpperCase()}
							</span>
						</div>
					{/each}
				</div>
			</div>
		{/if}

		{#if nearbyStore.peers.length > 0 && (roomStore.status === 'waiting' || roomStore.status === 'creating')}
			<div class="quick-nearby hairline-top">
				<span class="type-caption-sm kicker">1-CLICK INVITE NEARBY DEVICE</span>
				<div class="quick-peers">
					{#each nearbyStore.peers as peer (peer.peer_id)}
						<PillButton
							variant="outline"
							size="sm"
							onclick={() => sendNearbyInvite(peer.peer_id)}
						>
							{invitedPeerId === peer.peer_id ? `INVITED ${peer.device_name}` : `SEND TO ${peer.device_name}`}
						</PillButton>
					{/each}
				</div>
			</div>
		{/if}

		{#if roomStore.errorMessage}
			<div class="error-banner flat-panel" role="alert">
				<StatusDot tone="alert" />
				<span class="type-caption-md">{roomStore.errorMessage}</span>
			</div>
		{/if}
	</section>

	<!-- Right: Live Speed, Signal Orange Progress & Telemetry -->
	<aside class="telemetry-panel flat-panel hairline-border" aria-label="Live Transfer Telemetry">
		<div class="panel-header hairline-bottom">
			<div class="panel-title-group">
				<span class="type-caption-sm kicker">LIVE TELEMETRY</span>
				<div class="status-line">
					<StatusDot tone={statusTone} label={statusLabel} />
					<span class="type-caption-md status-text">{statusLabel}</span>
				</div>
			</div>
			{#if roomStore.roomType === 'file'}
				<span class="pill-badge accent-pill type-caption-sm tabular-nums">
					{transferStore.progressPercent.toFixed(0)}%
				</span>
			{/if}
		</div>

		{#if roomStore.roomType === 'file'}
			<div class="speed-block hairline-bottom">
				<span class="type-caption-sm kicker">THROUGHPUT</span>
				<div class="speed-readout tabular-nums">
					<span class="speed-number">{transferStore.speedMBps.toFixed(1)}</span>
					<span class="speed-unit">MB/S</span>
				</div>
				<div class="meter-row type-caption-sm tabular-nums">
					<span>PROGRESS</span>
					<span class="speed-accent">{transferStore.progressPercent.toFixed(1)}%</span>
				</div>
				<ProgressBar
					percent={transferStore.progressPercent}
					complete={roomStore.status === 'done'}
				/>

				{#if roomStore.status === 'transferring'}
					<div class="tx-controls">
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
		{/if}

		<div class="telemetry-rows">
			{#if roomStore.roomType === 'file'}
				<HairlineRow
					compact
					label="Transferred"
					value={`${formatBytes(transferStore.bytesTransferred)} / ${formatBytes(transferStore.fileSize)}`}
				/>
				<HairlineRow
					compact
					label="Estimated Time"
					value={formatEta(transferStore.etaSeconds)}
					valueTone={roomStore.status === 'transferring' ? 'signal' : 'ink'}
				/>
			{/if}
			<HairlineRow
				compact
				label="Encryption"
				value={roomStore.dtlsNativeActive
					? roomStore.passwordProtected
						? 'DTLS-NATIVE E2EE (PQ+PBKDF2)'
						: 'DTLS-NATIVE E2EE (PQ-BOUND)'
					: roomStore.pqDoubleLock && roomStore.activeRoute === 'LOCAL LAN'
						? 'PQ DOUBLE-LOCK (2x AES-GCM)'
						: roomStore.pqProtected
							? roomStore.passwordProtected
								? 'PQ ML-KEM-768 + PBKDF2'
								: 'PQ-HYBRID · ML-KEM-768'
							: roomStore.passwordProtected
								? 'AES-GCM + PBKDF2'
								: 'AES-GCM 256'}
				valueTone="signal"
			/>
			<HairlineRow
				compact
				label="Integrity"
				value={roomStore.blake3Digest
					? `BLAKE3 ${roomStore.blake3Digest.slice(0, 10)}…`
					: 'STREAMING BLAKE3'}
				valueTone={roomStore.integrityStatus === 'verified' ? 'success' : 'ink'}
			/>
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
	</aside>
</div>

<style>
	.transfer-grid {
		display: grid;
		grid-template-columns: minmax(0, 1.3fr) minmax(0, 0.7fr);
		gap: var(--space-xl);
		align-items: stretch;
		width: 100%;
		min-width: 0;
	}

	.room-stage {
		padding: var(--space-xl);
		height: 100%;
		width: 100%;
		min-width: 0;
		max-width: 100%;
		display: flex;
		flex-direction: column;
		gap: var(--space-xl);
	}

	.room-accent-card {
		border-top: 3px solid var(--accent-orange);
	}

	.room-accent-card.is-done {
		border-top-color: var(--status-success);
	}

	.room-accent-card.is-error {
		border-top-color: var(--status-danger);
	}

	.accent-pill {
		border-color: var(--accent-orange);
	}

	.room-top {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		justify-content: space-between;
		gap: var(--space-md);
		padding-bottom: var(--space-lg);
		min-width: 0;
		width: 100%;
	}

	.file-meta {
		display: flex;
		flex-direction: column;
		gap: 6px;
		flex: 1 1 220px;
		min-width: 0;
		max-width: 100%;
	}

	.meta-badges {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-sm);
		min-width: 0;
	}

	.file-title {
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

	.file-size {
		color: var(--text-muted);
		letter-spacing: 0.04em;
	}

	.kicker {
		color: var(--accent-orange);
		letter-spacing: 0.04em;
	}

	.resume-banner {
		display: flex;
		align-items: center;
		gap: var(--space-sm);
		padding: var(--space-md) var(--space-lg);
		border: 1px solid var(--accent-orange);
		border-radius: var(--rounded-lg);
		color: var(--accent-orange);
		min-width: 0;
		width: 100%;
		overflow-wrap: anywhere;
	}

	.quick-nearby {
		padding-top: var(--space-lg);
		display: flex;
		flex-direction: column;
		gap: var(--space-sm);
	}

	.quick-peers {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-sm);
	}

	.allocating {
		color: var(--text-secondary);
		padding: var(--space-xl) 0;
	}

	.error-banner {
		display: flex;
		align-items: center;
		gap: var(--space-sm);
		padding: var(--space-md) var(--space-lg);
		border: 1px solid var(--status-danger);
		border-radius: var(--rounded-lg);
		color: var(--status-danger);
		min-width: 0;
		width: 100%;
		overflow-wrap: anywhere;
	}

	.telemetry-panel {
		padding: var(--space-xl);
		height: 100%;
		width: 100%;
		min-width: 0;
		max-width: 100%;
		display: flex;
		flex-direction: column;
	}

	.panel-header {
		padding-bottom: var(--space-lg);
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: var(--space-sm);
		min-width: 0;
	}

	.speed-accent {
		color: var(--accent-orange);
	}

	.panel-title-group {
		display: flex;
		flex-direction: column;
		gap: 6px;
		min-width: 0;
	}

	.status-line {
		display: flex;
		align-items: center;
		gap: var(--space-sm);
		min-width: 0;
	}

	.status-text {
		color: var(--text-primary);
		overflow-wrap: anywhere;
	}

	.speed-block {
		padding: var(--space-lg) 0;
		display: flex;
		flex-direction: column;
		gap: var(--space-sm);
	}

	.speed-readout {
		display: flex;
		align-items: baseline;
		gap: var(--space-xs);
		color: var(--text-primary);
	}

	.speed-number {
		font-family: var(--font-display);
		font-size: 56px;
		line-height: 0.9;
	}

	.speed-unit {
		font-family: var(--font-display);
		font-size: 24px;
		color: var(--accent-orange);
	}

	.meter-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		color: var(--text-muted);
		padding-top: var(--space-xs);
	}

	.telemetry-rows {
		display: flex;
		flex-direction: column;
	}

	.live-clipboard,
	.queue-box {
		padding-top: var(--space-lg);
		display: flex;
		flex-direction: column;
		gap: var(--space-sm);
		min-width: 0;
		width: 100%;
	}

	.clipboard-head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
	}

	.clipboard-actions {
		display: flex;
		align-items: center;
		gap: var(--space-xs);
	}

	.clipboard-editor {
		width: 100%;
		padding: var(--space-md) var(--space-lg);
		border-radius: var(--rounded-md);
		font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
		font-size: 13px;
		line-height: 1.5;
		color: var(--text-primary);
		resize: vertical;
		outline: none;
	}

	.clipboard-editor:focus {
		border-color: var(--accent-orange);
	}

	.queue-list {
		display: flex;
		flex-direction: column;
		gap: 6px;
		max-height: 180px;
		overflow-y: auto;
		min-width: 0;
		width: 100%;
	}

	.queue-row {
		padding: 8px 16px;
		border-radius: var(--rounded-full);
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
		min-width: 0;
		width: 100%;
		max-width: 100%;
		overflow: hidden;
	}

	.queue-name {
		flex: 1 1 auto;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		color: var(--text-primary);
	}

	.queue-status {
		color: var(--text-muted);
		flex-shrink: 0;
	}

	.queue-status.is-done {
		color: var(--status-success);
	}

	.tx-controls {
		padding-top: var(--space-sm);
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-xs);
	}

	.cap-group {
		display: inline-flex;
		flex-wrap: wrap;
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

	@media (max-width: 1024px) {
		.transfer-grid {
			grid-template-columns: 1fr;
		}

		.room-stage,
		.telemetry-panel {
			height: auto;
		}
	}
</style>
