// MathMate AI service worker.
// Freshness first: a page or a script is fetched from the network whenever the network answers, so a
// new deploy reaches the phone on the next load. The cache is only a fallback for offline use.
// Nothing cross-origin is touched, so the Google sign-in redirect, the Supabase calls and the KaTeX
// CDN behave exactly as they do without it.
const VERSION = 'v3';
const ASSET_CACHE = `mathmate-assets-${VERSION}`;
const PAGE_CACHE = `mathmate-pages-${VERSION}`;

const SHELL_URL = new URL('./index.html', self.location).href;

self.addEventListener('install', (event) => {
  // Keep a copy of the shell itself, so a returning student gets the page frame from disk
  // without waiting for the network at all.
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(PAGE_CACHE);
        const res = await fetch(SHELL_URL, { cache: 'no-store' });
        if (res && res.ok) await cache.put(SHELL_URL, res.clone());
      } catch (e) {
        // offline during install: the first navigation will fill it
      }
      await self.skipWaiting();
    })(),
  );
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

  // A page load is answered from the cache first and refreshed in the background, so the app
  // shell appears at once even on a connection that is barely moving. The next visit picks up
  // whatever the refresh brought back.
  const isPage = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
  if (isPage) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(PAGE_CACHE);
        const hit = (await cache.match(req)) || (await cache.match(SHELL_URL));
        const fresh = fetch(req, { cache: 'no-store' })
          .then((res) => {
            if (res && res.ok) {
              cache.put(req, res.clone());
              cache.put(SHELL_URL, res.clone());
            }
            return res;
          })
          .catch(() => null);
        if (hit) {
          event.waitUntil(fresh);
          return hit;
        }
        const res = await fresh;
        if (res) return res;
        return new Response(
          '<!doctype html><meta charset="utf-8"><title>MathMate AI</title><body style="margin:0;background:#020617;color:#e2e8f0;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh">MathMate AI is offline. Reconnect and reload.</body>',
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
        );
      })(),
    );
    return;
  }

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
