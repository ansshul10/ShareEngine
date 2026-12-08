<script lang="ts">
	import { goto } from '$app/navigation';
	import DesktopDropZone from '#lib/components/desktop/DesktopDropZone.svelte';
	import DesktopTransferPanel from '#lib/components/desktop/DesktopTransferPanel.svelte';
	import MobileDropSheet from '#lib/components/mobile/MobileDropSheet.svelte';
	import MobileTransferCard from '#lib/components/mobile/MobileTransferCard.svelte';
	import HairlineRow from '#lib/components/shared/HairlineRow.svelte';
	import PillButton from '#lib/components/shared/PillButton.svelte';
	import ReceiptsPanel from '#lib/components/shared/ReceiptsPanel.svelte';
	import StatusDot from '#lib/components/shared/StatusDot.svelte';
	import ToggleSwitch from '#lib/components/shared/ToggleSwitch.svelte';
	import {
		formatBytes,
		getShareUiContext,
		parseReceiveTarget
	} from '#lib/components/shared/ui-context.ts';
	import { startSenderSession, startTextSyncSession } from '#lib/engine/relay.ts';
	import { nearbyStore } from '#lib/stores/nearby.svelte.ts';
	import { roomStore } from '#lib/stores/room.svelte.ts';
	import { viewport } from '#lib/stores/viewport.svelte.ts';

	const ui = getShareUiContext();
	const TEXT_SYNC_MAX_BYTES = 1024 * 1024; // 1 MB

	let pinInput = $state('');
	let pinError = $state('');
	let textError = $state('');
	let nearbyFileInput: HTMLInputElement | undefined = $state();
	let pendingNearbyPeerId = $state<string | null>(null);

	const textByteLength = $derived(new TextEncoder().encode(ui.sharedTextDraft).byteLength);
	const textOverLimit = $derived(textByteLength > TEXT_SYNC_MAX_BYTES);

	const hasActiveSender = $derived(
		roomStore.role === 'sender' && roomStore.status !== 'idle'
	);

	function submitReceive(event: SubmitEvent) {
		event.preventDefault();
		const target = parseReceiveTarget(pinInput);
		if (!target) {
			pinError = 'Enter a 6-digit PIN or paste the full share link.';
			return;
		}
		pinError = '';
		const destination = target.hashKey
			? `/${target.pin}#${target.hashKey}`
			: `/${target.pin}`;
		void goto(destination);
	}

	async function submitTextSync(event: SubmitEvent) {
		event.preventDefault();
		if (!ui.sharedTextDraft.trim()) {
			textError = 'Enter text, code, or a link before encrypting.';
			return;
		}
		if (textOverLimit) {
			textError = 'Text payload exceeds 1 MB limit for encrypted clipboard rooms. Use File Transfer instead.';
			return;
		}
		textError = '';
		await startTextSyncSession(ui.sharedTextDraft, {
			burnAfterRead: ui.burnAfterRead,
			password: ui.passwordEnabled ? ui.roomPassword : '',
			ttlSecs: ui.ttlSecs
		});
	}

	function triggerNearbySend(peerId: string) {
		pendingNearbyPeerId = peerId;
		nearbyFileInput?.click();
	}

	async function handleNearbyFile(files: FileList | null) {
		const targetId = pendingNearbyPeerId;
		pendingNearbyPeerId = null;
		if (!files || files.length === 0 || !targetId) return;

		const file = files[0];
		ui.selectedFiles = [file];
		ui.activeTab = 'send';
		await startSenderSession(file, {
			burnAfterRead: ui.burnAfterRead,
			stealthMode: ui.stealthMode,
			swarmMode: ui.swarmMode,
			pqDoubleLock: ui.pqDoubleLock,
			password: ui.passwordEnabled ? ui.roomPassword : '',
			ttlSecs: ui.ttlSecs,
			maxDownloads: ui.maxDownloads
		});
		if (roomStore.pin && roomStore.hashKey) {
			nearbyStore.sendInvite(targetId, {
				pin: roomStore.pin,
				hashKey: roomStore.hashKey,
				fileName: file.name,
				fileSize: file.size
			});
		}
	}
</script>

<input
	id="nearby-file-input"
	name="nearbyFile"
	bind:this={nearbyFileInput}
	type="file"
	class="sr-only"
	onchange={(e) => void handleNearbyFile(e.currentTarget.files)}
/>

