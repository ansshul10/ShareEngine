<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import EngineTelemetryDrawer from '#lib/components/shared/EngineTelemetryDrawer.svelte';
	import HairlineRow from '#lib/components/shared/HairlineRow.svelte';
	import PillButton from '#lib/components/shared/PillButton.svelte';
	import ProgressBar from '#lib/components/shared/ProgressBar.svelte';
	import StatusDot from '#lib/components/shared/StatusDot.svelte';
	import ToggleSwitch from '#lib/components/shared/ToggleSwitch.svelte';
	import {
		formatBytes,
		formatEta,
		getShareUiContext,
		parseReceiveTarget
	} from '#lib/components/shared/ui-context.ts';
	import {
		beginReceiverDownload,
		clearAndBurnTextRoom,
		connectReceiverSession,
		resetAllState,
		selectAllQueueFiles,
		setPqDoubleLock,
		stopRelaySession,
		toggleMobileKeepAlive,
		toggleQueueFileSelection,
		unlockReceiverWithPassword,
		updateLiveText
	} from '#lib/engine/relay.ts';
	import { supportsFileSystemAccess, supportsOpfsStaging } from '#lib/engine/saver.ts';
	import { roomStore } from '#lib/stores/room.svelte.ts';
	import { transferStore } from '#lib/stores/transfer.svelte.ts';
	import { viewport } from '#lib/stores/viewport.svelte.ts';

	const ui = getShareUiContext();
	const pin = $derived(page.params.pin ?? '');

	let manualKeyInput = $state('');
	let passwordInput = $state('');
	let passwordError = $state('');
	let unlocking = $state(false);
	let missingKey = $state(false);
	let downloadBusy = $state(false);
	let localError = $state('');
	let textCopied = $state(false);
	let showPreview = $state(true);
	let clipboardTimer: ReturnType<typeof setTimeout> | null = null;

	function handleLiveTextInput(nextVal: string) {
		roomStore.decryptedText = nextVal;
		if (clipboardTimer) clearTimeout(clipboardTimer);
		clipboardTimer = setTimeout(() => {
			void updateLiveText(nextVal);
		}, 250);
	}

	async function handleKeepAliveToggle() {
		ui.keepAliveEnabled = await toggleMobileKeepAlive(!ui.keepAliveEnabled);
	}

	function extractHashKey(): string {
		if (typeof window === 'undefined') return '';
		return window.location.hash.replace(/^#/, '').trim();
	}

	$effect(() => {
		const currentPin = pin;
		const hashKey = extractHashKey();

		if (!hashKey) {
			missingKey = true;
			return;
		}

		missingKey = false;
		void connectReceiverSession(currentPin, hashKey, ui.stealthMode);

		return () => {
			void stopRelaySession();
		};
	});

	function submitManualKey(event: SubmitEvent) {
		event.preventDefault();
		const trimmed = manualKeyInput.trim();
		if (!trimmed) return;

		const parsedUrl = parseReceiveTarget(trimmed);
		const key = parsedUrl?.hashKey || trimmed.replace(/^#/, '');
		if (!key) {
			localError = 'Paste the decryption #key or complete share link.';
			return;
		}
		localError = '';
		window.location.hash = key;
		missingKey = false;
		void connectReceiverSession(pin, key, ui.stealthMode);
	}

	async function submitPasswordUnlock(event: SubmitEvent) {
		event.preventDefault();
		if (unlocking) return;
		unlocking = true;
		passwordError = '';
		try {
			await unlockReceiverWithPassword(passwordInput);
		} catch (err) {
			passwordError = err instanceof Error ? err.message : 'INVALID PASSWORD';
		} finally {
			unlocking = false;
		}
	}

	function toggleReceiverStealth() {
		ui.stealthMode = !ui.stealthMode;
		roomStore.stealthMode = ui.stealthMode;
		roomStore.activeRoute = ui.stealthMode ? 'STEALTH RELAY' : 'P2P DIRECT';
	}

	function toggleReceiverDoubleLock() {
		ui.pqDoubleLock = !ui.pqDoubleLock;
		setPqDoubleLock(ui.pqDoubleLock);
	}

	async function handleDownloadClick() {
		if (downloadBusy) return;
		downloadBusy = true;
		localError = '';
		try {
			await beginReceiverDownload();
		} catch (err) {
			const e = err as Error;
			if (e.name !== 'AbortError') {
				localError = e.message || 'Could not start file download.';
			}
		} finally {
			downloadBusy = false;
		}
	}

	async function copyDecryptedText() {
		if (!roomStore.decryptedText) return;
		try {
			await navigator.clipboard.writeText(roomStore.decryptedText);
			textCopied = true;
			setTimeout(() => (textCopied = false), 2000);
		} catch {
			textCopied = false;
		}
	}

	async function handleReturnHome() {
		await resetAllState();
		void goto('/');
	}

	const formattedPin = $derived(
		pin.length === 6 ? `${pin.slice(0, 3)} — ${pin.slice(3, 6)}` : pin
	);

	const statusText = $derived.by(() => {
		if (roomStore.passwordProtected && !roomStore.passwordUnlocked) {
			return 'PASSWORD REQUIRED';
		}
		if (roomStore.roomType === 'text') {
			return roomStore.status === 'done'
				? 'TEXT BURNED & WIPED'
				: roomStore.status === 'connected'
					? '2-WAY CLIPBOARD LIVE'
					: 'CONNECTING TO CLIPBOARD';
		}
		if (transferStore.isPaused && roomStore.status === 'transferring') {
			return 'PAUSED BY SENDER';
		}
		switch (roomStore.status) {
			case 'creating':
			case 'waiting':
				return 'CONNECTING TO SENDER';
			case 'connected':
				return 'READY TO DOWNLOAD';
			case 'transferring':
				return `DECRYPTING (${roomStore.activeRoute})`;
			case 'reconnecting':
				return 'RECONNECTING (30S GRACE)';
			case 'done':
				return 'DECRYPTED & SAVED';
			case 'error':
				if (roomStore.cancelledBy === 'sender') return 'CANCELLED BY SENDER';
				if (roomStore.cancelledBy === 'receiver') return 'CANCELLED BY RECEIVER';
				return 'CONNECTION ERROR';
			default:
				return 'INITIALIZING';
		}
	});

	const statusTone = $derived(
		roomStore.status === 'done'
			? roomStore.integrityStatus === 'mismatch'
				? 'alert'
				: 'ready'
			: roomStore.status === 'error'
				? 'alert'
				: 'signal'
	);

	const saverLabel = $derived.by(() => {
		if (transferStore.saverMode === 'fs-access') return 'FILE SYSTEM API';
		if (transferStore.saverMode === 'opfs-staging') return 'OPFS ZERO-RAM';
		if (transferStore.saverMode === 'sw-stream') return 'SERVICE WORKER STREAM';
		if (transferStore.saverMode === 'blob-fallback') return 'BLOB FALLBACK';
		if (supportsFileSystemAccess()) return 'READY (FS API)';
		if (supportsOpfsStaging()) return 'READY (OPFS ZERO-RAM)';
		if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
			return 'READY (SW STREAM)';
		}
		return 'READY (BLOB)';
	});

	const downloadCtaLabel = $derived.by(() => {
		if (roomStore.queueFiles.length === 0) return 'DOWNLOAD FILE';
		if (roomStore.selectedFileIds.length === roomStore.queueFiles.length) {
			return `DOWNLOAD ALL (${roomStore.queueFiles.length})`;
		}
		return `DOWNLOAD SELECTED (${roomStore.selectedFileIds.length})`;
	});
</script>

<div class="receiver-page" class:is-mobile={viewport.isMobile}>
	<section class="receiver-hero hairline-bottom">
		<div class="hero-top">
			<span class="pill-badge room-pin-badge type-caption-sm tabular-nums">
				<StatusDot tone={statusTone} />
				<span>ROOM</span>
				{#if pin.length === 6}
					<span>{pin.slice(0, 3)}</span>
					<span class="pin-dash" aria-hidden="true">—</span>
					<span>{pin.slice(3, 6)}</span>
				{:else}
					<span>{formattedPin}</span>
				{/if}
			</span>
			{#if roomStore.pqProtected}
				<span class="pill-badge room-pin-badge type-caption-sm">
					PQ-HYBRID · ML-KEM-768
				</span>
			{/if}
			{#if roomStore.swarmMode}
				<span class="pill-badge type-caption-sm tabular-nums">
					SWARM · {roomStore.swarmPeerCount} PEERS
				</span>
			{/if}
			{#if roomStore.burnAfterRead}
				<span class="burn-badge type-caption-sm">BURN AFTER READ ARMED</span>
			{/if}
			{#if roomStore.status === 'done' && roomStore.roomType === 'file'}
				<span class="pill-badge type-caption-sm">
					<StatusDot tone={roomStore.integrityStatus === 'mismatch' ? 'alert' : 'ready'} />
					<span>{roomStore.integrityStatus === 'mismatch' ? 'MISMATCH · BLAKE3' : 'VERIFIED · BLAKE3'}</span>
				</span>
			{/if}
		</div>

		<h1 class={viewport.isMobile ? 'type-display-compact' : 'type-display'}>
			{#if roomStore.roomType === 'text'}
				TEXT SYNC
			{:else if roomStore.status === 'done'}
				FILE SAVED
			{:else}
				RECEIVE FILE
			{/if}
		</h1>
	</section>

	{#if missingKey}
		<form class="key-panel soft-stage hairline-border" onsubmit={submitManualKey}>
			<span class="type-caption-sm muted-kicker">E2EE KEY ISOLATION</span>
			<h2 class="type-heading-lg">PASTE DECRYPTION KEY OR FULL SHARE LINK</h2>
			<p class="type-body-md body-copy">
				Decryption keys never touch our Rust server. Paste the full share link or URL #hash key
				from the sender to unlock room <strong class="tabular-nums">{formattedPin}</strong>.
			</p>
			<input
				id="manual-hash-input"
				name="manualKeyOrUrl"
				type="text"
				placeholder="Paste share URL or #key"
				class="pill-input"
				bind:value={manualKeyInput}
				oninput={() => (localError = '')}
			/>
			{#if localError}
				<span class="type-caption-sm error-text">{localError}</span>
			{/if}
			<div class="actions-row">
				<PillButton type="submit" variant="primary" fullWidth={viewport.isMobile}>
					{#snippet leading()}
						<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
							<rect x="4" y="11" width="16" height="9" />
							<path d="M8 11V7A4 4 0 0 1 16 7" />
						</svg>
					{/snippet}
					UNLOCK &amp; CONNECT
				</PillButton>
				<PillButton variant="outline" fullWidth={viewport.isMobile} onclick={handleReturnHome}>
					BACK HOME
				</PillButton>
			</div>
		</form>
	{:else if roomStore.passwordProtected && !roomStore.passwordUnlocked}
		<!-- PASSWORD UNLOCK PROMPT -->
		<form class="key-panel soft-stage hairline-border" onsubmit={(e) => void submitPasswordUnlock(e)}>
			<span class="type-caption-sm muted-kicker">PBKDF2-SHA256 LAYERED PROTECTION</span>
			<h2 class="type-heading-lg">ENTER ROOM PASSWORD</h2>
			<p class="type-body-md body-copy">
				This {roomStore.roomType === 'text' ? 'encrypted note' : 'file transfer'} requires the sender's custom password in addition to the URL #hash key.
			</p>
			<input
				id="unlock-room-password"
				name="unlockPassword"
				type="password"
				placeholder="Enter password to unlock"
				class="pill-input"
				bind:value={passwordInput}
				oninput={() => (passwordError = '')}
				aria-label="Room Password"
			/>
			{#if passwordError}
				<div class="error-box flat-panel" role="alert">
					<StatusDot tone="alert" />
					<span class="type-caption-md">{passwordError}</span>
				</div>
			{/if}
			<div class="actions-row">
				<PillButton
					type="submit"
					variant="primary"
					disabled={unlocking}
					fullWidth={viewport.isMobile}
				>
					{#snippet leading()}
						<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
							<rect x="4" y="11" width="16" height="9" />
							<path d="M8 11V7A4 4 0 0 1 16 7" />
						</svg>
					{/snippet}
					{unlocking ? 'VERIFYING...' : 'UNLOCK ROOM'}
				</PillButton>
				<PillButton variant="outline" fullWidth={viewport.isMobile} onclick={handleReturnHome}>
					CANCEL
				</PillButton>
			</div>
		</form>
	{:else if roomStore.roomType === 'text'}
		<!-- 2-WAY LIVE E2EE CLIPBOARD RECEIVER VIEW -->
		<section class="key-panel soft-stage hairline-border" aria-label="2-Way Encrypted Clipboard">
			<div class="text-rx-head">
				<span class="type-caption-sm muted-kicker">2-WAY ENCRYPTED CLIPBOARD</span>
				<span class="pill-badge type-caption-sm">
					<StatusDot tone={roomStore.status === 'done' ? 'alert' : 'ready'} />
					<span>{roomStore.status === 'done' ? 'BURNED' : 'AES-GCM 256 · LIVE SYNC'}</span>
				</span>
			</div>
			{#if roomStore.status === 'connected' || roomStore.status === 'waiting'}
				<textarea
					rows="6"
					class="clipboard-editor flat-panel hairline-border"
					value={roomStore.decryptedText}
					oninput={(e) => handleLiveTextInput(e.currentTarget.value)}
					placeholder="Edit note here — changes sync bidirectionally in real time..."
				></textarea>
				<div class="actions-row">
					<PillButton variant="primary" fullWidth={viewport.isMobile} onclick={copyDecryptedText}>
						{#snippet leading()}
							<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
								<rect x="9" y="9" width="11" height="11" />
								<path d="M5 15H4V4H15V5" />
							</svg>
						{/snippet}
						{textCopied ? 'COPIED TO CLIPBOARD' : 'COPY TEXT'}
					</PillButton>
					<PillButton variant="danger" fullWidth={viewport.isMobile} onclick={clearAndBurnTextRoom}>
						CLEAR &amp; BURN
					</PillButton>
					<PillButton variant="outline" fullWidth={viewport.isMobile} onclick={handleReturnHome}>
						DONE
					</PillButton>
				</div>
			{:else if roomStore.status === 'done'}
				<p class="type-body-md body-copy">
					This encrypted clipboard room has been wiped and permanently destroyed.
				</p>
				<PillButton variant="primary" fullWidth={viewport.isMobile} onclick={handleReturnHome}>
					BACK HOME
				</PillButton>
			{:else if roomStore.errorMessage}
				<div class="error-box flat-panel" role="alert">
					<StatusDot tone="alert" />
					<span class="type-caption-md">{roomStore.errorMessage}</span>
				</div>
				<PillButton variant="primary" onclick={handleReturnHome}>BACK HOME</PillButton>
			{:else}
				<p class="type-body-md body-copy">Connecting and decrypting note…</p>
			{/if}
		</section>
	{:else if viewport.isMobile}
		<!-- DEDICATED MOBILE RECEIVER VIEW -->
		<section
			class="mobile-rx-card soft-stage hairline-border rx-accent-card"
			class:is-done={roomStore.status === 'done'}
			class:is-error={roomStore.status === 'error'}
		>
			<div class="rx-status hairline-bottom">
				<div class="status-inline">
					<StatusDot tone={statusTone} />
					<span class="type-caption-sm">{statusText}</span>
				</div>
				<span class="type-caption-sm tabular-nums speed-accent">
					{transferStore.speedMBps.toFixed(1)} MB/S
				</span>
			</div>

			{#if roomStore.status === 'reconnecting'}
				<div class="resume-banner" role="status">
					<StatusDot tone="signal" />
					<span class="type-caption-sm tabular-nums">
						CONNECTION INTERRUPTED — RESUMING FROM CHUNK #{roomStore.resumeFromChunk}...
					</span>
				</div>
			{/if}

			{#if transferStore.fileName}
				<div class="rx-file hairline-bottom">
					<span class="type-caption-sm muted-kicker">INCOMING ENCRYPTED STREAM</span>
					<h2 class="type-heading-lg file-name">{transferStore.fileName}</h2>
					<span class="type-caption-md tabular-nums file-size-meta">
						{formatBytes(transferStore.fileSize)}
						{roomStore.isFolderZip ? ' · FOLDER ZIP' : ''}
					</span>
				</div>
			{:else if roomStore.status !== 'error'}
				<div class="rx-waiting-box flat-panel hairline-border">
					<StatusDot tone="signal" />
					<p class="type-body-md body-copy">Waiting for sender file metadata…</p>
				</div>
			{/if}

			{#if roomStore.status === 'connected'}
				<HairlineRow compact label="Hide My IP (Stealth)">
					{#snippet right()}
						<ToggleSwitch
							checked={ui.stealthMode}
							label="Hide My IP (Stealth)"
							tone="signal"
							ontoggle={toggleReceiverStealth}
						/>
					{/snippet}
				</HairlineRow>
				<HairlineRow compact label="Keep Alive in Background">
					{#snippet right()}
						<ToggleSwitch
							checked={ui.keepAliveEnabled}
							label="Keep Alive in Background"
							tone="signal"
							ontoggle={() => void handleKeepAliveToggle()}
						/>
					{/snippet}
				</HairlineRow>
				<HairlineRow compact label="PQ Double-Lock" sublabel={ui.pqDoubleLock ? '2x AES-GCM Active' : 'DTLS-NATIVE E2EE (PQ-BOUND)'}>
					{#snippet right()}
						<ToggleSwitch
							checked={ui.pqDoubleLock}
							label="PQ Double-Lock"
							tone="signal"
							ontoggle={toggleReceiverDoubleLock}
						/>
					{/snippet}
				</HairlineRow>
			{/if}

			{#if roomStore.queueFiles.length > 0}
				<div class="queue-box">
					<div class="queue-head">
						<span class="type-caption-sm muted-kicker tabular-nums">
							FILES IN QUEUE ({roomStore.selectedFileIds.length}/{roomStore.queueFiles.length})
						</span>
						{#if roomStore.status === 'connected'}
							<button type="button" class="filter-chip" onclick={selectAllQueueFiles}>
								SELECT ALL
							</button>
						{/if}
					</div>
					<div class="queue-list">
						{#each roomStore.queueFiles as fileItem (fileItem.id)}
							<label class="queue-row flat-panel hairline-border">
								<span class="queue-check-wrap">
									<input
										id={`mobile-queue-file-${fileItem.id}`}
										name={`queueFile-${fileItem.id}`}
										type="checkbox"
										checked={roomStore.selectedFileIds.includes(fileItem.id)}
										disabled={roomStore.status !== 'connected'}
										onchange={() => toggleQueueFileSelection(fileItem.id)}
									/>
									<span class="type-caption-md queue-name">{fileItem.name}</span>
								</span>
								<span class="type-caption-sm tabular-nums queue-size">
									{formatBytes(fileItem.size)} · {fileItem.status.toUpperCase()}
								</span>
							</label>
						{/each}
					</div>
				</div>
			{/if}

			{#if transferStore.memoryWarning}
				<div class="warn-box" role="status">
					<span class="type-caption-sm">
						Browser lacks File System Access and Service Worker streaming; file (&gt;500 MB) buffers in RAM.
					</span>
				</div>
			{/if}

			{#if roomStore.status === 'transferring' || roomStore.status === 'reconnecting' || roomStore.status === 'done'}
				<div class="progress-block">
					<div class="meter-row type-caption-sm tabular-nums">
						<span>{formatBytes(transferStore.bytesTransferred)} / {formatBytes(transferStore.fileSize)}</span>
						<span class="speed-accent">{transferStore.progressPercent.toFixed(1)}%</span>
					</div>
					<ProgressBar
						percent={transferStore.progressPercent}
						complete={roomStore.status === 'done'}
					/>
				</div>
			{/if}

			{#if transferStore.fileName}
				<div class="rx-rows">
					<HairlineRow
						compact
						label="ETA"
						value={formatEta(transferStore.etaSeconds)}
						valueTone={roomStore.status === 'transferring' ? 'signal' : 'ink'}
					/>
					<HairlineRow
						compact
						label="Integrity"
						value={roomStore.integrityStatus === 'verified'
							? `VERIFIED (${roomStore.blake3Digest.slice(0, 8)}…)`
							: roomStore.integrityStatus === 'mismatch'
								? 'MISMATCH'
								: 'BLAKE3 STREAMING'}
						valueTone={roomStore.integrityStatus === 'verified'
							? 'success'
							: roomStore.integrityStatus === 'mismatch'
								? 'alert'
								: 'ink'}
					/>
					<HairlineRow compact label="Disk Saver" value={saverLabel} />
				</div>
				<EngineTelemetryDrawer />
			{/if}

			{#if transferStore.previewUrl && !transferStore.previewUnsupported}
				<div class="preview-shell flat-panel hairline-border">
					<div class="preview-bar">
						<span class="type-caption-sm muted-kicker">LIVE MEDIA PREVIEW</span>
						<button
							type="button"
							class="filter-chip"
							onclick={() => (showPreview = !showPreview)}
						>
							{showPreview ? 'HIDE' : 'SHOW'}
						</button>
					</div>
					{#if showPreview}
						{#if transferStore.previewKind === 'video'}
							<!-- svelte-ignore a11y_media_has_caption -->
							<video class="media-player" controls src={transferStore.previewUrl}></video>
						{:else if transferStore.previewKind === 'audio'}
							<audio class="audio-player" controls src={transferStore.previewUrl}></audio>
						{/if}
					{/if}
				</div>
			{/if}

			{#if roomStore.errorMessage || localError}
				<div class="error-box flat-panel" role="alert">
					<span class="type-caption-sm">{roomStore.errorMessage || localError}</span>
				</div>
			{/if}

			<div class="mobile-rx-actions">
				{#if roomStore.status === 'connected'}
					<PillButton
						variant="primary"
						fullWidth
						disabled={downloadBusy || (roomStore.queueFiles.length > 0 && roomStore.selectedFileIds.length === 0)}
						onclick={handleDownloadClick}
					>
						{#snippet leading()}
							<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
								<path d="M12 4V16M12 16L7 11M12 16L17 11" />
								<path d="M4 17V20H20V17" />
							</svg>
						{/snippet}
						{downloadCtaLabel}
					</PillButton>
				{:else if roomStore.status === 'done' || roomStore.status === 'error'}
					<PillButton variant="primary" fullWidth onclick={handleReturnHome}>
						{#snippet leading()}
							<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
								<path d="M3 12A9 9 0 1 0 6 5.3L3 8" />
								<path d="M3 3V8H8" />
							</svg>
						{/snippet}
						BACK TO HOME
					</PillButton>
				{:else}
					<PillButton variant="outline" fullWidth onclick={handleReturnHome}>
						CANCEL
					</PillButton>
				{/if}
			</div>
		</section>
	{:else}
		<!-- DEDICATED DESKTOP RECEIVER VIEW -->
		<div class="desktop-rx-grid">
			<section
				class="rx-stage soft-stage hairline-border rx-accent-card"
				class:is-done={roomStore.status === 'done'}
				class:is-error={roomStore.status === 'error'}
			>
				<div class="rx-stage-inner">
					<div class="rx-stage-head">
						<span class="type-caption-sm muted-kicker">INCOMING ENCRYPTED STREAM</span>
						{#if roomStore.isFolderZip}
							<span class="pill-badge room-pin-badge type-caption-sm">ON-THE-FLY ZIP</span>
						{/if}
					</div>

					{#if transferStore.fileName}
						<h2 class="type-heading-xl file-name">{transferStore.fileName}</h2>
						<div class="rx-file-specs tabular-nums">
							<span class="pill-badge type-caption-sm">{formatBytes(transferStore.fileSize)}</span>
							<span class="pill-badge type-caption-sm">{saverLabel}</span>
						</div>
					{:else if roomStore.status === 'error'}
						<h2 class="type-heading-xl">
							{roomStore.cancelledBy ? 'TRANSFER CANCELLED' : 'UNABLE TO JOIN ROOM'}
						</h2>
					{:else}
						<h2 class="type-heading-xl">WAITING FOR SENDER METADATA…</h2>
						<p class="type-body-md body-copy">
							End-to-end encrypted channel established. File details appear automatically once the sender begins streaming.
						</p>
					{/if}

					{#if roomStore.status === 'reconnecting'}
						<div class="resume-banner flat-panel" role="status">
							<StatusDot tone="signal" />
							<span class="type-caption-md tabular-nums">
								CONNECTION INTERRUPTED — RESUMING FROM CHUNK #{roomStore.resumeFromChunk}...
							</span>
						</div>
					{/if}

					{#if transferStore.previewUrl && !transferStore.previewUnsupported}
						<div class="preview-shell flat-panel hairline-border">
							<div class="preview-bar">
								<span class="type-caption-sm muted-kicker">LIVE MEDIA PREVIEW</span>
								<button
									type="button"
									class="filter-chip"
									onclick={() => (showPreview = !showPreview)}
								>
									{showPreview ? 'HIDE PREVIEW' : 'SHOW PREVIEW'}
								</button>
							</div>
							{#if showPreview}
								{#if transferStore.previewKind === 'video'}
									<!-- svelte-ignore a11y_media_has_caption -->
									<video class="media-player" controls src={transferStore.previewUrl}></video>
								{:else if transferStore.previewKind === 'audio'}
									<audio class="audio-player" controls src={transferStore.previewUrl}></audio>
								{/if}
							{/if}
						</div>
					{/if}

					{#if transferStore.memoryWarning}
						<div class="warn-box flat-panel" role="status">
							<span class="type-caption-sm">
								Heads up: this browser does not support File System Access or Service Worker streaming. Files above
								500 MB buffer in browser memory before saving.
							</span>
						</div>
					{/if}

					{#if roomStore.errorMessage || localError}
						<div class="error-box flat-panel" role="alert">
							<StatusDot tone="alert" />
							<span class="type-caption-md">{roomStore.errorMessage || localError}</span>
						</div>
					{/if}

					{#if roomStore.queueFiles.length > 0}
						<div class="queue-box">
							<div class="queue-head">
								<span class="type-caption-sm muted-kicker tabular-nums">
									MULTI-FILE QUEUE ({roomStore.selectedFileIds.length}/{roomStore.queueFiles.length} SELECTED)
								</span>
								{#if roomStore.status === 'connected'}
									<button type="button" class="filter-chip" onclick={selectAllQueueFiles}>
										SELECT ALL
									</button>
								{/if}
							</div>
							<div class="queue-list">
								{#each roomStore.queueFiles as fileItem (fileItem.id)}
									<label class="queue-row flat-panel hairline-border">
										<span class="queue-check-wrap">
											<input
												id={`desktop-queue-file-${fileItem.id}`}
												name={`queueFile-${fileItem.id}`}
												type="checkbox"
												checked={roomStore.selectedFileIds.includes(fileItem.id)}
												disabled={roomStore.status !== 'connected'}
												onchange={() => toggleQueueFileSelection(fileItem.id)}
											/>
											<span class="type-caption-md queue-name">{fileItem.path}</span>
										</span>
										<span class="type-caption-sm tabular-nums queue-size">
											{formatBytes(fileItem.size)} · {fileItem.status.toUpperCase()}
										</span>
									</label>
								{/each}
							</div>
						</div>
					{/if}

					<div class="actions-row">
						{#if roomStore.status === 'connected'}
							<div style="width: 100%; margin-bottom: var(--space-sm);">
								<HairlineRow compact label="PQ Double-Lock" sublabel={ui.pqDoubleLock ? 'PQ DOUBLE-LOCK (2x AES-GCM)' : 'Off · DTLS-NATIVE E2EE (PQ-BOUND) on LAN'}>
									{#snippet right()}
										<ToggleSwitch
											checked={ui.pqDoubleLock}
											label="PQ Double-Lock"
											tone="signal"
											ontoggle={toggleReceiverDoubleLock}
										/>
									{/snippet}
								</HairlineRow>
							</div>
							<PillButton
								variant="primary"
								disabled={downloadBusy || (roomStore.queueFiles.length > 0 && roomStore.selectedFileIds.length === 0)}
								onclick={handleDownloadClick}
							>
								{#snippet leading()}
									<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
										<path d="M12 4V16M12 16L7 11M12 16L17 11" />
										<path d="M4 17V20H20V17" />
									</svg>
								{/snippet}
								{downloadCtaLabel}
							</PillButton>
						{:else if roomStore.status === 'done' || roomStore.status === 'error'}
							<PillButton variant="primary" onclick={handleReturnHome}>
								{#snippet leading()}
									<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
										<path d="M3 12A9 9 0 1 0 6 5.3L3 8" />
										<path d="M3 3V8H8" />
									</svg>
								{/snippet}
								START NEW TRANSFER
							</PillButton>
						{:else}
							<PillButton variant="danger" onclick={handleReturnHome}>
								CANCEL
							</PillButton>
						{/if}
					</div>
				</div>
			</section>

			<aside class="rx-telemetry flat-panel hairline-border">
				<div class="rx-status hairline-bottom">
					<div class="status-inline">
						<StatusDot tone={statusTone} />
						<span class="type-caption-md">{statusText}</span>
					</div>
					<span class="pill-badge room-pin-badge type-caption-sm tabular-nums">
						{transferStore.progressPercent.toFixed(0)}%
					</span>
				</div>

				<div class="speed-block hairline-bottom">
					<span class="type-caption-sm muted-kicker">DECRYPT &amp; WRITE SPEED</span>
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
				</div>

				<div class="rx-rows">
					<HairlineRow
						compact
						label="Received"
						value={`${formatBytes(transferStore.bytesTransferred)} / ${formatBytes(transferStore.fileSize)}`}
					/>
					<HairlineRow
						compact
						label="ETA"
						value={formatEta(transferStore.etaSeconds)}
						valueTone={roomStore.status === 'transferring' ? 'signal' : 'ink'}
					/>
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
						value={roomStore.integrityStatus === 'verified'
							? `VERIFIED (${roomStore.blake3Digest.slice(0, 8)}…)`
							: roomStore.integrityStatus === 'mismatch'
								? 'MISMATCH'
								: 'BLAKE3 STREAMING'}
						valueTone={roomStore.integrityStatus === 'verified'
							? 'success'
							: roomStore.integrityStatus === 'mismatch'
								? 'alert'
								: 'ink'}
					/>
					<HairlineRow compact label="Disk Saver" value={saverLabel} />
				</div>
				<EngineTelemetryDrawer />
			</aside>
		</div>
	{/if}
</div>

<style>
	.receiver-page {
		display: flex;
		flex-direction: column;
		gap: var(--space-section);
		width: 100%;
		min-width: 0;
		max-width: 100%;
	}

	.receiver-page.is-mobile {
		gap: var(--space-xl);
	}

	.receiver-page.is-mobile .receiver-hero {
		align-items: center;
		text-align: center;
	}

	.receiver-page.is-mobile .hero-top {
		justify-content: center;
	}

	.receiver-page.is-mobile .key-panel {
		padding: var(--space-xl);
		align-items: center;
		text-align: center;
	}

	.receiver-page.is-mobile .rx-rows {
		width: 100%;
		text-align: left;
	}

	.receiver-page.is-mobile .text-rx-head {
		width: 100%;
	}

	.receiver-page.is-mobile .rx-file {
		align-items: center;
		text-align: center;
	}

	.receiver-page.is-mobile .body-copy {
		text-align: center;
	}

	.receiver-page.is-mobile .actions-row,
	.receiver-page.is-mobile .error-box {
		justify-content: center;
		text-align: center;
	}

	.receiver-hero {
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
		padding-bottom: var(--space-xl);
	}

	.hero-top {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-sm);
	}

	.burn-badge {
		padding: 4px 12px;
		border-radius: var(--rounded-lg);
		border: 1px solid var(--status-danger);
		color: var(--status-danger);
	}

	.key-panel {
		padding: var(--space-section);
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
		width: 100%;
		min-width: 0;
		max-width: 720px;
		border-top: 3px solid var(--accent-orange);
	}

	.room-pin-badge {
		border-color: var(--accent-orange);
	}

	.pin-dash {
		color: var(--accent-orange);
	}

	.rx-accent-card {
		border-top: 3px solid var(--accent-orange);
	}

	.rx-accent-card.is-done {
		border-top-color: var(--status-success);
	}

	.rx-accent-card.is-error {
		border-top-color: var(--status-danger);
	}

	.rx-stage-head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
		width: 100%;
	}

	.rx-waiting-box {
		width: 100%;
		padding: var(--space-lg) var(--space-xl);
		border-radius: var(--rounded-lg);
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: var(--space-sm);
	}

	.rx-rows {
		display: flex;
		flex-direction: column;
	}

	.text-rx-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-md);
	}

	.desktop-rx-grid {
		display: grid;
		grid-template-columns: minmax(0, 1.3fr) minmax(0, 0.7fr);
		gap: var(--space-xl);
		align-items: stretch;
		width: 100%;
		min-width: 0;
	}

	.rx-stage {
		padding: var(--space-section);
		min-height: 380px;
		height: 100%;
		width: 100%;
		min-width: 0;
		max-width: 100%;
		display: flex;
		align-items: center;
	}

	.rx-stage-inner {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: var(--space-lg);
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

	.rx-file-specs {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-sm);
		color: var(--text-secondary);
	}

	.preview-shell {
		width: 100%;
		padding: var(--space-md) var(--space-lg);
		border-radius: var(--rounded-md);
		display: flex;
		flex-direction: column;
		gap: var(--space-sm);
	}

	.preview-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
	}

	.media-player {
		width: 100%;
		max-height: 280px;
		background-color: var(--bg-surface);
		border: 1px solid var(--border-hairline);
		border-radius: 14px;
	}

	.audio-player {
		width: 100%;
	}

	.actions-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-md);
		padding-top: var(--space-sm);
		width: 100%;
	}

	.resume-banner {
		display: flex;
		align-items: center;
		gap: var(--space-sm);
		padding: var(--space-md) var(--space-lg);
		border: 1px solid var(--accent-orange);
		border-radius: var(--rounded-lg);
		color: var(--accent-orange);
		width: 100%;
		min-width: 0;
		overflow-wrap: anywhere;
	}

	.rx-telemetry,
	.mobile-rx-card {
		padding: var(--space-xl);
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
		width: 100%;
		min-width: 0;
		max-width: 100%;
	}

	.rx-telemetry {
		height: 100%;
		min-height: 380px;
	}

	.rx-status {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
		padding-bottom: var(--space-md);
		min-width: 0;
	}

	.status-inline {
		display: inline-flex;
		align-items: center;
		gap: var(--space-sm);
		min-width: 0;
		overflow-wrap: anywhere;
	}

	.speed-accent {
		color: var(--accent-orange);
	}

	.speed-block {
		padding-bottom: var(--space-lg);
		display: flex;
		flex-direction: column;
		gap: var(--space-sm);
	}

	.speed-readout {
		display: flex;
		align-items: baseline;
		gap: var(--space-xs);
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
	}

	.rx-file {
		padding-bottom: var(--space-md);
		display: flex;
		flex-direction: column;
		gap: 4px;
		width: 100%;
		min-width: 0;
		max-width: 100%;
	}

	.progress-block {
		display: flex;
		flex-direction: column;
		gap: var(--space-sm);
	}

	.mobile-rx-actions {
		padding-top: var(--space-sm);
	}

	.warn-box {
		padding: var(--space-md) var(--space-lg);
		border: 1px solid var(--accent-orange);
		border-radius: var(--rounded-lg);
		color: var(--text-primary);
	}

	.error-box {
		display: flex;
		align-items: center;
		gap: var(--space-sm);
		padding: var(--space-md) var(--space-lg);
		border: 1px solid var(--status-danger);
		border-radius: var(--rounded-lg);
		color: var(--status-danger);
		width: 100%;
		min-width: 0;
		overflow-wrap: anywhere;
	}

	.error-text {
		color: var(--status-danger);
	}

	.muted-kicker {
		color: var(--accent-orange);
		letter-spacing: 0.04em;
	}

	.file-size-meta {
		color: var(--text-muted);
	}

	.body-copy {
		margin: 0;
		color: var(--text-secondary);
	}

	@media (max-width: 1024px) {
		.desktop-rx-grid {
			grid-template-columns: 1fr;
		}

		.rx-stage,
		.rx-telemetry {
			height: auto;
			min-height: 0;
		}
	}

	.clipboard-editor {
		width: 100%;
		padding: var(--space-md) var(--space-lg);
		border-radius: var(--rounded-md);
		font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
		font-size: 14px;
		line-height: 1.5;
		color: var(--text-primary);
		resize: vertical;
		outline: none;
		text-align: left;
	}

	.clipboard-editor:focus {
		border-color: var(--accent-orange);
	}

	.receiver-page.is-mobile .clipboard-editor {
		font-size: 16px;
	}

	.queue-box {
		width: 100%;
		min-width: 0;
		max-width: 100%;
		display: flex;
		flex-direction: column;
		gap: var(--space-xs);
		text-align: left;
	}

	.queue-head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
		min-width: 0;
	}

	.queue-list {
		display: flex;
		flex-direction: column;
		gap: 6px;
		max-height: 220px;
		overflow-y: auto;
		min-width: 0;
		width: 100%;
	}

	.queue-row {
		padding: 10px 16px;
		border-radius: var(--rounded-full);
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
		min-width: 0;
		width: 100%;
		max-width: 100%;
		overflow: hidden;
		cursor: pointer;
	}

	.queue-check-wrap {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		flex: 1 1 auto;
		min-width: 0;
	}

	.queue-check-wrap input[type='checkbox'] {
		accent-color: var(--accent-orange);
		width: 16px;
		height: 16px;
		flex-shrink: 0;
	}

	.queue-name {
		flex: 1 1 auto;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		color: var(--text-primary);
	}

	.queue-size {
		color: var(--text-muted);
		flex-shrink: 0;
	}
</style>
