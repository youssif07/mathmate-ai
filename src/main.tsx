import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import AuthGate from './AuthGate';
import SharedSolution from './SharedSolution';
import MaintenanceGate from './MaintenanceGate';
import './index.css';

// A shared solution opens for anyone, signed in or not: #/s/<token> renders that one page.
const shareToken = (String(window.location.hash || '').match(/^#\/s\/([A-Za-z0-9_-]{6,64})/) || [])[1];

// The installable app shell: register the service worker in production builds only, so local
// development never serves stale files. It caches the built assets and keeps pages network-first.
if ('serviceWorker' in navigator && window.location.protocol === 'https:') {
  window.addEventListener('load', () => {
    // updateViaCache: 'none' so a new sw.js is never taken from the HTTP cache.
    navigator.serviceWorker
      .register('sw.js', { scope: './', updateViaCache: 'none' })
      .catch(() => {
        // A failed registration only means no offline shell; the site works exactly as before.
      });
  });
  // A new worker taking over does NOT reload this page. The worker is there to serve the next load;
  // reloading the moment it claims the page threw away whatever the student had typed, and a tab
  // switch that happened to coincide with a deploy came back to an empty solver. The page keeps the
  // code it booted with, and the next real navigation gets the new build.
}

// A deploy replaces the built files, so a page that was already open can ask for a chunk that no
// longer exists: Vite reports that as vite:preloadError and the screen would otherwise go blank.
// Reload once so the browser picks up the new build, with a time guard so a genuinely missing file
// cannot put the page in a reload loop.
const CHUNK_RELOAD_AT = 'mathmate_chunk_reload_at';
window.addEventListener('vite:preloadError', (event) => {
  try {
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_AT) || 0);
    if (Date.now() - last > 30000) {
      event.preventDefault();
      sessionStorage.setItem(CHUNK_RELOAD_AT, String(Date.now()));
      window.location.reload();
    }
  } catch (_e) {
    // storage blocked: let the error surface as before
  }
});

// The app is running, so the boot shell's one automatic retry is spent: clear it so a later visit
// in this tab may use it again.
try {
  sessionStorage.removeItem('mm_boot_retry');
} catch (_e) {
  // storage blocked: the retry simply stays spent for this tab
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {/* The maintenance lock sits outside both entry points, so a shared link is closed by the same
        switch as the app itself, and nobody signed out sees a sign-in form while it is on. */}
    <MaintenanceGate>
      {shareToken ? (
        <SharedSolution token={shareToken} />
      ) : (
      <AuthGate>
        {({ email, role, roleReady, signOut }) => (
          <App userEmail={email} role={role} roleReady={roleReady} onSignOut={signOut} />
        )}
      </AuthGate>
      )}
    </MaintenanceGate>
  </React.StrictMode>
);
