// MathMate AI service worker.
// Freshness first: a page or a script is fetched from the network whenever the network answers, so a
// new deploy reaches the phone on the next load. The cache is only a fallback for offline use.
// Nothing cross-origin is touched, so the Google sign-in redirect, the Supabase calls and the KaTeX
// CDN behave exactly as they do without it.
const VERSION = 'v22';
const ASSET_CACHE = `mathmate-assets-${VERSION}`;
// The page cache carries the version too. Keeping it across a version bump left a phone holding the
// previous build's shell, whose script names the new deploy no longer publishes: the cached page then
// asks for an asset that answers 404 and the app never boots, however many times it is reloaded.
// Versioned, the shell and the assets it points at always come from the same build. The install step
// below fills the new cache before this worker takes over, so a slow network still has a shell.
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
      // Drop every cache from an older version, so an old bundle can never be served again: the old
      // assets AND the old shell go together, which is what stops a cached page pointing at a script
      // that no longer exists.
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

  // A page load paints from the cached shell at once, and takes the network version only when it
  // answers almost immediately. Waiting on the network first is what left a phone on a blank page:
  // on a slow connection the request does not settle, so there is nothing to paint until a refresh.
  // Here the worst case is the short window below, and the refresh still lands for the next visit.
  const isPage = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
  if (isPage) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(PAGE_CACHE);
        const hit = (await cache.match(req)) || (await cache.match(SHELL_URL));
        const fresh = fetch(req, { cache: 'no-store' }).then((res) => {
          if (res && res.ok) {
            cache.put(req, res.clone());
            cache.put(SHELL_URL, res.clone());
          }
          return res;
        });
        const raceWith = (ms) =>
          Promise.race([fresh, new Promise((_, reject) => setTimeout(() => reject(new Error('slow')), ms))]);
        if (hit) {
          // Network first. A cached shell can name a script the current deploy no longer publishes,
          // and the page then sticks on its loading screen forever; the cache is only the fallback.
          try {
            const res = await raceWith(6000);
            if (res && res.ok) return res;
          } catch (_e) {
            // slow or offline: the cached shell answers
          }
          event.waitUntil(fresh.catch(() => null));
          return hit;
        }
        // First ever visit, nothing cached: wait a bounded time, then say something instead of nothing.
        try {
          const res = await raceWith(12000);
          if (res) return res;
        } catch (_e) {
          // fall through to the message below
        }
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
