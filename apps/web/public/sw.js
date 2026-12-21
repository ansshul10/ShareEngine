/* ShareEngine Hand-Written Service Worker (Phase 2+) */
const BUILD_ID = "__SE_BUILD_ID__";
const SHELL_CACHE = `se-shell-${BUILD_ID}`;
const ASSET_CACHE = "se-assets-v2";
const PRECACHE_URLS = ["/offline.html", "/manifest.webmanifest", "/favicon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then(async (cache) => {
        const homeRes = await fetch(new Request("/", { cache: "reload" })).catch(() => null);
        if (homeRes && homeRes.ok) {
          await cache.put("/", homeRes);
        }
        await cache.addAll(PRECACHE_URLS);
      })
      .catch(() => {}),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k !== SHELL_CACHE && k !== ASSET_CACHE)
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    void self.skipWaiting();
  }
});

async function storeShareTargetPayload(formData) {
  const files = formData.getAll("files").filter((entry) => entry instanceof File);
  const title = String(formData.get("title") || "");
  const text = String(formData.get("text") || "");
  const url = String(formData.get("url") || "");

  await new Promise((resolve) => {
    const req = indexedDB.open("se_share_target_v1", 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains("drafts")) {
        req.result.createObjectStore("drafts");
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction("drafts", "readwrite");
      tx.objectStore("drafts").put({ files, title, text, url, ts: Date.now() }, "latest");
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    };
    req.onerror = () => resolve();
  });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  if (url.origin !== self.location.origin) {
    return;
  }

  // Handle Web Share Target POST submission cleanly
  if (req.method === "POST" && url.pathname === "/share-target") {
    event.respondWith(
      (async () => {
        try {
          const fd = await req.formData();
          await storeShareTargetPayload(fd);
        } catch {
          // ignore malformed share payload
        }
        return Response.redirect("/?shared=1", 303);
      })(),
    );
    return;
  }

  if (req.method !== "GET") {
    return;
  }

  // Never serve stale /sw.js or /version.json from cache
  if (url.pathname === "/sw.js" || url.pathname === "/version.json") {
    return;
  }

  // Immutable hashed assets, subsetted fonts, WASM, and icons -> cache-first
  if (
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/fonts/") ||
    url.pathname.startsWith("/icons/") ||
    url.pathname.endsWith(".wasm")
  ) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(ASSET_CACHE);
        const cached = await cache.match(req);
        if (cached) return cached;
        const fresh = await fetch(req);
        if (fresh.ok) {
          void cache.put(req, fresh.clone());
        }
        return fresh;
      })(),
    );
    return;
  }

  // Navigation HTML shell -> stale-while-revalidate with offline explanation fallback
  if (req.mode === "navigate") {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        const cached = await cache.match("/");
        const networkPromise = fetch(req)
          .then((resp) => {
            if (resp.ok) {
              void cache.put("/", resp.clone());
            }
            return resp;
          })
          .catch(() => null);

        if (cached) {
          void networkPromise;
          return cached;
        }
        const net = await networkPromise;
        if (net) return net;
        const offline = await cache.match("/offline.html");
        return (
          offline ||
          new Response(
            "ShareEngine needs the network only to find devices on your Wi-Fi.",
            { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } },
          )
        );
      })(),
    );
  }
});

