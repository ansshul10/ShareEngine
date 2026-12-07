<script lang="ts">
	import '../app.css';
	import DesktopShell from '#lib/components/desktop/DesktopShell.svelte';
	import MobileQrScanner from '#lib/components/mobile/MobileQrScanner.svelte';
	import MobileShell from '#lib/components/mobile/MobileShell.svelte';
	import { setShareUiContext, type ShareUiState } from '#lib/components/shared/ui-context.ts';
	import { checkBackendHealth, startSenderSession } from '#lib/engine/relay.ts';
	import { nearbyStore } from '#lib/stores/nearby.svelte.ts';
	import { themeStore } from '#lib/stores/theme.svelte.ts';
	import { viewport } from '#lib/stores/viewport.svelte.ts';
	import type { LayoutProps } from './$types';

	let { children }: LayoutProps = $props();

	const ui = $state<ShareUiState>({
		activeTab: 'send',
		stealthMode: false,
		swarmMode: false,
		passwordEnabled: false,
		roomPassword: '',
		burnAfterRead: false,
		ttlSecs: 900,
		maxDownloads: null,
		multiFileMode: 'queue',
		keepAliveEnabled: false,
		qrScannerOpen: false,
		selectedFiles: [],
		sharedTextDraft: '',
		backendOnline: false
	});

	setShareUiContext(ui);

	$effect(() => {
		const stopTheme = themeStore.subscribe();
		const stopViewport = viewport.subscribe();
		const stopNearby = nearbyStore.connect();

		void checkBackendHealth().then((ok) => {
			ui.backendOnline = ok;
		});
		const timer = setInterval(() => {
			void checkBackendHealth().then((ok) => {
				ui.backendOnline = ok;
			});
		}, 15_000);

		const handleSharedPayload = (payload: { files?: File[]; text?: string } | null) => {
			if (!payload) return;
			if (payload.files && payload.files.length > 0) {
				ui.activeTab = 'send';
				if (payload.files.length === 1) {
					ui.selectedFiles = [payload.files[0]];
					void startSenderSession(payload.files[0], {
						burnAfterRead: ui.burnAfterRead,
						stealthMode: ui.stealthMode,
						swarmMode: ui.swarmMode,
						password: ui.passwordEnabled ? ui.roomPassword : '',
						ttlSecs: ui.ttlSecs,
						maxDownloads: ui.maxDownloads
					});
				} else if (ui.multiFileMode === 'queue') {
					const queueFiles = payload.files.map((f, idx) => ({
						id: `q-${idx}-${f.name}`,
						name: f.name,
						path: f.name,
						file: f
					}));
					const totalBytes = payload.files.reduce((s, f) => s + f.size, 0);
					ui.selectedFiles = payload.files;
					void startSenderSession(
						{
							kind: 'queue',
							files: queueFiles,
							totalBytes
						},
						{
							burnAfterRead: ui.burnAfterRead,
							stealthMode: ui.stealthMode,
							swarmMode: ui.swarmMode,
							password: ui.passwordEnabled ? ui.roomPassword : '',
							ttlSecs: ui.ttlSecs,
							maxDownloads: ui.maxDownloads
						}
					);
				} else {
					const entries = payload.files.map((f) => ({ path: f.name, file: f }));
					const total = payload.files.reduce((s, f) => s + f.size, 0);
					ui.selectedFiles = payload.files;
					void startSenderSession(
						{
							kind: 'folder',
							entries,
							archiveName: `shared-${entries.length}-files`,
							rawTotalBytes: total
						},
						{
							burnAfterRead: ui.burnAfterRead,
							stealthMode: ui.stealthMode,
							swarmMode: ui.swarmMode,
							password: ui.passwordEnabled ? ui.roomPassword : '',
							ttlSecs: ui.ttlSecs,
							maxDownloads: ui.maxDownloads
						}
					);
				}
			} else if (payload.text) {
				ui.sharedTextDraft = payload.text;
				ui.activeTab = 'text';
			}
		};

		let shareChannel: BroadcastChannel | null = null;
		let swMessageListener: ((ev: MessageEvent) => void) | null = null;

		if (typeof window !== 'undefined') {
			if ('BroadcastChannel' in window) {
				shareChannel = new BroadcastChannel('shareengine-share-target');
				shareChannel.onmessage = (event) => {
					if (event.data?.type === 'SHARED_PAYLOAD') {
						handleSharedPayload(event.data.payload);
					}
				};
			}

			if ('serviceWorker' in navigator) {
				swMessageListener = (event: MessageEvent) => {
					if (event.data?.type === 'SHARED_PAYLOAD') {
						handleSharedPayload(event.data.payload);
					}
				};
				navigator.serviceWorker.addEventListener('message', swMessageListener);
				void navigator.serviceWorker
					.register('/sw.js', { scope: '/' })
					.then((reg) => {
						if (window.location.search.includes('shared=1')) {
							(navigator.serviceWorker.controller || reg.active)?.postMessage({
								type: 'CLAIM_SHARED_PAYLOAD'
							});
						}
					})
					.catch(() => {});
			}
		}

		return () => {
			stopTheme();
			stopViewport();
			stopNearby();
			clearInterval(timer);
			shareChannel?.close();
			if (swMessageListener && 'serviceWorker' in navigator) {
				navigator.serviceWorker.removeEventListener('message', swMessageListener);
			}
		};
	});
</script>

{#if viewport.isMobile}
	<MobileShell>
		{@render children()}
	</MobileShell>
	<MobileQrScanner open={ui.qrScannerOpen} onClose={() => (ui.qrScannerOpen = false)} />
{:else}
	<DesktopShell>
		{@render children()}
	</DesktopShell>
{/if}
