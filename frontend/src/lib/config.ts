const PROD_DEFAULT_API_URL = 'https://api.yourdomain.com';
const PROD_DEFAULT_WS_URL = 'wss://api.yourdomain.com';
const DEV_DEFAULT_HOST = 'localhost';
const DEV_DEFAULT_PORT = '8080';

function stripTrailingSlashes(url: string): string {
	return url.replace(/\/+$/, '');
}

function httpToWs(url: string): string {
	return url.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
}

function wsToHttp(url: string): string {
	return url.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
}

function resolveDefaultUrls(): { httpBase: string; wsBase: string } {
	if (import.meta.env.DEV) {
		if (typeof window !== 'undefined') {
			const isHttps = window.location.protocol === 'https:';
			const httpProto = isHttps ? 'https:' : 'http:';
			const wsProto = isHttps ? 'wss:' : 'ws:';
			const host = window.location.hostname || DEV_DEFAULT_HOST;
			return {
				httpBase: `${httpProto}//${host}:${DEV_DEFAULT_PORT}`,
				wsBase: `${wsProto}//${host}:${DEV_DEFAULT_PORT}`
			};
		}

		return {
			httpBase: `http://${DEV_DEFAULT_HOST}:${DEV_DEFAULT_PORT}`,
			wsBase: `ws://${DEV_DEFAULT_HOST}:${DEV_DEFAULT_PORT}`
		};
	}

	return {
		httpBase: PROD_DEFAULT_API_URL,
		wsBase: PROD_DEFAULT_WS_URL
	};
}

export function getBackendUrls(): { httpBase: string; wsBase: string } {
	const rawApi = (
		(import.meta.env.VITE_API_URL as string | undefined) ||
		(import.meta.env.VITE_BACKEND_URL as string | undefined)
	)?.trim();
	const rawWs = (import.meta.env.VITE_WS_URL as string | undefined)?.trim();

	if (rawApi && rawWs) {
		return {
			httpBase: stripTrailingSlashes(rawApi),
			wsBase: stripTrailingSlashes(rawWs)
		};
	}

	if (rawApi) {
		const normalized = stripTrailingSlashes(rawApi);
		return {
			httpBase: normalized,
			wsBase: httpToWs(normalized)
		};
	}

	if (rawWs) {
		const normalized = stripTrailingSlashes(rawWs);
		return {
			httpBase: wsToHttp(normalized),
			wsBase: normalized
		};
	}

	return resolveDefaultUrls();
}

export function getApiBaseUrl(): string {
	return getBackendUrls().httpBase;
}

export function getWsBaseUrl(): string {
	return getBackendUrls().wsBase;
}

export function getWtBaseUrl(): string | null {
	const rawWt = (import.meta.env.VITE_WT_URL as string | undefined)?.trim();
	if (!rawWt) return null;
	return stripTrailingSlashes(rawWt);
}

export function getIceConfigUrl(): string {
	return `${getApiBaseUrl()}/api/ice`;
}

export function getNearbyWsUrl(): string {
	return `${getWsBaseUrl()}/ws/nearby`;
}

