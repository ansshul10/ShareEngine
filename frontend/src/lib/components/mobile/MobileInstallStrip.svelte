<script lang="ts">
	import StatusDot from '#lib/components/shared/StatusDot.svelte';
	import { pwaStore } from '#lib/stores/pwa.svelte.ts';

	const showSlimBanner = $derived(
		!pwaStore.isStandalone &&
			!pwaStore.bannerDismissed &&
			!pwaStore.iosGuideOpen &&
			(pwaStore.canInstall || pwaStore.isIosSafari)
	);
</script>

{#if pwaStore.iosGuideOpen}
	<section class="ios-guide-sheet soft-stage hairline-border" aria-label="Install on iOS Safari">
		<div class="guide-head hairline-bottom">
			<span class="guide-kicker type-caption-sm">
				<StatusDot tone="signal" />
				<span>ADD SHAREENGINE TO HOME SCREEN</span>
			</span>
			<button
				type="button"
				class="guide-close type-caption-sm"
				aria-label="Close iOS install guide"
				onclick={() => pwaStore.closeIosGuide()}
			>
				CLOSE
			</button>
		</div>

		<ol class="guide-steps type-caption-md tabular-nums">
			<li>1. Tap <strong>Share</strong> icon in Safari</li>
			<li>2. Tap <strong>"Add to Home Screen"</strong></li>
		</ol>

		<div class="guide-actions">
			<button
				type="button"
				class="btn-pill btn-pill-sm btn-primary"
				onclick={() => pwaStore.closeIosGuide()}
			>
				GOT IT
			</button>
		</div>
	</section>
{:else if showSlimBanner}
	<div class="mobile-install-strip soft-stage hairline-border" role="region" aria-label="Install App">
		<div class="strip-copy type-caption-sm">
			<StatusDot tone="signal" />
			<span>INSTALL SHAREENGINE APP</span>
		</div>
		<div class="strip-actions">
			<button
				type="button"
				class="strip-pill"
				onclick={() => void pwaStore.promptInstall()}
			>
				INSTALL
			</button>
			<button
				type="button"
				class="strip-dismiss type-caption-sm"
				aria-label="Dismiss install banner"
				onclick={() => pwaStore.dismissBanner()}
			>
				×
			</button>
		</div>
	</div>
{/if}

<style>
	.ios-guide-sheet {
		width: 100%;
		padding: var(--space-md);
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
		border-radius: var(--rounded-none);
		box-shadow: none;
	}

	.guide-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
		padding-bottom: var(--space-sm);
	}

	.guide-kicker {
		display: inline-flex;
		align-items: center;
		gap: var(--space-xs);
		color: var(--text-primary);
		letter-spacing: 0.04em;
	}

	.guide-close {
		background: transparent;
		border: none;
		padding: 4px 6px;
		min-height: 36px;
		color: var(--text-muted);
		cursor: pointer;
	}

	.guide-close:hover {
		color: var(--text-primary);
	}

	.guide-steps {
		margin: 0;
		padding: 0;
		list-style: none;
		display: flex;
		flex-direction: column;
		gap: var(--space-xs);
		color: var(--text-secondary);
		font-weight: 400;
	}

	.guide-steps strong {
		color: var(--text-primary);
		font-weight: 500;
	}

	.guide-actions {
		display: flex;
		justify-content: flex-end;
	}

	.mobile-install-strip {
		width: 100%;
		padding: var(--space-sm) var(--space-md);
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
		border-radius: var(--rounded-none);
		box-shadow: none;
	}

	.strip-copy {
		display: inline-flex;
		align-items: center;
		gap: var(--space-xs);
		color: var(--text-primary);
		letter-spacing: 0.03em;
		min-width: 0;
	}

	.strip-actions {
		display: inline-flex;
		align-items: center;
		gap: var(--space-xs);
		flex-shrink: 0;
	}

	.strip-pill {
		height: 32px;
		padding: 0 14px;
		border-radius: var(--rounded-full);
		background-color: var(--btn-primary-bg);
		color: var(--btn-primary-text);
		border: none;
		font-family: var(--font-sans);
		font-size: 12px;
		font-weight: 500;
		letter-spacing: 0.03em;
		cursor: pointer;
		box-shadow: none;
		transition: transform 100ms cubic-bezier(0.2, 0, 0, 1), opacity 100ms ease;
	}

	.strip-pill:active {
		transform: scale(0.97);
		opacity: 0.85;
	}

	.strip-dismiss {
		width: 32px;
		height: 32px;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		background: transparent;
		border: none;
		color: var(--text-muted);
		font-size: 18px;
		line-height: 1;
		cursor: pointer;
	}
</style>

