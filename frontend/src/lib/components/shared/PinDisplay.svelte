<script lang="ts">
	import PillButton from '#lib/components/shared/PillButton.svelte';

	interface Props {
		pin: string;
		shareUrl: string;
		compact?: boolean;
	}

	let { pin, shareUrl, compact = false }: Props = $props();

	let copied = $state(false);
	let qrSvg = $state('');

	const formattedPin = $derived(
		pin.length === 6 ? `${pin.slice(0, 3)} — ${pin.slice(3, 6)}` : pin
	);

	$effect(() => {
		const url = shareUrl;
		if (!url || typeof window === 'undefined') {
			qrSvg = '';
			return;
		}
		let cancelled = false;
		import('qrcode')
			.then(({ default: QRCode }) =>
				QRCode.toString(url, {
					type: 'svg',
					margin: 1,
					color: {
						dark: '#111111',
						light: '#ffffff'
					}
				})
			)
			.then((svg) => {
				if (!cancelled) qrSvg = svg;
			})
			.catch(() => {
				if (!cancelled) qrSvg = '';
			});
		return () => {
			cancelled = true;
		};
	});

	async function copyLink() {
		if (!shareUrl) return;
		try {
			await navigator.clipboard.writeText(shareUrl);
			copied = true;
			setTimeout(() => (copied = false), 2000);
		} catch {
			copied = false;
		}
	}
</script>

<div class="pin-display" class:compact>
	<div class="pin-block">
		<span class="type-caption-sm pin-kicker">6-DIGIT ROOM PIN</span>
		<div class="pin-code tabular-nums" class:pin-code-compact={compact} aria-label={`Room PIN ${pin}`}>
			{#if pin.length === 6}
				<span>{pin.slice(0, 3)}</span>
				<span class="pin-dash" aria-hidden="true">—</span>
				<span>{pin.slice(3, 6)}</span>
			{:else}
				{formattedPin}
			{/if}
		</div>
		<div class="pin-actions">
			<PillButton variant="primary" size={compact ? 'sm' : 'md'} onclick={copyLink}>
				{copied ? 'LINK COPIED' : 'COPY LINK'}
			</PillButton>
		</div>
		{#if shareUrl}
			<div class="share-url-row soft-stage hairline-border">
				<span class="type-caption-sm tabular-nums share-url-text">{shareUrl}</span>
			</div>
		{/if}
	</div>

	{#if qrSvg}
		<div class="qr-box hairline-border" class:qr-compact={compact} aria-label="Share Link QR Code">
			{@html qrSvg}
		</div>
	{/if}
</div>

<style>
	.pin-display {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: var(--space-xl);
		width: 100%;
		min-width: 0;
	}

	.pin-display.compact {
		flex-direction: column;
		align-items: center;
		text-align: center;
		gap: var(--space-lg);
	}

	.pin-block {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: var(--space-md);
		min-width: 0;
		max-width: 100%;
		flex: 1;
	}

	.pin-display.compact .pin-block {
		align-items: center;
		width: 100%;
	}

	.pin-kicker {
		color: var(--accent-orange);
		letter-spacing: 0.04em;
	}

	.pin-code {
		font-family: var(--font-display);
		font-size: 64px;
		line-height: 0.9;
		color: var(--text-primary);
		letter-spacing: 0.02em;
		max-width: 100%;
		display: inline-flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 10px;
	}

	.pin-dash {
		color: var(--accent-orange);
	}

	.pin-code-compact {
		font-size: clamp(38px, 12vw, 52px);
		justify-content: center;
	}

	.pin-actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-sm);
	}

	.pin-display.compact .pin-actions {
		justify-content: center;
	}

	.share-url-row {
		width: 100%;
		min-width: 0;
		max-width: 100%;
		padding: var(--space-sm) var(--space-lg);
		border-radius: var(--rounded-full);
		overflow: hidden;
	}

	.share-url-text {
		display: block;
		color: var(--text-secondary);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	/* QR Scannability Guard: always crisp #ffffff quiet zone + #111111 modules in Light & Dark */
	.qr-box {
		width: 160px;
		max-width: 100%;
		height: 160px;
		padding: var(--space-md);
		background-color: #ffffff;
		border-radius: var(--rounded-none);
		box-shadow: none;
		flex-shrink: 0;
		display: flex;
		align-items: center;
		justify-content: center;
	}

	.qr-box.qr-compact {
		width: 144px;
		height: 144px;
	}

	.qr-box :global(svg) {
		width: 100%;
		height: 100%;
		display: block;
	}
</style>