{#if viewport.isMobile}
	<!-- DEDICATED MOBILE WORKSPACE (< 768px) -->
	<div class="mobile-workspace">
		<section class="mobile-hero hairline-bottom">
			<span class="type-caption-sm accent-kicker">PQ ML-KEM-768 + AES-256 · ZERO-STORAGE</span>
			<h1 class="type-display-compact">SHAREENGINE</h1>
			<p class="type-body-md hero-sub">
				Zero-storage encrypted streaming for files, folders, and clipboard sync.
			</p>
		</section>

		{#if ui.activeTab === 'send'}
			{#if hasActiveSender}
				<MobileTransferCard />
			{:else}
				<MobileDropSheet />
			{/if}
		{:else if ui.activeTab === 'receive'}
			<form class="mobile-panel rx-enter-panel soft-stage hairline-border" onsubmit={submitReceive}>
				<span class="pill-badge rx-pill-accent type-caption-sm">
					<StatusDot tone="signal" />
					<span>DIRECT-TO-DISK STREAMING</span>
				</span>
				<span class="type-caption-sm muted">6-DIGIT ROOM CODE OR FULL LINK</span>
				<h2 class="type-heading-lg">RECEIVE STREAM</h2>
				<input
					id="mobile-pin-input"
					name="pinOrLink"
					type="text"
					placeholder="482910 or paste link"
					class="pill-input tabular-nums pin-field"
					bind:value={pinInput}
					oninput={() => (pinError = '')}
				/>
				{#if pinError}
					<span class="type-caption-sm error-text">{pinError}</span>
				{/if}
				<PillButton type="submit" variant="primary" fullWidth>
					{#snippet leading()}
						<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
							<path d="M12 4V16M12 16L7 11M12 16L17 11" />
							<path d="M4 17V20H20V17" />
						</svg>
					{/snippet}
					CONNECT TO ROOM
				</PillButton>
				<PillButton
					type="button"
					variant="outline"
					fullWidth
					onclick={() => (ui.qrScannerOpen = true)}
				>
					{#snippet leading()}
						<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
							<path d="M4 7V4H7M17 4H20V7M20 17V20H17M7 20H4V17" />
							<rect x="8" y="8" width="8" height="8" />
						</svg>
					{/snippet}
					SCAN QR CODE
				</PillButton>
			</form>
		{:else if ui.activeTab === 'receipts'}
			<ReceiptsPanel compact />
		{:else if ui.activeTab === 'nearby'}
			<section class="mobile-panel rx-enter-panel soft-stage hairline-border" aria-label="Nearby Devices">
				<span class="pill-badge rx-pill-accent type-caption-sm">
					<StatusDot tone={nearbyStore.connected ? 'ready' : 'signal'} />
					<span>LOCAL LAN RADAR</span>
				</span>
				<span class="type-caption-sm accent-kicker">SAME-NETWORK AIRDROP</span>
				<h2 class="type-heading-lg">NEARBY ON THIS WI-FI</h2>
				{#if nearbyStore.myDeviceName}
					<span class="pill-badge rx-pill-accent type-caption-sm tabular-nums">
						THIS DEVICE: {nearbyStore.myDeviceName}
					</span>
				{/if}

				{#if nearbyStore.peers.length === 0}
					<div class="nearby-empty-card flat-panel hairline-border">
						<StatusDot tone="signal" />
						<p class="type-body-md hero-sub">
							No other devices detected on this network yet. Open ShareEngine on another tab or device on the same Wi-Fi for 1-tap transfer.
						</p>
					</div>
				{:else}
					<div class="mobile-peer-list">
						{#each nearbyStore.peers as peer (peer.peer_id)}
							<div class="mobile-peer-row flat-panel hairline-border">
								<div class="peer-meta">
									<StatusDot tone="ready" />
									<span class="type-body-strong tabular-nums">{peer.device_name}</span>
								</div>
								<PillButton
									variant="primary"
									size="sm"
									onclick={() => triggerNearbySend(peer.peer_id)}
								>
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
		{:else}
			{#if hasActiveSender && roomStore.roomType === 'text'}
				<MobileTransferCard />
			{:else}
				<form class="mobile-panel rx-enter-panel soft-stage hairline-border" onsubmit={(e) => void submitTextSync(e)}>
					<span class="pill-badge rx-pill-accent type-caption-sm">
						<StatusDot tone="signal" />
						<span>EPHEMERAL TEXT &amp; CLIPBOARD</span>
					</span>
					<span class="type-caption-sm muted">E2EE CLIPBOARD &amp; CODE SYNC</span>
					<h2 class="type-heading-lg">TEXT SYNC</h2>
					<textarea
						rows="5"
						class="text-area text-code flat-panel hairline-border"
						placeholder="Paste links, passwords, or code snippets to encrypt locally..."
						bind:value={ui.sharedTextDraft}
						oninput={() => (textError = '')}
					></textarea>
					<div class="text-meta-strip type-caption-sm tabular-nums">
						<span class="text-counter" class:is-over={textOverLimit}>
							{ui.sharedTextDraft.length} CHARS · {formatBytes(textByteLength)} / 1 MB
						</span>
						<span class="text-counter">AES-GCM 256 · MEMORY ONLY</span>
					</div>
					{#if textError || textOverLimit}
						<span class="type-caption-sm error-text">
							{textError || 'Text payload exceeds 1 MB limit. Use File Transfer for larger data.'}
						</span>
					{/if}
					<div class="text-toggles">
						<HairlineRow compact label="Password Lock">
							{#snippet right()}
								<ToggleSwitch
									checked={ui.passwordEnabled}
									label="Password Lock"
									ontoggle={() => {
										ui.passwordEnabled = !ui.passwordEnabled;
										if (!ui.passwordEnabled) ui.roomPassword = '';
									}}
								/>
							{/snippet}
						</HairlineRow>
						{#if ui.passwordEnabled}
							<div class="pw-row hairline-bottom">
								<input
									id="mobile-text-password"
									name="textPassword"
									type="password"
									placeholder="Room password"
									class="pill-input"
									bind:value={ui.roomPassword}
								/>
							</div>
						{/if}
						<HairlineRow compact label="Burn After Read">
							{#snippet right()}
								<ToggleSwitch
									checked={ui.burnAfterRead}
									label="Burn After Read"
									tone="danger"
									ontoggle={() => (ui.burnAfterRead = !ui.burnAfterRead)}
								/>
							{/snippet}
						</HairlineRow>
					</div>
					<PillButton type="submit" variant="primary" fullWidth disabled={textOverLimit}>
						{#snippet leading()}
							<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
								<rect x="4" y="11" width="16" height="9" />
								<path d="M8 11V7A4 4 0 0 1 16 7V11" />
							</svg>
						{/snippet}
						ENCRYPT &amp; GENERATE PIN
					</PillButton>
				</form>
			{/if}
		{/if}
	</div>
{:else}
	<!-- DEDICATED DESKTOP EDITORIAL WORKSPACE (>= 768px) -->
	<div class="desktop-workspace">
		<section class="editorial-hero hairline-bottom">
			<div class="hero-left">
				<div class="hero-meta">
					<span class="pill-badge type-caption-sm tabular-nums">
						<StatusDot tone="signal" label="End-to-End Encrypted Engine Ready" />
						<span>PQ ML-KEM-768 + AES-256 · ZERO STORAGE</span>
					</span>
					<span class="type-caption-sm accent-kicker">
						WEBTRANSPORT · SWARM MESH · BLAKE3
					</span>
				</div>
				<h1 class="type-display">SHAREENGINE</h1>
			</div>

			<div class="hero-right">
				<p class="type-body-md hero-lead">
					High-speed encrypted file, folder, and clipboard streaming across Local LAN, Direct WebRTC P2P,
					1-to-Many Swarm, or Stealth Relay.
				</p>
			</div>
		</section>

		{#if ui.activeTab === 'send'}
			{#if hasActiveSender}
				<DesktopTransferPanel />
			{:else}
				<DesktopDropZone />
			{/if}
		{:else if ui.activeTab === 'receive'}
			<div class="receive-grid">
				<form class="receive-stage rx-enter-panel soft-stage hairline-border" onsubmit={submitReceive}>
					<div class="receive-inner">
						<span class="pill-badge rx-pill-accent type-caption-sm">
							<StatusDot tone="signal" />
							<span>DIRECT-TO-DISK STREAMING</span>
						</span>
						<h2 class="type-heading-xl">ENTER 6-DIGIT PIN OR SHARE LINK</h2>
						<p class="type-body-md hero-sub">
							Paste the complete share URL (`http://.../482910#key`) or enter the 6-digit PIN.
							Decryption keys stay strictly inside the URL #hash fragment.
						</p>
						<div class="pin-row">
							<input
								id="desktop-pin-input"
								name="pinOrLink"
								type="text"
								placeholder="482910 or paste full share link"
								class="pill-input tabular-nums pin-field-lg"
								bind:value={pinInput}
								oninput={() => (pinError = '')}
							/>
							<PillButton type="submit" variant="primary">
								{#snippet leading()}
									<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
										<path d="M12 4V16M12 16L7 11M12 16L17 11" />
										<path d="M4 17V20H20V17" />
									</svg>
								{/snippet}
								JOIN ROOM
							</PillButton>
						</div>
						{#if pinError}
							<span class="type-caption-sm error-text">{pinError}</span>
						{/if}
					</div>
				</form>

				<aside class="flat-panel hairline-border text-options-panel rx-info-panel" aria-label="Receiver Pipeline Specs">
					<span class="type-caption-sm accent-kicker">RECEIVER PIPELINE</span>
					<HairlineRow compact label="Key Isolation" value="URL #HASH ONLY" valueTone="signal" />
					<HairlineRow compact label="Disk Write" value="ZERO-RAM STREAM" />
					<HairlineRow compact label="Verification" value="BLAKE3-256" valueTone="success" />
					<HairlineRow compact label="Auto-Resume" value="30S GRACE" valueTone="mute" />
				</aside>
			</div>
		{:else if ui.activeTab === 'nearby'}
			<div class="receive-grid">
				<section class="receive-stage rx-enter-panel soft-stage hairline-border" aria-label="Local Network Radar">
					<div class="receive-inner wide">
						<div class="text-stage-head">
							<span class="pill-badge rx-pill-accent type-caption-sm">
								<StatusDot tone={nearbyStore.connected ? 'ready' : 'signal'} />
								<span>LAN RADAR · SAME NETWORK DISCOVERY</span>
							</span>
							{#if nearbyStore.myDeviceName}
								<span class="pill-badge rx-pill-accent type-caption-sm tabular-nums">
									YOU: {nearbyStore.myDeviceName}
								</span>
							{/if}
						</div>

						<h2 class="type-heading-xl tabular-nums">NEARBY ON THIS NETWORK ({nearbyStore.peers.length})</h2>

						{#if nearbyStore.peers.length === 0}
							<div class="nearby-empty-card desktop flat-panel hairline-border">
								<StatusDot tone="signal" />
								<p class="type-body-md hero-sub">
									Open another browser tab or device on the same Wi-Fi network to discover it automatically for 1-click AirDrop-style transfer.
								</p>
							</div>
						{:else}
							<div class="desktop-peer-list">
								{#each nearbyStore.peers as peer (peer.peer_id)}
									<div class="desktop-peer-row flat-panel hairline-border">
										<div class="peer-meta">
											<StatusDot tone="ready" />
											<span class="type-body-strong tabular-nums">{peer.device_name}</span>
										</div>
										<PillButton
											variant="primary"
											size="sm"
											onclick={() => triggerNearbySend(peer.peer_id)}
										>
											{#snippet leading()}
												<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
													<path d="M12 19V5M12 5L6 11M12 5L18 11" />
												</svg>
											{/snippet}
											SEND FILE
										</PillButton>
									</div>
								{/each}
							</div>
						{/if}
					</div>
				</section>

				<aside class="flat-panel hairline-border text-options-panel rx-info-panel" aria-label="Nearby Radar Specs">
					<span class="type-caption-sm accent-kicker">RADAR PROTOCOL</span>
					<HairlineRow
						compact
						label="Radar Status"
						value={nearbyStore.connected ? 'SCANNING' : 'CONNECTING'}
						valueTone={nearbyStore.connected ? 'success' : 'signal'}
					/>
					<HairlineRow compact label="Transport" value="LOCAL LAN · DIRECT" valueTone="signal" />
					<HairlineRow compact label="Scope" value="SAME PUBLIC IP" />
					<HairlineRow compact label="Handoff" value="1-TAP INVITE + #HASH" valueTone="mute" />
				</aside>
			</div>
		{:else if ui.activeTab === 'receipts'}
			<ReceiptsPanel />
		{:else}
			{#if hasActiveSender && roomStore.roomType === 'text'}
				<DesktopTransferPanel />
			{:else}
				<form class="text-sync-grid" onsubmit={(e) => void submitTextSync(e)}>
					<section class="receive-stage rx-enter-panel soft-stage hairline-border">
						<div class="receive-inner wide">
							<div class="text-stage-head">
								<span class="pill-badge rx-pill-accent type-caption-sm">
									<StatusDot tone="signal" />
									<span>EPHEMERAL TEXT &amp; CLIPBOARD</span>
								</span>
								<span class="type-caption-sm tabular-nums text-counter" class:is-over={textOverLimit}>
									{ui.sharedTextDraft.length} CHARS · {formatBytes(textByteLength)} / 1 MB · ZERO STORAGE
								</span>
							</div>
							<h2 class="type-heading-xl">INSTANT ENCRYPTED TEXT SYNC</h2>
							<textarea
								rows="7"
								class="text-area text-code flat-panel hairline-border"
								placeholder="Paste code snippets, API keys, links, or notes — encrypted with AES-GCM 256 in your browser before generating a 6-digit PIN..."
								bind:value={ui.sharedTextDraft}
								oninput={() => (textError = '')}
							></textarea>
							{#if textError || textOverLimit}
								<span class="type-caption-sm error-text">
									{textError || 'Text payload exceeds 1 MB limit. Use File Transfer for larger data.'}
								</span>
							{/if}
							<div>
								<PillButton type="submit" variant="primary" disabled={textOverLimit}>
									{#snippet leading()}
										<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
											<rect x="4" y="11" width="16" height="9" />
											<path d="M8 11V7A4 4 0 0 1 16 7V11" />
										</svg>
									{/snippet}
									ENCRYPT &amp; GENERATE PIN
								</PillButton>
							</div>
						</div>
					</section>

					<aside class="flat-panel hairline-border text-options-panel">
						<div class="text-options-group">
							<span class="type-caption-sm accent-kicker">TEXT ROOM OPTIONS</span>
							<HairlineRow
								compact
								label="Password Lock"
								sublabel="Require password in addition to URL #hash"
							>
								{#snippet right()}
									<ToggleSwitch
										checked={ui.passwordEnabled}
										label="Password Lock"
										ontoggle={() => {
											ui.passwordEnabled = !ui.passwordEnabled;
											if (!ui.passwordEnabled) ui.roomPassword = '';
										}}
									/>
								{/snippet}
							</HairlineRow>
							{#if ui.passwordEnabled}
								<div class="pw-row hairline-bottom">
									<input
										id="desktop-text-password"
										name="textPassword"
										type="password"
										placeholder="Custom room password"
										class="pill-input"
										bind:value={ui.roomPassword}
									/>
								</div>
							{/if}
							<HairlineRow
								compact
								label="Burn After Read"
								sublabel="Destroy note immediately once decrypted"
							>
								{#snippet right()}
									<ToggleSwitch
										checked={ui.burnAfterRead}
										label="Burn After Read"
										tone="danger"
										ontoggle={() => (ui.burnAfterRead = !ui.burnAfterRead)}
									/>
								{/snippet}
							</HairlineRow>
						</div>

						<div class="text-options-specs">
							<HairlineRow
								compact
								label="Cipher"
								value={ui.passwordEnabled ? 'AES-GCM + PBKDF2' : 'AES-GCM 256'}
								valueTone="signal"
							/>
							<HairlineRow compact label="Key Isolation" value="URL #HASH ONLY" valueTone="success" />
							<HairlineRow compact label="Persistence" value="MEMORY ONLY" valueTone="mute" />
						</div>
					</aside>
				</form>
			{/if}
		{/if}
	</div>
{/if}

<style>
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

	/* Desktop Editorial Workspace */
	.desktop-workspace {
		display: flex;
		flex-direction: column;
		gap: var(--space-section);
		width: 100%;
		min-width: 0;
	}

	.editorial-hero {
		display: grid;
		grid-template-columns: minmax(0, 1.3fr) minmax(0, 0.7fr);
		align-items: end;
		gap: var(--space-xl);
		padding-bottom: var(--space-xl);
		width: 100%;
		min-width: 0;
	}

	.hero-left {
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
		min-width: 0;
	}

	.hero-meta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-md);
		min-width: 0;
	}

	.hero-right {
		padding-bottom: 6px;
		min-width: 0;
	}

	.hero-lead {
		margin: 0;
		color: var(--text-secondary);
	}

	.text-sync-grid,
	.receive-grid {
		display: grid;
		grid-template-columns: minmax(0, 1.3fr) minmax(0, 0.7fr);
		gap: var(--space-xl);
		align-items: stretch;
		width: 100%;
		min-width: 0;
	}

	.text-options-panel {
		padding: var(--space-xl);
		height: 100%;
		width: 100%;
		min-width: 0;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
		gap: var(--space-lg);
	}

	.text-options-group,
	.text-options-specs {
		display: flex;
		flex-direction: column;
		gap: var(--space-xs);
	}

	.text-stage-head,
	.text-meta-strip {
		width: 100%;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
	}

	.text-counter {
		color: var(--text-muted);
	}

	.text-counter.is-over {
		color: var(--status-danger);
	}

	.rx-info-panel {
		min-height: 400px;
	}

	.rx-enter-panel {
		border-top: 3px solid var(--accent-orange);
	}

	.rx-pill-accent {
		border-color: var(--accent-orange);
	}

	.receive-stage {
		padding: var(--space-section);
		min-height: 400px;
		height: 100%;
		width: 100%;
		min-width: 0;
		display: flex;
		align-items: center;
	}

	.receive-inner {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: var(--space-lg);
		width: 100%;
		min-width: 0;
		max-width: 620px;
	}

	.receive-inner.wide {
		max-width: 100%;
	}

	.nearby-empty-card {
		width: 100%;
		padding: var(--space-lg) var(--space-xl);
		border-radius: var(--rounded-lg);
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: var(--space-sm);
	}

	.nearby-empty-card.desktop {
		align-items: flex-start;
	}

	.desktop-peer-list {
		width: 100%;
		min-width: 0;
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr));
		gap: var(--space-md);
	}

	.desktop-peer-row,
	.mobile-peer-row {
		padding: 8px 10px 8px 20px;
		border-radius: var(--rounded-full);
		min-height: 56px;
		min-width: 0;
		max-width: 100%;
		overflow: hidden;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-md);
	}

	.peer-meta {
		display: inline-flex;
		align-items: center;
		gap: var(--space-sm);
		flex: 1 1 auto;
		min-width: 0;
	}

	.peer-meta > span {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.pin-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-md);
		width: 100%;
		min-width: 0;
	}

	.pin-field-lg {
		flex: 1 1 220px;
		min-width: 0;
		font-size: 16px;
		font-weight: 500;
		letter-spacing: 0.04em;
		background-color: var(--bg-canvas);
		color: var(--text-primary);
		border: 1px solid var(--border-hairline);
	}

	.pin-field-lg:focus {
		border-color: var(--accent-orange);
	}

	/* Mobile Native Workspace */
	.mobile-workspace {
		display: flex;
		flex-direction: column;
		gap: var(--space-xl);
		width: 100%;
		min-width: 0;
	}

	.mobile-hero {
		display: flex;
		flex-direction: column;
		align-items: center;
		text-align: center;
		gap: var(--space-sm);
		padding-bottom: var(--space-lg);
		min-width: 0;
	}

	.hero-sub {
		margin: 0;
		color: var(--text-secondary);
		overflow-wrap: anywhere;
	}

	.mobile-panel {
		padding: var(--space-xl);
		width: 100%;
		min-width: 0;
		max-width: 100%;
		display: flex;
		flex-direction: column;
		align-items: center;
		text-align: center;
		gap: var(--space-md);
	}

	.text-toggles {
		width: 100%;
		display: flex;
		flex-direction: column;
		text-align: left;
	}

	.mobile-peer-list {
		width: 100%;
		display: flex;
		flex-direction: column;
		gap: var(--space-sm);
		text-align: left;
	}

	.pw-row {
		width: 100%;
		padding: var(--space-md) 0;
	}

	.pin-field {
		text-align: center;
		font-size: 18px;
		font-weight: 500;
		letter-spacing: 0.08em;
	}

	.muted,
	.accent-kicker {
		color: var(--accent-orange);
		letter-spacing: 0.04em;
	}

	.error-text {
		color: var(--status-danger);
	}

	.text-area {
		width: 100%;
		padding: var(--space-lg);
		border-radius: var(--rounded-md);
		resize: vertical;
		font-size: 15px;
		line-height: 1.5;
		color: var(--text-primary);
		outline: none;
	}

	.text-area::placeholder {
		color: var(--text-muted);
		opacity: 1;
	}

	.text-code {
		font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
		font-size: 14px;
	}

	@media (max-width: 767px) {
		.text-area,
		.text-code {
			font-size: 16px;
		}
	}

	.text-area:focus {
		border-color: var(--accent-orange);
	}

	@media (max-width: 1024px) {
		.editorial-hero,
		.text-sync-grid,
		.receive-grid {
			grid-template-columns: 1fr;
			gap: var(--space-xl);
		}

		.receive-stage,
		.text-options-panel,
		.rx-info-panel {
			height: auto;
			min-height: 0;
		}
	}
</style>
