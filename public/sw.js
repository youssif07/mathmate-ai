// MathMate AI service worker.
// Freshness first: a page or a script is fetched from the network whenever the network answers, so a
// new deploy reaches the phone on the next load. The cache is only a fallback for offline use.
// Nothing cross-origin is touched, so the Google sign-in redirect, the Supabase calls and the KaTeX
// CDN behave exactly as they do without it.
const VERSION = 'v2';
const ASSET_CACHE = `mathmate-assets-${VERSION}`;
const PAGE_CACHE = `mathmate-pages-${VERSION}`;

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Drop every cache from an older version, so an old bundle can never be served again.
      const keep = new Set([ASSET_CACHE, PAGE_CACHE]);
      const names = await caches.keys();
      await Promise.all(
        names.filter((n) => n.startsWith('mathmate-') && !keep.has(n)).map((n) => caches.delete(n)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.indexOf('/auth/') !== -1) return;

  // Scripts and stylesheets carry the app code, so they are network-first with a cache fallback:
  // a stale bundle is worse than a slightly slower load.
  const isCode = /\.(?:js|css)$/i.test(url.pathname);
  const isStatic = /\/assets\/|\.(?:png|jpg|jpeg|svg|webp|woff2?)$/i.test(url.pathname);

  if (isCode || !isStatic) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(isCode ? ASSET_CACHE : PAGE_CACHE);
        try {
          const res = await fetch(req, { cache: 'no-store' });
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        } catch (err) {
          const hit = await cache.match(req);
          if (hit) return hit;
          throw err;
        }
      })(),
    );
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(ASSET_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    })(),
  );
});
