<script lang="ts">
	import { goto } from '$app/navigation';
	import HairlineRow from '#lib/components/shared/HairlineRow.svelte';
	import PillButton from '#lib/components/shared/PillButton.svelte';
	import StatusDot from '#lib/components/shared/StatusDot.svelte';
	import ToggleSwitch from '#lib/components/shared/ToggleSwitch.svelte';
	import {
		getShareUiContext,
		parseReceiveTarget
	} from '#lib/components/shared/ui-context.ts';
	import {
		collectFolderEntriesFromDrop,
		entriesFromFileList,
		type FolderDropScan
	} from '#lib/engine/chunker.ts';
	import { startSenderSession, type SenderPayload } from '#lib/engine/relay.ts';
	import { nearbyStore } from '#lib/stores/nearby.svelte.ts';
	import { roomStore } from '#lib/stores/room.svelte.ts';

	const ui = getShareUiContext();

	let isDragging = $state(false);
	let fileInput: HTMLInputElement | undefined = $state();
	let folderInput: HTMLInputElement | undefined = $state();
	let nearbyFileInput: HTMLInputElement | undefined = $state();
	let pendingTargetPeerId = $state<string | null>(null);
	let receiveInput = $state('');
	let receiveError = $state('');

	function togglePassword() {
		ui.passwordEnabled = !ui.passwordEnabled;
		if (!ui.passwordEnabled) ui.roomPassword = '';
	}

	function toggleBurn() {
		ui.burnAfterRead = !ui.burnAfterRead;
		if (ui.burnAfterRead && !ui.swarmMode) {
			ui.maxDownloads = 1;
		} else if (!ui.burnAfterRead && ui.maxDownloads === 1) {
			ui.maxDownloads = null;
		}
	}

	async function startPayload(payload: SenderPayload, targetPeerId: string | null = null) {
		await startSenderSession(payload, {
			burnAfterRead: ui.burnAfterRead,
			stealthMode: ui.stealthMode,
			swarmMode: ui.swarmMode,
			pqDoubleLock: ui.pqDoubleLock,
			password: ui.passwordEnabled ? ui.roomPassword : '',
			ttlSecs: ui.ttlSecs,
			maxDownloads: ui.maxDownloads
		});
		if (targetPeerId && roomStore.pin && roomStore.hashKey) {
			const name =
				payload.kind === 'file'
					? payload.file.name
					: payload.kind === 'folder'
						? `${payload.archiveName}.zip`
						: `${payload.files.length} FILES QUEUE`;
			const size =
				payload.kind === 'file'
					? payload.file.size
					: payload.kind === 'folder'
						? payload.rawTotalBytes
						: payload.totalBytes;
			nearbyStore.sendInvite(targetPeerId, {
				pin: roomStore.pin,
				hashKey: roomStore.hashKey,
				fileName: name,
				fileSize: size
			});
		}
	}

	function startFromScan(scan: FolderDropScan, targetPeerId: string | null = null) {
		if (scan.entries.length === 0) return;
		if (!scan.isDirectory && scan.entries.length === 1) {
			const file = scan.entries[0].file;
			ui.selectedFiles = [file];
			void startPayload({ kind: 'file', file }, targetPeerId);
			return;
		}
		ui.selectedFiles = scan.entries.map((e) => e.file);
		if (scan.entries.length > 1 && ui.multiFileMode === 'queue') {
			const files = scan.entries.map((e, idx) => ({
				id: `q-${idx}-${e.file.name}`,
				name: e.file.name,
				path: e.path,
				file: e.file
			}));
			void startPayload(
				{
					kind: 'queue',
					files,
					totalBytes: scan.totalRawBytes
				},
				targetPeerId
			);
			return;
		}
		void startPayload(
			{
				kind: 'folder',
				entries: scan.entries,
				archiveName: scan.rootName,
				rawTotalBytes: scan.totalRawBytes
			},
			targetPeerId
		);
	}

	function handleFileList(files: FileList | null) {
		if (!files || files.length === 0) return;
		if (files.length === 1) {
			const file = files[0];
			ui.selectedFiles = [file];
			void startPayload({ kind: 'file', file }, null);
			return;
		}
		const scan = entriesFromFileList(files);
		startFromScan(scan, null);
	}

	function handleFolderList(files: FileList | null) {
		if (!files || files.length === 0) return;
		const scan = entriesFromFileList(files);
		startFromScan(scan, null);
	}

	function handleNearbyFileSelect(files: FileList | null) {
		const target = pendingTargetPeerId;
		pendingTargetPeerId = null;
		if (!files || files.length === 0 || !target) return;
		const file = files[0];
		ui.selectedFiles = [file];
		void startPayload({ kind: 'file', file }, target);
	}

	function triggerNearbySend(peerId: string) {
		pendingTargetPeerId = peerId;
		nearbyFileInput?.click();
	}

	async function handleDrop(event: DragEvent) {
		event.preventDefault();
		isDragging = false;
		const scan = await collectFolderEntriesFromDrop(event.dataTransfer);
		if (scan) {
			startFromScan(scan, null);
		}
	}

	function handleReceiveSubmit(event: SubmitEvent) {
		event.preventDefault();
		const target = parseReceiveTarget(receiveInput);
		if (!target) {
			receiveError = 'Enter a 6-digit PIN or paste the full share link.';
			return;
		}
		receiveError = '';
		const destination = target.hashKey
			? `/${target.pin}#${target.hashKey}`
			: `/${target.pin}`;
		void goto(destination);
	}
