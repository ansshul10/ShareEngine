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
	import { entriesFromFileList } from '#lib/engine/chunker.ts';
	import { startSenderSession, toggleMobileKeepAlive } from '#lib/engine/relay.ts';
	import { roomStore } from '#lib/stores/room.svelte.ts';

	const ui = getShareUiContext();

	let fileInput: HTMLInputElement | undefined = $state();
	let folderInput: HTMLInputElement | undefined = $state();
	let receiveInput = $state('');
	let receiveError = $state('');

	function toggleStealthMode() {
		ui.stealthMode = !ui.stealthMode;
		roomStore.stealthMode = ui.stealthMode;
		roomStore.activeRoute = ui.stealthMode ? 'STEALTH RELAY' : 'P2P DIRECT';
	}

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

	async function handleKeepAliveToggle() {
		const next = !ui.keepAliveEnabled;
		ui.keepAliveEnabled = await toggleMobileKeepAlive(next);
	}

	function handleSelect(files: FileList | null) {
		if (!files || files.length === 0) return;
		if (files.length === 1) {
			const file = files[0];
			ui.selectedFiles = [file];
			void startSenderSession(file, {
				burnAfterRead: ui.burnAfterRead,
				stealthMode: ui.stealthMode,
				swarmMode: ui.swarmMode,
				pqDoubleLock: ui.pqDoubleLock,
				password: ui.passwordEnabled ? ui.roomPassword : '',
				ttlSecs: ui.ttlSecs,
				maxDownloads: ui.maxDownloads
			});
			return;
		}

		const scan = entriesFromFileList(files);
		ui.selectedFiles = scan.entries.map((e) => e.file);
		if (ui.multiFileMode === 'queue') {
			void startSenderSession(
				{
					kind: 'queue',
					files: scan.entries.map((e, idx) => ({
						id: `q-${idx}-${e.file.name}`,
						name: e.file.name,
						path: e.path,
						file: e.file
					})),
					totalBytes: scan.totalRawBytes
				},
				{
					burnAfterRead: ui.burnAfterRead,
					stealthMode: ui.stealthMode,
					swarmMode: ui.swarmMode,
					pqDoubleLock: ui.pqDoubleLock,
					password: ui.passwordEnabled ? ui.roomPassword : '',
					ttlSecs: ui.ttlSecs,
					maxDownloads: ui.maxDownloads
				}
			);
			return;
		}

		void startSenderSession(
			{
				kind: 'folder',
				entries: scan.entries,
				archiveName: scan.rootName,
				rawTotalBytes: scan.totalRawBytes
			},
			{
				burnAfterRead: ui.burnAfterRead,
				stealthMode: ui.stealthMode,
				swarmMode: ui.swarmMode,
				pqDoubleLock: ui.pqDoubleLock,
				password: ui.passwordEnabled ? ui.roomPassword : '',
				ttlSecs: ui.ttlSecs,
				maxDownloads: ui.maxDownloads
			}
		);
	}

	function handleSelectFolder(files: FileList | null) {
		if (!files || files.length === 0) return;
		const scan = entriesFromFileList(files);
		if (scan.entries.length === 0) return;
		ui.selectedFiles = scan.entries.map((e) => e.file);
		void startSenderSession(
			{
				kind: 'folder',
				entries: scan.entries,
				archiveName: scan.rootName,
				rawTotalBytes: scan.totalRawBytes
			},
			{
				burnAfterRead: ui.burnAfterRead,
				stealthMode: ui.stealthMode,
				swarmMode: ui.swarmMode,
				pqDoubleLock: ui.pqDoubleLock,
				password: ui.passwordEnabled ? ui.roomPassword : '',
				ttlSecs: ui.ttlSecs,
				maxDownloads: ui.maxDownloads
			}
		);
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

<div class="mobile-stack">
	<!-- Top: Thumb-friendly Primary Send Stage -->
	<section class="mobile-drop-sheet soft-stage hairline-border" aria-label="Mobile File and Folder Selector">
		<input
			id="mobile-file-input"
			name="files"
			bind:this={fileInput}
			type="file"
			multiple
			class="sr-only"
			onchange={(e) => handleSelect(e.currentTarget.files)}
		/>
		<input
			id="mobile-folder-input"
			name="folderFiles"
			bind:this={folderInput}
			type="file"
			webkitdirectory
			multiple
			class="sr-only"
			onchange={(e) => handleSelectFolder(e.currentTarget.files)}
		/>

		<span class="pill-badge sheet-accent-pill type-caption-sm">
			<StatusDot tone="signal" />
			<span>PQ ML-KEM-768 + AES-256 · ZERO STORAGE</span>
		</span>

		<h2 class="type-heading-lg">SEND FILE OR FOLDER</h2>
		<p class="type-body-md sheet-copy">
			On-the-fly folder ZIP, smart compression, AES-GCM 256, and BLAKE3 integrity inside Web Workers.
		</p>

		<div class="sheet-cta-stack">
			<PillButton variant="primary" fullWidth onclick={() => fileInput?.click()}>
				{#snippet leading()}
					<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
						<path d="M12 16V4M12 4L7 9M12 4L17 9" />
						<path d="M4 17V20H20V17" />
					</svg>
				{/snippet}
				SELECT FILE
			</PillButton>
			<PillButton variant="outline" fullWidth onclick={() => folderInput?.click()}>
				{#snippet leading()}
					<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
						<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9.2L11.2 7.5H19.5A1.5 1.5 0 0 1 21 9V18.5A1.5 1.5 0 0 1 19.5 20H4.5A1.5 1.5 0 0 1 3 18.5V6.5Z" />
						<path d="M12 16V10.5M12 10.5L9.5 13M12 10.5L14.5 13" />
					</svg>
				{/snippet}
				SELECT FOLDER
			</PillButton>
		</div>

		<div class="sheet-toggles">
			<HairlineRow
				compact
				label="Hide My IP (Stealth)"
				sublabel={ui.stealthMode ? 'IP hidden · Rust Relay' : 'Off · Direct LAN / P2P'}
			>
				{#snippet right()}
					<ToggleSwitch
						checked={ui.stealthMode}
						label="Hide My IP (Stealth Relay)"
						tone="signal"
						ontoggle={toggleStealthMode}
					/>
				{/snippet}
			</HairlineRow>

			<HairlineRow compact label="Password Lock">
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
						id="mobile-room-password"
						name="roomPassword"
						type="password"
						placeholder="Enter room password"
						class="pill-input"
						bind:value={ui.roomPassword}
						aria-label="Room Password"
					/>
				</div>
			{/if}

			<HairlineRow compact label="Swarm Mode (1-to-Many)">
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
				sublabel={ui.pqDoubleLock ? '2x AES-GCM Active' : 'DTLS-NATIVE E2EE (PQ-BOUND)'}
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

			<HairlineRow compact label="Burn After Read">
				{#snippet right()}
					<ToggleSwitch
						checked={ui.burnAfterRead}
						label="Burn After Read"
						tone="danger"
						ontoggle={toggleBurn}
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

			<HairlineRow compact label="Multi-File">
				{#snippet right()}
					<div class="seg-group" role="group" aria-label="Multi-file mode">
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

			<HairlineRow compact label="Room TTL">
				{#snippet right()}
					<div class="seg-group tabular-nums" role="group" aria-label="Room expiry">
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

			<HairlineRow compact label="Max Downloads">
				{#snippet right()}
					<div class="seg-group tabular-nums" role="group" aria-label="Max downloads">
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
	</section>

	<div class="hairline-top" aria-hidden="true"></div>

	<!-- Bottom: 6-Digit PIN Receive Input -->
	<form class="mobile-receive flat-panel hairline-border" onsubmit={handleReceiveSubmit}>
		<span class="type-caption-sm muted-kicker">RECEIVE BY PIN</span>
		<h2 class="type-heading-lg">OPEN ROOM</h2>
		<input
			id="mobile-receive-pin"
			name="receivePin"
			type="text"
			placeholder="482910 or paste full link"
			class="pill-input tabular-nums pin-field"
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
			CONNECT TO ROOM
		</PillButton>
	</form>
</div>

<style>
	.mobile-stack {
		display: flex;
		flex-direction: column;
		gap: var(--space-xl);
		width: 100%;
		min-width: 0;
	}

	.mobile-drop-sheet {
		border-style: dashed;
		border-top: 3px solid var(--accent-orange);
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

	.sheet-accent-pill {
		border-color: var(--accent-orange);
	}

	.sheet-copy {
		margin: 0;
		color: var(--text-secondary);
		font-size: 15px;
	}

	.sheet-cta-stack {
		width: 100%;
		display: flex;
		flex-direction: column;
		gap: var(--space-sm);
		padding: var(--space-xs) 0;
	}

	.sheet-toggles {
		width: 100%;
		display: flex;
		flex-direction: column;
		text-align: left;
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
		padding: 4px 8px;
		font-family: var(--font-sans);
		font-size: 11px;
		font-weight: 500;
		letter-spacing: 0.03em;
		cursor: pointer;
	}

	.seg-pill.is-active {
		background-color: var(--btn-primary-bg);
		border-color: var(--btn-primary-bg);
		color: var(--btn-primary-text);
	}

	.mobile-receive {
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

	.muted-kicker {
		color: var(--accent-orange);
		letter-spacing: 0.04em;
	}

	.pin-field {
		text-align: center;
		font-size: 18px;
		font-weight: 500;
		letter-spacing: 0.08em;
	}

	.error-text {
		color: var(--status-danger);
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
</style>
