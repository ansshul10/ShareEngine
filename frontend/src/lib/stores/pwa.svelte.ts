export interface BeforeInstallPromptEvent extends Event {
	readonly platforms: string[];
	readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
	prompt(): Promise<void>;
}

const BANNER_DISMISS_KEY = 'shareengine-pwa-banner-dismissed';

class PwaStore {
	isStandalone = $state<boolean>(false);
	canInstall = $state<boolean>(false);
	isIosSafari = $state<boolean>(false);
	updateAvailable = $state<boolean>(false);
	iosGuideOpen = $state<boolean>(false);
	bannerDismissed = $state<boolean>(false);

	private deferredPrompt: BeforeInstallPromptEvent | null = null;
	private registration: ServiceWorkerRegistration | null = null;
	private waitingWorker: ServiceWorker | null = null;
	private reloadOnControllerChange = false;

	private detectStandalone(): boolean {
		if (typeof window === 'undefined') return false;
		const displayStandalone =
			typeof window.matchMedia === 'function' &&
			window.matchMedia('(display-mode: standalone)').matches;
		const iosStandalone =
			'standalone' in navigator &&
			Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
		return Boolean(displayStandalone || iosStandalone);
	}

	private detectIosSafari(standalone: boolean): boolean {
		if (typeof navigator === 'undefined' || standalone) return false;
		const ua = navigator.userAgent || '';
		const isIosDevice =
			/iPhone|iPad|iPod/i.test(ua) ||
			(/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
		if (!isIosDevice) return false;
		const isAltBrowser = /CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(ua);
		return /Safari/i.test(ua) && !isAltBrowser;
	}

	private syncEnvironment(): void {
		if (typeof window === 'undefined') return;
		this.isStandalone = this.detectStandalone();
		this.isIosSafari = this.detectIosSafari(this.isStandalone);
		document.documentElement.dataset.standalone = this.isStandalone ? 'true' : 'false';
		if (this.isStandalone) {
			this.canInstall = false;
			this.iosGuideOpen = false;
		}
	}

	async promptInstall(): Promise<'accepted' | 'dismissed' | 'ios' | 'unavailable'> {
		if (this.isStandalone) return 'unavailable';
		if (this.deferredPrompt) {
			const promptEvent = this.deferredPrompt;
			this.deferredPrompt = null;
			this.canInstall = false;
			try {
				await promptEvent.prompt();
				const choice = await promptEvent.userChoice;
				return choice.outcome;
			} catch {
				return 'dismissed';
			}
		}

		if (this.isIosSafari) {
			this.iosGuideOpen = true;
			return 'ios';
		}

		return 'unavailable';
	}

	openIosGuide(): void {
		if (!this.isStandalone) {
			this.iosGuideOpen = true;
		}
	}

	closeIosGuide(): void {
		this.iosGuideOpen = false;
	}

	dismissBanner(): void {
		this.bannerDismissed = true;
		this.iosGuideOpen = false;
		if (typeof window !== 'undefined') {
			try {
				window.sessionStorage.setItem(BANNER_DISMISS_KEY, '1');
			} catch {
				// Ignore restricted storage
			}
		}
	}

	applyUpdate(): void {
		const target = this.waitingWorker ?? this.registration?.waiting ?? null;
		this.updateAvailable = false;
		if (!target) {
			if (typeof window !== 'undefined') {
				window.location.reload();
			}
			return;
		}
		this.reloadOnControllerChange = true;
		target.postMessage({ type: 'SKIP_WAITING' });
	}

	subscribe(onRegistration?: (reg: ServiceWorkerRegistration) => void): () => void {
		if (typeof window === 'undefined') return () => {};

		this.syncEnvironment();
		try {
			this.bannerDismissed = window.sessionStorage.getItem(BANNER_DISMISS_KEY) === '1';
		} catch {
			// Ignore restricted storage
		}

		const standaloneMedia =
			typeof window.matchMedia === 'function'
				? window.matchMedia('(display-mode: standalone)')
				: null;

		const handleStandaloneChange = () => {
			this.syncEnvironment();
		};

		const handleBeforeInstallPrompt = (event: Event) => {
			const promptEvent = event as BeforeInstallPromptEvent;
			promptEvent.preventDefault();
			this.deferredPrompt = promptEvent;
			this.canInstall = !this.isStandalone;
		};

		const handleAppInstalled = () => {
			this.deferredPrompt = null;
			this.canInstall = false;
			this.iosGuideOpen = false;
			this.syncEnvironment();
		};

		const handleVisibilityChange = () => {
			if (document.visibilityState === 'visible' && this.registration) {
				void this.registration.update().catch(() => {});
			}
		};

		let reloading = false;
		const handleControllerChange = () => {
			if (!this.reloadOnControllerChange || reloading) return;
			reloading = true;
			window.location.reload();
		};

		standaloneMedia?.addEventListener('change', handleStandaloneChange);
		window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
		window.addEventListener('appinstalled', handleAppInstalled);
		document.addEventListener('visibilitychange', handleVisibilityChange);

		let active = true;
		let updateFoundCleanup: (() => void) | null = null;

		if ('serviceWorker' in navigator) {
			navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);
			void navigator.serviceWorker
				.register('/sw.js', { scope: '/' })
				.then((reg) => {
					if (!active) return;
					this.registration = reg;
					onRegistration?.(reg);

					if (reg.waiting && navigator.serviceWorker.controller) {
						this.waitingWorker = reg.waiting;
						this.updateAvailable = true;
					}

					const onUpdateFound = () => {
						const installing = reg.installing;
						if (!installing) return;
						const onStateChange = () => {
							if (installing.state === 'installed' && navigator.serviceWorker.controller) {
								this.waitingWorker = reg.waiting ?? installing;
								this.updateAvailable = true;
							}
						};
						installing.addEventListener('statechange', onStateChange);
					};

					reg.addEventListener('updatefound', onUpdateFound);
					updateFoundCleanup = () => reg.removeEventListener('updatefound', onUpdateFound);
				})
				.catch(() => {});
		}

		return () => {
			active = false;
			updateFoundCleanup?.();
			standaloneMedia?.removeEventListener('change', handleStandaloneChange);
			window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
			window.removeEventListener('appinstalled', handleAppInstalled);
			document.removeEventListener('visibilitychange', handleVisibilityChange);
			if ('serviceWorker' in navigator) {
				navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
			}
		};
	}
}

export const pwaStore = new PwaStore();

