import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import AuthGate from './AuthGate';
import SharedSolution from './SharedSolution';
import './index.css';

// A shared solution opens for anyone, signed in or not: #/s/<token> renders that one page.
const shareToken = (String(window.location.hash || '').match(/^#\/s\/([A-Za-z0-9_-]{6,64})/) || [])[1];

// The installable app shell: register the service worker in production builds only, so local
// development never serves stale files. It caches the built assets and keeps pages network-first.
if ('serviceWorker' in navigator && window.location.protocol === 'https:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js', { scope: './' }).catch(() => {
      // A failed registration only means no offline shell; the site works exactly as before.
    });
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {shareToken ? (
      <SharedSolution token={shareToken} />
    ) : (
    <AuthGate>
      {({ email, role, roleReady, signOut }) => (
        <App userEmail={email} role={role} roleReady={roleReady} onSignOut={signOut} />
      )}
    </AuthGate>
    )}
  </React.StrictMode>
);
