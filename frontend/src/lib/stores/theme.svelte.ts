export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const THEME_STORAGE_KEY = 'shareengine-theme';

class ThemeStore {
	mode = $state<ThemeMode>('system');
	systemPrefersDark = $state<boolean>(false);

	resolvedTheme = $derived<ResolvedTheme>(
		this.mode === 'system' ? (this.systemPrefersDark ? 'dark' : 'light') : this.mode
	);

	private applyToDom(resolved: ResolvedTheme): void {
		if (typeof document === 'undefined') return;
		document.documentElement.dataset.theme = resolved;
		const meta = document.querySelector('meta[name="theme-color"]');
		if (meta) {
			meta.setAttribute('content', resolved === 'dark' ? '#111111' : '#ffffff');
		}
	}

	syncFromEnvironment(): void {
		if (typeof window === 'undefined') return;
		try {
			const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
			if (saved === 'light' || saved === 'dark' || saved === 'system') {
				this.mode = saved;
			}
		} catch {
			// Ignore storage errors in restricted environments
		}
		if (typeof window.matchMedia === 'function') {
			this.systemPrefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
		}
		this.applyToDom(this.resolvedTheme);
	}

	setMode(next: ThemeMode): void {
		this.mode = next;
		if (typeof window !== 'undefined') {
			try {
				window.localStorage.setItem(THEME_STORAGE_KEY, next);
			} catch {
				// Ignore storage errors in restricted environments
			}
		}
		this.applyToDom(this.resolvedTheme);
	}

	toggle(): void {
		const next: ResolvedTheme = this.resolvedTheme === 'dark' ? 'light' : 'dark';
		this.setMode(next);
	}

	subscribe(): () => void {
		if (typeof window === 'undefined') return () => {};

		this.syncFromEnvironment();

		const mediaQuery =
			typeof window.matchMedia === 'function'
				? window.matchMedia('(prefers-color-scheme: dark)')
				: null;

		const handleMediaChange = (event: MediaQueryListEvent) => {
			this.systemPrefersDark = event.matches;
			if (this.mode === 'system') {
				this.applyToDom(this.resolvedTheme);
			}
		};

		const handleStorage = (event: StorageEvent) => {
			if (event.key !== THEME_STORAGE_KEY) return;
			this.syncFromEnvironment();
		};

		mediaQuery?.addEventListener('change', handleMediaChange);
		window.addEventListener('storage', handleStorage);

		return () => {
			mediaQuery?.removeEventListener('change', handleMediaChange);
			window.removeEventListener('storage', handleStorage);
		};
	}
}

export const themeStore = new ThemeStore();

