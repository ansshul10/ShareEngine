<script lang="ts">
	import { goto } from '$app/navigation';
	import { onDestroy, onMount } from 'svelte';
	import jsQR from 'jsqr';

	interface Props {
		open: boolean;
		onClose: () => void;
	}

	let { open, onClose }: Props = $props();

	let videoEl: HTMLVideoElement | null = $state(null);
	let stream: MediaStream | null = null;
	let rafId: number | null = null;
	let scanError = $state<string | null>(null);
	let scanningStatus = $state<string>('ALIGN SHAREENGINE QR CODE INSIDE FRAME');

	interface BarcodeDetectorLike {
		detect(source: HTMLVideoElement): Promise<{ rawValue?: string }[]>;
	}

	function parseShareTarget(rawValue: string): string | null {
		const trimmed = rawValue.trim();
		if (!trimmed) return null;

		try {
			const url = trimmed.startsWith('http://') || trimmed.startsWith('https://')
				? new URL(trimmed)
				: new URL(trimmed.startsWith('/') ? trimmed : `/${trimmed}`, window.location.origin);

			const pathMatch = url.pathname.match(/\/(\d{6})$/);
			const hashKey = url.hash.replace(/^#/, '').trim();
			if (pathMatch && hashKey.length >= 20) {
				return `/${pathMatch[1]}#${hashKey}`;
			}
		} catch {
			// Fall back to direct regex extraction if raw string isn't a full URL
		}

		const fallback = trimmed.match(/(\d{6})#([A-Za-z0-9_-]{20,})/);
		if (fallback) {
			return `/${fallback[1]}#${fallback[2]}`;
		}
		return null;
	}

	function stopCamera(): void {
		if (rafId !== null) {
			cancelAnimationFrame(rafId);
			rafId = null;
		}
		if (stream) {
			for (const track of stream.getTracks()) {
				track.stop();
			}
			stream = null;
		}
		if (videoEl) {
			videoEl.srcObject = null;
		}
	}

	async function startCameraAndScan(): Promise<void> {
		if (!open || typeof navigator === 'undefined') return;
		scanError = null;
		scanningStatus = 'INITIALIZING CAMERA SENSOR...';

		if (!navigator.mediaDevices?.getUserMedia) {
			scanError = 'Camera access is not available on this device/browser.';
			return;
		}

		try {
			stream = await navigator.mediaDevices.getUserMedia({
				video: { facingMode: { ideal: 'environment' } },
				audio: false
			});

			if (!open) {
				stopCamera();
				return;
			}

			if (videoEl) {
				videoEl.srcObject = stream;
				await videoEl.play();
			}

			scanningStatus = 'SCANNING FOR SHAREENGINE ROOM QR...';

			const DetectorCtor = (
				window as unknown as {
					BarcodeDetector?: new (opts: { formats: string[] }) => BarcodeDetectorLike;
				}
			).BarcodeDetector;
			const nativeDetector =
				typeof DetectorCtor === 'function'
					? new DetectorCtor({ formats: ['qr_code'] })
					: null;

			const canvas = document.createElement('canvas');
			const ctx = canvas.getContext('2d', { willReadFrequently: true });
			let lastTick = 0;

			const tick = async (ts: number) => {
				if (!open || !videoEl || !stream) return;

				if (ts - lastTick >= 120 && videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
					lastTick = ts;
					let decoded: string | null = null;

					if (nativeDetector) {
						try {
							const codes = await nativeDetector.detect(videoEl);
							const hit = codes.find((c) => typeof c.rawValue === 'string' && c.rawValue.length > 0);
							if (hit?.rawValue) decoded = hit.rawValue;
						} catch {
							// Fall back gracefully to jsQR on the next line
						}
					}

					if (!decoded && ctx) {
						const width = videoEl.videoWidth;
						const height = videoEl.videoHeight;
						if (canvas.width !== width || canvas.height !== height) {
							canvas.width = width;
							canvas.height = height;
						}
						ctx.drawImage(videoEl, 0, 0, width, height);
						const imgData = ctx.getImageData(0, 0, width, height);
						const qr = jsQR(imgData.data, width, height, { inversionAttempts: 'dontInvert' });
						if (qr?.data) {
							decoded = qr.data;
						}
					}

					if (decoded) {
						const targetPath = parseShareTarget(decoded);
						if (targetPath) {
							stopCamera();
							onClose();
							await goto(targetPath);
							return;
						}
						scanningStatus = 'QR DETECTED · NOT A SHAREENGINE LINK';
					}
				}

				rafId = requestAnimationFrame((nextTs) => void tick(nextTs));
			};

			rafId = requestAnimationFrame((ts) => void tick(ts));
		} catch (err) {
			stopCamera();
			scanError =
				err instanceof DOMException && err.name === 'NotAllowedError'
					? 'Camera permission denied. Allow camera access in browser settings and retry.'
					: 'Unable to start camera preview.';
		}
	}

	$effect(() => {
		if (open) {
			void startCameraAndScan();
		} else {
			stopCamera();
		}
	});

	onMount(() => {
		if (open) void startCameraAndScan();
	});

	onDestroy(() => {
		stopCamera();
	});
</script>

{#if open}
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<div
		class="qr-scanner-backdrop"
		role="dialog"
		aria-modal="true"
		aria-label="Scan QR Link"
		tabindex="-1"
		onkeydown={(e) => {
			if (e.key === 'Escape') {
				stopCamera();
				onClose();
			}
		}}
		onclick={(e) => {
			if (e.target === e.currentTarget) {
				stopCamera();
				onClose();
			}
		}}
	>
		<div class="qr-scanner-sheet">
			<div class="qr-header">
				<span class="qr-title">SCAN SHAREENGINE QR</span>
				<button
					type="button"
					class="qr-close-btn"
					onclick={() => {
						stopCamera();
						onClose();
					}}
				>
					CLOSE
				</button>
			</div>

			<div class="qr-viewport">
				<!-- svelte-ignore a11y_media_has_caption -->
				<video bind:this={videoEl} class="qr-video" playsinline muted></video>
				<div class="qr-reticle" aria-hidden="true">
					<span class="corner tl"></span>
					<span class="corner tr"></span>
					<span class="corner bl"></span>
					<span class="corner br"></span>
				</div>
			</div>

			{#if scanError}
				<p class="qr-error">{scanError}</p>
			{:else}
				<p class="qr-status">{scanningStatus}</p>
			{/if}
		</div>
	</div>
{/if}

<style>
	.qr-scanner-backdrop {
		position: fixed;
		inset: 0;
		z-index: 95;
		background-color: color-mix(in srgb, var(--bg-canvas) 82%, transparent);
		backdrop-filter: blur(12px);
		-webkit-backdrop-filter: blur(12px);
		display: flex;
		align-items: center;
		justify-content: center;
		padding: var(--space-lg);
	}

	.qr-scanner-sheet {
		width: 100%;
		max-width: 420px;
		background-color: var(--bg-canvas);
		border: 1px solid var(--border-hairline);
		border-radius: 0px;
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
		padding: var(--space-lg);
	}

	.qr-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-md);
		border-bottom: 1px solid var(--border-hairline);
		padding-bottom: 10px;
	}

	.qr-title {
		font-family: var(--font-display);
		font-size: 26px;
		letter-spacing: 0.04em;
		line-height: 0.95;
		color: var(--text-primary);
	}

	.qr-close-btn {
		border: 1px solid var(--border-hairline);
		border-radius: var(--rounded-full);
		background-color: var(--bg-surface);
		color: var(--text-primary);
		padding: 6px 14px;
		font-family: var(--font-sans);
		font-size: 11px;
		font-weight: 500;
		letter-spacing: 0.05em;
		text-transform: uppercase;
		cursor: pointer;
	}

	.qr-viewport {
		position: relative;
		width: 100%;
		aspect-ratio: 1 / 1;
		background-color: #000000;
		border: 1px solid var(--border-hairline);
		border-radius: 0px;
		overflow: hidden;
	}

	.qr-video {
		width: 100%;
		height: 100%;
		object-fit: cover;
		display: block;
	}

	.qr-reticle {
		position: absolute;
		inset: 16%;
		pointer-events: none;
	}

	.corner {
		position: absolute;
		width: 24px;
		height: 24px;
		border-color: var(--accent-orange);
		border-style: solid;
		border-width: 0;
	}

	.tl {
		top: 0;
		left: 0;
		border-top-width: 2px;
		border-left-width: 2px;
	}

	.tr {
		top: 0;
		right: 0;
		border-top-width: 2px;
		border-right-width: 2px;
	}

	.bl {
		bottom: 0;
		left: 0;
		border-bottom-width: 2px;
		border-left-width: 2px;
	}

	.br {
		bottom: 0;
		right: 0;
		border-bottom-width: 2px;
		border-right-width: 2px;
	}

	.qr-status {
		font-size: 11px;
		font-weight: 500;
		letter-spacing: 0.06em;
		text-transform: uppercase;
		color: var(--text-muted);
		text-align: center;
	}

	.qr-error {
		font-size: 12px;
		font-weight: 500;
		color: var(--status-danger);
		text-align: center;
	}
</style>

