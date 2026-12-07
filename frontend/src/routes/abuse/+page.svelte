<script lang="ts">
	import EditorialPageLayout from '#lib/components/shared/EditorialPageLayout.svelte';
	import HairlineRow from '#lib/components/shared/HairlineRow.svelte';
	import StatusDot from '#lib/components/shared/StatusDot.svelte';
</script>

<EditorialPageLayout title="ABUSE, DMCA & CONTACT" kicker="TRUST, SAFETY & DISCLOSURE">
	<div class="abuse-notice soft-stage hairline-border">
		<div class="notice-head">
			<StatusDot tone="signal" />
			<span class="type-caption-sm notice-kicker">EPHEMERAL RELAY ARCHITECTURE</span>
		</div>
		<p class="ed-copy">
			ShareEngine stores <span class="ed-em">0 files</span>, <span class="ed-em">0 folders</span>,
			and <span class="ed-em">0 persistent share links</span> on server storage. Once a live
			transfer ends or times out, no hosted material exists to take down.
		</p>
	</div>

	<section id="no-stored-content" class="ed-section hairline-bottom">
		<h2 class="ed-section-title">01. ZERO STORED CONTENT</h2>
		<p class="ed-copy">
			Unlike traditional file-hosting services, ShareEngine cannot inspect room URLs (which never
			expose decryption <span class="ed-mono">#hash</span> keys), browse directories, or retrieve past
			transfers. In-memory 6-digit PIN rooms coordinate temporary peer connections and auto-expire
			immediately after completion or inactivity.
		</p>
	</section>

	<section id="dmca-notice" class="ed-section hairline-bottom">
		<h2 class="ed-section-title">02. DMCA &amp; LIVE SESSION POLICY</h2>
		<p class="ed-copy">
			Because ShareEngine acts solely as a transient conduit without disk persistence, traditional URL
			takedown requests against completed transfers refer to rooms that no longer exist. However, if
			you observe active automated abuse, malware campaigns, or ongoing infrastructure misuse, contact
			our team immediately with exact UTC timestamps and observed behavior so server rate-limit or
			network controls can be enforced.
		</p>
	</section>

	<section id="contact" class="ed-section">
		<h2 class="ed-section-title">03. DISCLOSURE &amp; CONTACT</h2>
		<p class="ed-copy">
			Use the dedicated channels below for security disclosures, abuse notices, or source code audits:
		</p>

		<div class="contact-card flat-panel hairline-border">
			<HairlineRow
				label="Security Vulnerability Disclosure"
				sublabel="Coordinated reports for encryption, signaling, or worker isolation"
				value="security@shareengine.app"
				valueTone="signal"
			/>
			<HairlineRow
				label="Abuse / Legal Inquiries"
				sublabel="Active abuse escalation & compliance requests"
				value="abuse@shareengine.app"
			/>
			<HairlineRow
				label="General / Open-Source"
				sublabel="Inspect client workers & Rust zero-copy relay code"
				value="github.com/shareengine"
				valueTone="mute"
			/>
		</div>
	</section>
</EditorialPageLayout>

<style>
	.abuse-notice {
		padding: var(--space-lg) var(--space-xl);
		border-top: 3px solid var(--accent-orange);
		display: flex;
		flex-direction: column;
		gap: var(--space-sm);
	}

	.notice-head {
		display: inline-flex;
		align-items: center;
		gap: var(--space-sm);
	}

	.notice-kicker {
		color: var(--accent-orange);
		letter-spacing: 0.05em;
	}

	.ed-section {
		padding-bottom: var(--space-xl);
	}

	.ed-em {
		font-weight: 500;
		color: var(--text-primary);
	}

	.ed-mono {
		font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
		font-size: 14px;
		color: var(--text-primary);
	}

	.contact-card {
		padding: 0 var(--space-lg);
	}

	.contact-card :global(.row) {
		flex-wrap: wrap;
	}

	.contact-card :global(.row:last-child) {
		border-bottom: none;
	}
</style>
