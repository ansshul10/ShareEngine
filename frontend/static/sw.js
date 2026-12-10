/* ShareEngine Enterprise Service Worker
 * - Versioned App Shell Cache (shareengine-app-v3.0.2)
 * - Virtual Streaming Downloads (/__shareengine_stream/* + REGISTER_STREAM ACK)
 * - OS Share Target Interception (POST /share-target + CLAIM_SHARED_PAYLOAD)
 * - Graceful SKIP_WAITING update lifecycle & COOP/COEP header parity
 */

const CACHE_NAME = 'shareengine-app-v3.0.2';
const PRECACHE_URLS = [
	'/offline.html',
	'/manifest.json',
	'/icon.svg',
	'/favicon-32x32.png',
	'/icon-192.png',
	'/icon-512.png',
	'/apple-touch-icon.png',
	'/fonts/bebas-neue-latin-400.woff2',
	'/fonts/inter-latin-400.woff2',
	'/fonts/inter-latin-500.woff2',
	'/fonts/inter-latin-600.woff2',
	'/fonts/inter-latin-700.woff2'
];

const STATIC_SHELL_PATHS = new Set([
	'/manifest.json',
	'/icon.svg',
	'/favicon-32x32.png',
	'/icon-192.png',
	'/icon-512.png',
	'/icon-maskable-192.png',
	'/icon-maskable-512.png',
	'/apple-touch-icon.png',
	'/offline.html',
	'/fonts/bebas-neue-latin-400.woff2',
	'/fonts/inter-latin-400.woff2',
	'/fonts/inter-latin-500.woff2',
	'/fonts/inter-latin-600.woff2',
	'/fonts/inter-latin-700.woff2'
]);

function withCoepHeaders(baseHeaders) {
	const headers = new Headers(baseHeaders || undefined);
	headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
	headers.set('Cross-Origin-Resource-Policy', 'same-origin');
	return headers;
}

const streamRegistry = new Map();
let pendingSharedPayload = null;

async function cacheCleanEntry(cache, url) {
	try {
		const response = await fetch(url, { cache: 'reload' });
		if (!response || !response.ok) return;
		if (response.redirected) {
			const body = await response.arrayBuffer();
			const headers = withCoepHeaders(response.headers);
			await cache.put(
				url,
				new Response(body, {
					status: response.status,
					statusText: response.statusText,
					headers
				})
			);
			return;
		}
		await cache.put(url, response);
	} catch {
		// Ignore transient precache failure on individual asset
	}
}

self.addEventListener('install', (event) => {
	// Do NOT call self.skipWaiting() unconditionally so active transfers are never interrupted.
	event.waitUntil(
		caches
			.open(CACHE_NAME)
			.then((cache) => Promise.all(PRECACHE_URLS.map((url) => cacheCleanEntry(cache, url))))
			.catch(() => {})
	);
});

self.addEventListener('activate', (event) => {
	event.waitUntil(
		(async () => {
			const keys = await caches.keys();
			await Promise.all(
				keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
			);
			await self.clients.claim();
		})()
	);
});

