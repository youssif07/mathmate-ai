import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import AuthGate from './AuthGate';
import SharedSolution from './SharedSolution';
import './index.css';

// A shared solution opens for anyone, signed in or not: #/s/<token> renders that one page.
const shareToken = (String(window.location.hash || '').match(/^#\/s\/([A-Za-z0-9_-]{6,64})/) || [])[1];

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
