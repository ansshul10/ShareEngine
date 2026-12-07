<script lang="ts">
	import AccordionRow from '#lib/components/shared/AccordionRow.svelte';
	import EditorialPageLayout from '#lib/components/shared/EditorialPageLayout.svelte';
</script>

<EditorialPageLayout title="HOW IT WORKS & FAQ" kicker="GUIDE & TROUBLESHOOTING">
	<section id="limits" class="ed-section">
		<span class="type-caption-sm faq-group-kicker">SIZE, RESUME &amp; PERFORMANCE</span>
		<div class="faq-group hairline-top">
			<AccordionRow question="Is there any file size limit?" defaultOpen>
				<p>
					No hard size limit. Files are sliced into adaptive 64 KB to 512 KB chunks inside Web Workers
					and streamed directly to the receiver’s hard disk via the File System Access API
					(<code>showSaveFilePicker()</code>) or our Service Worker <code>ReadableStream</code> fallback
					(<code>sw.js</code>), avoiding multi-gigabyte RAM spikes.
				</p>
			</AccordionRow>

			<AccordionRow question="What happens if my internet disconnects mid-transfer?">
				<p>
					ShareEngine protects active sessions with a 30-second Auto-Resume grace window. If your Wi-Fi
					drops or switches briefly, the client reconnects automatically and resumes from
					<code>lastReceivedChunkIndex + 1</code> so multi-GB transfers don’t restart from zero.
				</p>
			</AccordionRow>
		</div>
	</section>

	<section id="privacy-routing" class="ed-section">
		<span class="type-caption-sm faq-group-kicker">PRIVACY, IP MASKING &amp; LOCAL NETWORK</span>
		<div class="faq-group hairline-top">
			<AccordionRow question="How does Stealth Mode hide my IP?">
				<p>
					By default, ShareEngine establishes direct WebRTC peer connections so file bytes bypass our
					server. When you enable <strong>Hide My IP (Stealth Relay)</strong>, WebRTC is bypassed
					completely—peers never exchange IP candidates, and encrypted binary frames flow solely
					through our zero-copy Rust relay.
				</p>
			</AccordionRow>

			<AccordionRow question="How does Local LAN (Nearby) work without using internet data?">
				<p>
					Devices on the same Wi-Fi or local network connect to <code>/ws/nearby</code> and discover
					each other automatically by anonymous device names (AirDrop style). Once you send a 1-tap
					invite, WebRTC establishes a direct local host connection over your router at full LAN speed
					(often 50–100+ MB/s) without uploading bytes to the internet.
				</p>
			</AccordionRow>
		</div>
	</section>

	<section id="workflow" class="ed-section">
		<span class="type-caption-sm faq-group-kicker">BROWSER SESSIONS, SWARM &amp; FOLDERS</span>
		<div class="faq-group hairline-top">
			<AccordionRow question="Can I close my browser tab while sending?">
				<p>
					No. Because ShareEngine stores zero files on any server, your browser is the source stream.
					Both sender and receiver must stay online during transfer—or enable <strong>Swarm Mode</strong>
					so multiple connected receivers can cache and share chunks with each other simultaneously.
				</p>
			</AccordionRow>

			<AccordionRow question="How does Folder Transfer work?">
				<p>
					Dragging a folder or clicking <strong>SELECT FOLDER</strong> scans directory entries locally
					and streams a valid <code>.zip</code> archive on the fly inside <code>zip.worker.ts</code>
					with backpressure pause/resume—so entire project directories stream live without pre-building
					a massive archive in RAM or disk first.
				</p>
			</AccordionRow>
		</div>
	</section>
</EditorialPageLayout>

<style>
	.ed-section {
		gap: var(--space-md);
	}

	.faq-group-kicker {
		color: var(--accent-orange);
		letter-spacing: 0.05em;
	}

	.faq-group {
		display: flex;
		flex-direction: column;
	}

	.faq-group :global(code) {
		font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
		font-size: 14px;
		color: var(--text-primary);
	}

	.faq-group :global(strong) {
		font-weight: 500;
		color: var(--text-primary);
	}
</style>

