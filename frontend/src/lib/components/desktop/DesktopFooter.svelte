<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import StatusDot from '#lib/components/shared/StatusDot.svelte';
	import { getShareUiContext, type WorkspaceTab } from '#lib/components/shared/ui-context.ts';

	const ui = getShareUiContext();

	function goTab(tab: WorkspaceTab) {
		ui.activeTab = tab;
		if (page.url.pathname !== '/') {
			void goto('/');
		}
	}
</script>

<footer class="desktop-footer hairline-top">
	<div class="footer-container">
		<div class="footer-columns">
			<div class="footer-col">
				<h3 class="col-heading">PLATFORM</h3>
				<ul class="col-links">
					<li>
						<button type="button" class="footer-link-btn" onclick={() => goTab('send')}>
							Send &amp; Receive
						</button>
					</li>
					<li>
						<button type="button" class="footer-link-btn" onclick={() => goTab('nearby')}>
							LAN Radar
						</button>
					</li>
					<li>
						<button type="button" class="footer-link-btn" onclick={() => goTab('text')}>
							Text Sync
						</button>
					</li>
					<li><a href="/faq" class="footer-link">How It Works &amp; FAQ</a></li>
				</ul>
			</div>

			<div class="footer-col">
				<h3 class="col-heading">SECURITY</h3>
				<ul class="col-links">
					<li><a href="/security" class="footer-link">Security &amp; Architecture</a></li>
					<li><a href="/security#routing" class="footer-link">3-Mode Smart Routing</a></li>
					<li><a href="/security#pipeline" class="footer-link">Cryptographic Pipeline</a></li>
					<li><a href="/security#relay-guard" class="footer-link">9.5 TB Egress Guard</a></li>
				</ul>
			</div>

			<div class="footer-col">
				<h3 class="col-heading">LEGAL</h3>
				<ul class="col-links">
					<li><a href="/privacy" class="footer-link">Privacy Policy</a></li>
					<li><a href="/terms" class="footer-link">Terms of Service</a></li>
					<li><a href="/abuse" class="footer-link">Abuse, DMCA &amp; Contact</a></li>
					<li><a href="/abuse#contact" class="footer-link">Vulnerability Disclosure</a></li>
				</ul>
			</div>

			<div class="footer-col">
				<h3 class="col-heading">STATUS</h3>
				<ul class="col-status">
					<li class="status-item tabular-nums">
						<StatusDot tone={ui.backendOnline ? 'ready' : 'signal'} />
						<span>{ui.backendOnline ? 'SIGNALING ONLINE' : 'P2P STANDBY MODE'}</span>
					</li>
					<li class="status-item tabular-nums">
						<StatusDot tone="signal" />
						<span>URL #HASH E2EE ACTIVE</span>
					</li>
					<li class="status-item tabular-nums">
						<StatusDot tone="ready" />
						<span>9.5 TB MONTHLY CAP GUARD</span>
					</li>
					<li class="status-item tabular-nums">
						<StatusDot tone="ready" />
						<span>ZERO DISK STORAGE</span>
					</li>
				</ul>
			</div>
		</div>

		<div class="footer-bottom">
			<span class="fine-print tabular-nums">
				© 2026 SHAREENGINE — ZERO STORAGE. ZERO TRACKING.
			</span>
			<div class="bottom-links">
				<a href="/security" class="bottom-link">Security</a>
				<a href="/faq" class="bottom-link">FAQ</a>
				<a href="/privacy" class="bottom-link">Privacy</a>
				<a href="/terms" class="bottom-link">Terms</a>
				<a href="/abuse" class="bottom-link">Abuse</a>
			</div>
		</div>
	</div>
</footer>

<style>
	.desktop-footer {
		background-color: var(--bg-canvas);
		padding: var(--space-section) 0;
		border-radius: var(--rounded-none);
	}

	.footer-container {
		max-width: var(--container-max);
		margin: 0 auto;
		padding: 0 var(--space-xl);
		display: flex;
		flex-direction: column;
		gap: var(--space-section);
	}

	.footer-columns {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: var(--space-xl);
	}

	.footer-col {
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
	}

	.col-heading {
		margin: 0;
		font-family: var(--font-sans);
		font-size: 14px;
		font-weight: 500;
		line-height: 1.5;
		letter-spacing: 0.04em;
		color: var(--text-primary);
	}

	.col-links,
	.col-status {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}

	.footer-link,
	.footer-link-btn {
		font-family: var(--font-sans);
		font-size: 14px;
		font-weight: 400;
		line-height: 1.5;
		color: var(--text-muted);
		background: transparent;
		border: none;
		padding: 0;
		cursor: pointer;
		text-align: left;
		display: inline-block;
	}

	.footer-link:hover,
	.footer-link-btn:hover {
		color: var(--text-primary);
	}

	.status-item {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font-family: var(--font-sans);
		font-size: 12px;
		font-weight: 500;
		line-height: 1.5;
		color: var(--text-muted);
		letter-spacing: 0.03em;
	}

	.footer-bottom {
		padding-top: var(--space-xl);
		border-top: 1px solid var(--border-hairline-soft);
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-md);
	}

	.fine-print {
		font-family: var(--font-sans);
		font-size: 12px;
		font-weight: 500;
		color: var(--text-muted);
		letter-spacing: 0.04em;
	}

	.bottom-links {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-lg);
	}

	.bottom-link {
		font-family: var(--font-sans);
		font-size: 12px;
		font-weight: 500;
		color: var(--text-muted);
	}

	.bottom-link:hover {
		color: var(--accent-orange);
	}

	@media (max-width: 960px) {
		.footer-columns {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}

	@media (min-width: 1600px) {
		.footer-container {
			padding: 0 var(--space-section);
		}
	}
</style>

