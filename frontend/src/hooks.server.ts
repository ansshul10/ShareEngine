import type { Handle } from '@sveltejs/kit/hooks';

/**
 * Attaches COOP + COEP + CORP headers to SSR worker responses so
 * `self.crossOriginIsolated` enables `SharedArrayBuffer` uniformly across
 * Chromium, Firefox, and Safari/iOS 15.2+.
 */
export const handle: Handle = async ({ event, resolve }) => {
	const response = await resolve(event);
	const headers = new Headers(response.headers);
	headers.set('Cross-Origin-Opener-Policy', 'same-origin');
	headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
	headers.set('Cross-Origin-Resource-Policy', 'same-origin');
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers
	});
};
