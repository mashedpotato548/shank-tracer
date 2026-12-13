// Offline shell: everything the app needs is cached on first visit. The page itself is fetched
// fresh whenever the network answers, so a new version shows at the next launch.
const CACHE = 'shank-tracer-v3';

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(['./', './manifest.webmanifest', './icon.svg'])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  // The version stamp is how an open copy learns of a newer one: never answered from the cache.
  if (url.pathname.endsWith('/version.json')) return;
  if (req.mode === 'navigate') {
    // The page: from the network, by plain address, whatever the browser holds; the cached copy
    // only when there is no network.
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        try {
          const res = await fetch(url.pathname, { cache: 'no-store' });
          if (!res.ok) throw new Error('bad answer');
          const page = res.redirected ? new Response(await res.blob(), { status: res.status, headers: res.headers }) : res;
          cache.put('./', page.clone());
          return page;
        } catch {
          return (await cache.match('./')) ?? Response.error();
        }
      }),
    );
    return;
  }
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(req);
      const fresh = fetch(req)
        .then((res) => {
          if (res.ok) cache.put(req, res.clone());
          return res;
        })
        .catch(() => hit);
      return hit || fresh;
    }),
  );
});
