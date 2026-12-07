/* ShareEngine Service Worker — ReadableStream Saver Fallback + PWA Share Target */

const streamRegistry = new Map();
let pendingSharedPayload = null;

self.addEventListener('install', () => {
	self.skipWaiting();
});

self.addEventListener('activate', (event) => {
	event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
	const data = event.data;
	if (!data) return;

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

	const stream = new ReadableStream({
		start(controller) {
			port.onmessage = (msgEvent) => {
				const payload = msgEvent.data;
				if (!payload) return;

				if (payload.type === 'chunk' && payload.buffer) {
					controller.enqueue(new Uint8Array(payload.buffer));
				} else if (payload.type === 'end') {
					controller.close();
					port.close();
				} else if (payload.type === 'abort') {
					controller.error(new Error('Stream aborted'));
					port.close();
				}
			};
		},
		cancel() {
			port.postMessage({ type: 'cancelled' });
			port.close();
		}
	});

	const safeName = String(data.fileName || 'download.bin').replace(/["\\\r\n]/g, '_');
	const encodedName = encodeURIComponent(data.fileName || 'download.bin');
	const headers = new Headers({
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

self.addEventListener('fetch', (event) => {
	const url = new URL(event.request.url);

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
				return Response.redirect('/?shared=1', 303);
			})()
		);
		return;
	}

	const entry = streamRegistry.get(url.pathname);
	if (!entry) return;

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
});
