<script lang="ts">
	import '../app.css';
	import DesktopShell from '#lib/components/desktop/DesktopShell.svelte';
	import MobileQrScanner from '#lib/components/mobile/MobileQrScanner.svelte';
	import MobileShell from '#lib/components/mobile/MobileShell.svelte';
	import { setShareUiContext, type ShareUiState } from '#lib/components/shared/ui-context.ts';
	import { checkBackendHealth, startSenderSession } from '#lib/engine/relay.ts';
	import { nearbyStore } from '#lib/stores/nearby.svelte.ts';
	import { pwaStore } from '#lib/stores/pwa.svelte.ts';
	import { themeStore } from '#lib/stores/theme.svelte.ts';
	import { viewport } from '#lib/stores/viewport.svelte.ts';
	import type { LayoutProps } from './$types';

	let { children }: LayoutProps = $props();

	const ui = $state<ShareUiState>({
		activeTab: 'send',
		stealthMode: false,
		swarmMode: false,
		pqDoubleLock: false,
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
						pqDoubleLock: ui.pqDoubleLock,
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
							pqDoubleLock: ui.pqDoubleLock,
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
							pqDoubleLock: ui.pqDoubleLock,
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
		let stopPwa: (() => void) | null = null;
		let preventGesture: ((ev: Event) => void) | null = null;

		if (typeof window !== 'undefined') {
			preventGesture = (ev: Event) => {
				if (viewport.isMobile) {
					ev.preventDefault();
				}
			};
			document.addEventListener('gesturestart', preventGesture, { passive: false });
			document.addEventListener('gesturechange', preventGesture, { passive: false });
			const params = new URLSearchParams(window.location.search);
			const tabParam = params.get('tab');
			if (
				tabParam === 'send' ||
				tabParam === 'receive' ||
				tabParam === 'nearby' ||
				tabParam === 'text' ||
				tabParam === 'receipts'
			) {
				ui.activeTab = tabParam;
			}

			const launchQueueApi = (
				window as Window & {
					launchQueue?: {
						setConsumer(
							consumer: (params: {
								files?: Array<{ getFile(): Promise<File> }>;
							}) => void | Promise<void>
						): void;
					};
				}
			).launchQueue;
			launchQueueApi?.setConsumer(async (launchParams) => {
				if (!launchParams?.files || launchParams.files.length === 0) return;
				const files = await Promise.all(launchParams.files.map((handle) => handle.getFile()));
				if (files.length > 0) {
					handleSharedPayload({ files });
				}
			});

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
			}

			stopPwa = pwaStore.subscribe((reg) => {
				if (window.location.search.includes('shared=1')) {
					(navigator.serviceWorker.controller || reg.active)?.postMessage({
						type: 'CLAIM_SHARED_PAYLOAD'
					});
				}
			});
		}

		return () => {
			stopTheme();
			stopViewport();
			stopNearby();
			stopPwa?.();
			clearInterval(timer);
			shareChannel?.close();
			if (preventGesture && typeof document !== 'undefined') {
				document.removeEventListener('gesturestart', preventGesture);
				document.removeEventListener('gesturechange', preventGesture);
			}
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
