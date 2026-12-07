import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import AuthGate from './AuthGate';
import './index.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AuthGate>
      {({ email, role, roleReady, signOut }) => (
        <App userEmail={email} role={role} roleReady={roleReady} onSignOut={signOut} />
      )}
    </AuthGate>
  </React.StrictMode>
);