</script>

<div class="desktop-stack">
	<div class="desktop-asymmetric">
		<!-- Left Column: Flat #f5f5f5 Drop Zone (Files + Folders) -->
		<section
			class="dropzone soft-stage"
			class:is-dragging={isDragging}
			aria-label="Encrypted File and Folder Drop Zone"
			ondragover={(e) => {
				e.preventDefault();
				isDragging = true;
			}}
			ondragleave={() => (isDragging = false)}
			ondrop={(e) => void handleDrop(e)}
		>
			<input
				id="desktop-file-input"
				name="files"
				bind:this={fileInput}
				type="file"
				multiple
				class="sr-only"
				onchange={(e) => handleFileList(e.currentTarget.files)}
			/>
			<input
				id="desktop-folder-input"
				name="folderFiles"
				bind:this={folderInput}
				type="file"
				webkitdirectory
				multiple
				class="sr-only"
				onchange={(e) => handleFolderList(e.currentTarget.files)}
			/>
			<input
				id="desktop-nearby-input"
				name="nearbyFile"
				bind:this={nearbyFileInput}
				type="file"
				class="sr-only"
				onchange={(e) => handleNearbyFileSelect(e.currentTarget.files)}
			/>

			<div class="dropzone-header">
				<span class="pill-badge accent-pill type-caption-sm">
					<StatusDot tone="signal" />
					<span>PQ ML-KEM-768 + AES-256 · ZERO STORAGE</span>
				</span>
				<span class="type-caption-sm drop-hint">
					{isDragging ? 'RELEASE TO STREAM' : 'DROP FILES OR FOLDER · QUEUE OR ZIP'}
				</span>
			</div>

			<div class="dropzone-empty">
				<h2 class="type-heading-xl drop-title">SEND ZERO-STORAGE STREAM</h2>
				<p class="type-body-md drop-subtitle">
					Drop any file or entire folder. Smart Deflate compression, AES-GCM 256 encryption,
					and streaming BLAKE3 verification run inside multi-core Web Workers.
				</p>

				<div class="drop-actions">
					<PillButton variant="primary" onclick={() => fileInput?.click()}>
						{#snippet leading()}
							<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
								<path d="M12 16V4M12 4L7 9M12 4L17 9" />
								<path d="M4 17V20H20V17" />
							</svg>
						{/snippet}
						SELECT FILE
					</PillButton>
					<PillButton variant="outline" onclick={() => folderInput?.click()}>
						{#snippet leading()}
							<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
								<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9.2L11.2 7.5H19.5A1.5 1.5 0 0 1 21 9V18.5A1.5 1.5 0 0 1 19.5 20H4.5A1.5 1.5 0 0 1 3 18.5V6.5Z" />
								<path d="M12 16V10.5M12 10.5L9.5 13M12 10.5L14.5 13" />
							</svg>
						{/snippet}
						SELECT FOLDER
					</PillButton>
				</div>
			</div>
		</section>

		<!-- Right Column: Receive by PIN + Security & Swarm Controls -->
		<aside class="right-panel flat-panel hairline-border" aria-label="Receive and Security Controls">
			<form class="receive-box hairline-bottom" onsubmit={handleReceiveSubmit}>
				<div class="receive-head">
					<span class="type-caption-sm muted-kicker">DIRECT RECEIVER</span>
					<h2 class="type-heading-lg">RECEIVE BY PIN</h2>
				</div>

				<input
					id="desktop-receive-pin"
					name="receivePin"
					type="text"
					placeholder="482910 or paste full link"
					class="pill-input tabular-nums pin-input"
					bind:value={receiveInput}
					oninput={() => (receiveError = '')}
					aria-label="6-Digit PIN or Share URL"
				/>

				{#if receiveError}
					<span class="type-caption-sm error-text">{receiveError}</span>
				{/if}

				<PillButton type="submit" variant="secondary" fullWidth>
					{#snippet leading()}
						<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
							<path d="M12 4V16M12 16L7 11M12 16L17 11" />
							<path d="M4 17V20H20V17" />
						</svg>
					{/snippet}
					OPEN RECEIVER ROOM
				</PillButton>
			</form>

			<div class="security-rows">
				<HairlineRow
					compact
					label="Password Lock"
					sublabel="PBKDF2 layered over URL #hash"
				>
					{#snippet right()}
						<ToggleSwitch
							checked={ui.passwordEnabled}
							label="Password Lock"
							ontoggle={togglePassword}
						/>
					{/snippet}
				</HairlineRow>

				{#if ui.passwordEnabled}
					<div class="password-drawer hairline-bottom">
						<input
							id="desktop-room-password"
							name="roomPassword"
							type="password"
							placeholder="Enter custom room password"
							class="pill-input"
							bind:value={ui.roomPassword}
							aria-label="Custom Room Password"
						/>
					</div>
				{/if}

				<HairlineRow
					compact
					label="Swarm Mode (1-to-Many)"
					sublabel="Broadcast simultaneously to multiple peers"
				>
					{#snippet right()}
						<ToggleSwitch
							checked={ui.swarmMode}
							label="Swarm Mode (1-to-Many)"
							ontoggle={() => (ui.swarmMode = !ui.swarmMode)}
						/>
					{/snippet}
				</HairlineRow>

				<HairlineRow
					compact
					label="PQ Double-Lock"
					sublabel={ui.pqDoubleLock ? 'PQ DOUBLE-LOCK (2x AES-GCM)' : 'Off · DTLS-NATIVE E2EE (PQ-BOUND) on LAN'}
				>
					{#snippet right()}
						<ToggleSwitch
							checked={ui.pqDoubleLock}
							label="PQ Double-Lock"
							tone="signal"
							ontoggle={() => (ui.pqDoubleLock = !ui.pqDoubleLock)}
						/>
					{/snippet}
				</HairlineRow>

				<HairlineRow
					compact
					label="Burn After Read"
					sublabel="Destroy room after first download"
				>
					{#snippet right()}
						<ToggleSwitch
							checked={ui.burnAfterRead}
							label="Burn After Read"
							tone="danger"
							ontoggle={toggleBurn}
						/>
					{/snippet}
				</HairlineRow>

				<HairlineRow compact label="Multi-File Mode" sublabel="When selecting 2+ files">
					{#snippet right()}
						<div class="seg-group" role="group" aria-label="Multi-file transfer mode">
							<button
								type="button"
								class="seg-pill"
								class:is-active={ui.multiFileMode === 'queue'}
								onclick={() => (ui.multiFileMode = 'queue')}
							>
								QUEUE
							</button>
							<button
								type="button"
								class="seg-pill"
								class:is-active={ui.multiFileMode === 'zip'}
								onclick={() => (ui.multiFileMode = 'zip')}
							>
								ZIP
							</button>
						</div>
					{/snippet}
				</HairlineRow>

				<HairlineRow compact label="Room Expiry" sublabel="Dead-Man's Switch TTL">
					{#snippet right()}
						<div class="seg-group tabular-nums" role="group" aria-label="Room expiry duration">
							{#each [{ v: 300, label: '5M' }, { v: 900, label: '15M' }, { v: 3600, label: '1H' }] as opt}
								<button
									type="button"
									class="seg-pill"
									class:is-active={ui.ttlSecs === opt.v}
									onclick={() => (ui.ttlSecs = opt.v)}
								>
									{opt.label}
								</button>
							{/each}
						</div>
					{/snippet}
				</HairlineRow>

				<HairlineRow compact label="Max Downloads" sublabel="Auto-destroy count">
					{#snippet right()}
						<div class="seg-group tabular-nums" role="group" aria-label="Max downloads before destroy">
							{#each [{ v: 1, label: '1' }, { v: 5, label: '5' }, { v: 25, label: '25' }, { v: null, label: '∞' }] as opt}
								<button
									type="button"
									class="seg-pill"
									class:is-active={ui.maxDownloads === opt.v}
									onclick={() => {
										ui.maxDownloads = opt.v;
										if (opt.v === 1 && !ui.swarmMode) ui.burnAfterRead = true;
										else if (opt.v !== 1) ui.burnAfterRead = false;
									}}
								>
									{opt.label}
								</button>
							{/each}
						</div>
					{/snippet}
				</HairlineRow>
			</div>
		</aside>
	</div>

	<!-- Nearby on This Network Horizontal Strip -->
	<section class="nearby-strip soft-stage hairline-border" aria-label="Nearby Devices on This Network">
		<div class="nearby-head hairline-bottom">
			<div class="nearby-title-group">
				<StatusDot tone={nearbyStore.connected ? 'ready' : 'idle'} />
				<h3 class="type-heading-md">NEARBY ON THIS NETWORK</h3>
				{#if nearbyStore.myDeviceName}
					<span class="pill-badge accent-pill type-caption-sm tabular-nums">
						YOU: {nearbyStore.myDeviceName}
					</span>
				{/if}
			</div>
			<span class="type-caption-sm muted-kicker tabular-nums">
				{nearbyStore.peers.length} {nearbyStore.peers.length === 1 ? 'DEVICE' : 'DEVICES'} DETECTED
			</span>
		</div>

		{#if nearbyStore.peers.length === 0}
			<div class="nearby-empty type-caption-md">
				Open ShareEngine on another tab or device on the same Wi-Fi network for 1-click AirDrop-style transfer.
			</div>
		{:else}
			<div class="nearby-peers">
				{#each nearbyStore.peers as peer (peer.peer_id)}
					<div class="nearby-peer flat-panel hairline-border">
						<div class="peer-info">
							<StatusDot tone="ready" />
							<span class="type-body-strong tabular-nums">{peer.device_name}</span>
						</div>
						<PillButton variant="primary" size="sm" onclick={() => triggerNearbySend(peer.peer_id)}>
							{#snippet leading()}
								<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
									<path d="M12 19V5M12 5L6 11M12 5L18 11" />
								</svg>
							{/snippet}
							SEND
						</PillButton>
					</div>
				{/each}
			</div>
		{/if}
	</section>
</div>

<style>
	.desktop-stack {
		display: flex;
		flex-direction: column;
		gap: var(--space-xl);
		width: 100%;
		min-width: 0;
	}

	.desktop-asymmetric {
		display: grid;
		grid-template-columns: minmax(0, 1.3fr) minmax(0, 0.7fr);
		gap: var(--space-xl);
		align-items: stretch;
		width: 100%;
		min-width: 0;
	}

	.dropzone {
		border: 1px dashed var(--border-hairline);
		border-top: 3px solid var(--accent-orange);
		border-radius: var(--rounded-none);
		padding: var(--space-section);
		min-height: 460px;
		height: 100%;
		width: 100%;
		min-width: 0;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
		gap: var(--space-xl);
	}

	.dropzone.is-dragging {
		border: 1.5px solid var(--accent-orange);
		background-color: var(--bg-canvas);
	}

	.dropzone.is-dragging .drop-hint {
		color: var(--accent-orange);
	}

	.accent-pill {
		border-color: var(--accent-orange);
	}

	.dropzone-header {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-md);
		min-width: 0;
	}

	.drop-hint {
		color: var(--text-muted);
		letter-spacing: 0.03em;
	}

	.dropzone-empty {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: var(--space-lg);
		max-width: 540px;
		margin: auto 0;
	}

	.drop-title {
		color: var(--text-primary);
	}

	.drop-subtitle {
		margin: 0;
		color: var(--text-secondary);
	}

	.drop-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-md);
		padding-top: var(--space-sm);
	}

	.right-panel {
		padding: var(--space-xl);
		min-height: 460px;
		height: 100%;
		width: 100%;
		min-width: 0;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
		gap: var(--space-md);
	}

	.receive-box {
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
		padding-bottom: var(--space-lg);
	}

	.receive-head {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.muted-kicker {
		color: var(--accent-orange);
		letter-spacing: 0.04em;
	}

	.pin-input {
		text-align: center;
		letter-spacing: 0.08em;
	}

	.error-text {
		color: var(--status-danger);
	}

	.security-rows {
		display: flex;
		flex-direction: column;
	}

	.password-drawer {
		padding: var(--space-md) 0;
	}

	.seg-group {
		display: inline-flex;
		align-items: center;
		gap: 4px;
	}

	.seg-pill {
		border: 1px solid var(--border-hairline);
		border-radius: var(--rounded-full);
		background-color: var(--bg-canvas);
		color: var(--text-muted);
		padding: 4px 9px;
		font-family: var(--font-sans);
		font-size: 11px;
		font-weight: 500;
		letter-spacing: 0.04em;
		cursor: pointer;
	}

	.seg-pill.is-active {
		background-color: var(--btn-primary-bg);
		border-color: var(--btn-primary-bg);
		color: var(--btn-primary-text);
	}

	.nearby-strip {
		padding: var(--space-xl);
		border-top: 3px solid var(--accent-orange);
		width: 100%;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: var(--space-lg);
	}

	.nearby-head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-md);
		padding-bottom: var(--space-md);
	}

	.nearby-title-group {
		display: flex;
		align-items: center;
		gap: var(--space-sm);
	}

	.nearby-empty {
		color: var(--text-muted);
	}

	.nearby-peers {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(260px, 100%), 1fr));
		gap: var(--space-md);
		min-width: 0;
	}

	.nearby-peer {
		padding: 8px 10px 8px 20px;
		border-radius: var(--rounded-full);
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-md);
		min-width: 0;
		max-width: 100%;
		overflow: hidden;
	}

	.peer-info {
		display: inline-flex;
		align-items: center;
		gap: var(--space-sm);
		flex: 1 1 auto;
		min-width: 0;
	}

	.peer-info > span {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		padding: 0;
		margin: -1px;
		overflow: hidden;
		clip: rect(0, 0, 0, 0);
		border: 0;
	}

	@media (max-width: 1024px) {
		.desktop-asymmetric {
			grid-template-columns: 1fr;
		}

		.dropzone,
		.right-panel {
			height: auto;
			min-height: 0;
		}
	}
</style>