self.addEventListener('message', (event) => {
	const data = event.data;
	if (!data) return;

	if (data.type === 'SKIP_WAITING') {
		void self.skipWaiting();
		return;
	}

	if (data.type === 'CLAIM_SHARED_PAYLOAD') {
		const payload = pendingSharedPayload;
		pendingSharedPayload = null;
		if (event.source && 'postMessage' in event.source) {
			event.source.postMessage({ type: 'SHARED_PAYLOAD', payload });
		}
		return;
	}

	if (data.type !== 'REGISTER_STREAM') return;

	const port = event.ports && event.ports[0];
	if (!port) return;

	let deferredAckBytes = 0;
	let streamClosed = false;
	const flushSwAck = (ctrl) => {
		if (streamClosed || deferredAckBytes <= 0) return;
		if (ctrl.desiredSize === null || ctrl.desiredSize > 0) {
			const ack = deferredAckBytes;
			deferredAckBytes = 0;
			try {
				port.postMessage({ type: 'sw_ack', bytes: ack });
			} catch {
				// Ignore if port already closed
			}
		}
	};

	const stream = new ReadableStream(
		{
			start(controller) {
				port.onmessage = (msgEvent) => {
					const payload = msgEvent.data;
					if (!payload || streamClosed) return;

					if (payload.type === 'chunk' && payload.buffer) {
						const view = new Uint8Array(payload.buffer);
						controller.enqueue(view);
						deferredAckBytes += view.byteLength;
						flushSwAck(controller);
					} else if (payload.type === 'end') {
						streamClosed = true;
						controller.close();
						port.close();
					} else if (payload.type === 'abort') {
						streamClosed = true;
						controller.error(new Error('Stream aborted'));
						port.close();
					}
				};
			},
			pull(controller) {
				flushSwAck(controller);
			},
			cancel() {
				streamClosed = true;
				try {
					port.postMessage({ type: 'cancelled' });
					port.close();
				} catch {
					// Ignore closed port errors on cancel
				}
			}
		},
		new ByteLengthQueuingStrategy({ highWaterMark: 4 * 1024 * 1024 })
	);

	const safeName = String(data.fileName || 'download.bin').replace(/["\\\r\n]/g, '_');
	const encodedName = encodeURIComponent(data.fileName || 'download.bin');
	const headers = withCoepHeaders({
		'Content-Type': data.mimeType || 'application/octet-stream',
		'Content-Disposition': `attachment; filename="${safeName}"; filename*=UTF-8''${encodedName}`,
		'Cache-Control': 'no-store'
	});

	if (typeof data.fileSize === 'number' && data.fileSize >= 0) {
		headers.set('Content-Length', String(data.fileSize));
	}

	const cleanupTimer = setTimeout(() => {
		if (streamRegistry.delete(data.urlPath)) {
			try {
				port.postMessage({ type: 'cancelled' });
				port.close();
			} catch {
				// Ignore closed port errors during expiry cleanup
			}
		}
	}, 60_000);

	streamRegistry.set(data.urlPath, { stream, headers, cleanupTimer });
	port.postMessage({ type: 'ack', ok: true });
});

function isCacheExcludedPath(pathname) {
	return (
		pathname === '/sw.js' ||
		pathname === '/share-target' ||
		pathname.startsWith('/api/') ||
		pathname.startsWith('/ws/') ||
		pathname.startsWith('/wt/') ||
		pathname.startsWith('/__shareengine_stream/')
	);
}

self.addEventListener('fetch', (event) => {
	const url = new URL(event.request.url);

	// 1. OS Share Target POST handler
	if (event.request.method === 'POST' && url.pathname === '/share-target') {
		event.respondWith(
			(async () => {
				try {
					const formData = await event.request.formData();
					const files = formData
						.getAll('files')
						.filter((item) => item instanceof File);
					const title = String(formData.get('title') || '');
					const text = String(formData.get('text') || '');
					const sharedUrl = String(formData.get('url') || '');

					pendingSharedPayload = {
						files,
						text: [title, text, sharedUrl].filter(Boolean).join('\n').trim()
					};

					if (typeof BroadcastChannel !== 'undefined') {
						const ch = new BroadcastChannel('shareengine-share-target');
						ch.postMessage({ type: 'SHARED_PAYLOAD', payload: pendingSharedPayload });
						ch.close();
					}
				} catch {
					// Ignore malformed share target form payloads
				}
				return new Response(null, {
					status: 303,
					headers: withCoepHeaders({ Location: '/?shared=1' })
				});
			})()
		);
		return;
	}

	// 2. Virtual streaming downloads (ReadableStream bridge)
	const entry = streamRegistry.get(url.pathname);
	if (entry) {
		if (entry.cleanupTimer) {
			clearTimeout(entry.cleanupTimer);
		}
		streamRegistry.delete(url.pathname);
		event.respondWith(
			new Response(entry.stream, {
				status: 200,
				headers: entry.headers
			})
		);
		return;
	}

	// 3. Never cache non-GET, cross-origin, API, WebSocket, WebTransport, or stream paths
	if (
		event.request.method !== 'GET' ||
		url.origin !== self.location.origin ||
		isCacheExcludedPath(url.pathname)
	) {
		return;
	}

	// 4. Navigation requests: Network-First with /offline.html fallback
	if (event.request.mode === 'navigate') {
		event.respondWith(
			(async () => {
				try {
					return await fetch(event.request);
				} catch {
					const cachedOffline = await caches.match('/offline.html');
					if (cachedOffline) {
						if (cachedOffline.redirected || !cachedOffline.headers.get('Cross-Origin-Embedder-Policy')) {
							return new Response(cachedOffline.body, {
								status: cachedOffline.status,
								statusText: cachedOffline.statusText,
								headers: withCoepHeaders(cachedOffline.headers)
							});
						}
						return cachedOffline;
					}
					return new Response('Offline — reconnect to transfer.', {
						status: 503,
						headers: withCoepHeaders({ 'Content-Type': 'text/plain; charset=utf-8' })
					});
				}
			})()
		);
		return;
	}

	// 5. Immutable content-hashed build assets: Cache-First
	if (url.pathname.startsWith('/_app/immutable/')) {
		event.respondWith(
			(async () => {
				const cache = await caches.open(CACHE_NAME);
				const cached = await cache.match(event.request);
				if (cached) return cached;
				const response = await fetch(event.request);
				if (response && response.ok && response.type === 'basic') {
					void cache.put(event.request, response.clone());
				}
				return response;
			})()
		);
		return;
	}

	// 6. Core static shell icons & manifest: Stale-While-Revalidate
	if (STATIC_SHELL_PATHS.has(url.pathname)) {
		event.respondWith(
			(async () => {
				const cache = await caches.open(CACHE_NAME);
				const cached = await cache.match(event.request);
				const networkPromise = fetch(event.request)
					.then((response) => {
						if (response && response.ok && response.type === 'basic') {
							void cache.put(event.request, response.clone());
						}
						return response;
					})
					.catch(() => null);

				if (cached) {
					event.waitUntil(networkPromise);
					return cached;
				}
				const networkResp = await networkPromise;
				return networkResp || fetch(event.request);
			})()
		);
	}
});
