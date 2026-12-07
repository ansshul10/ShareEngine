const MOBILE_MAX_WIDTH = 767;

class ViewportStore {
	width = $state<number>(1280);
	isMobile = $state<boolean>(false);
	hydrated = $state<boolean>(false);

	get isDesktop(): boolean {
		return !this.isMobile;
	}

	sync(): void {
		if (typeof window === 'undefined') return;
		const nextWidth = window.innerWidth;
		this.width = nextWidth;
		this.isMobile = nextWidth <= MOBILE_MAX_WIDTH;
		this.hydrated = true;
	}

	subscribe(): () => void {
		if (typeof window === 'undefined') return () => {};

		this.sync();

		const mediaQuery = window.matchMedia(`(max-width: ${MOBILE_MAX_WIDTH}px)`);
		const handleChange = () => this.sync();

		mediaQuery.addEventListener('change', handleChange);
		window.addEventListener('resize', handleChange, { passive: true });

		return () => {
			mediaQuery.removeEventListener('change', handleChange);
			window.removeEventListener('resize', handleChange);
		};
	}
}

export const viewport = new ViewportStore();

