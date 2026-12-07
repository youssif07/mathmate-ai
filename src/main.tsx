import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import AuthGate from './AuthGate';
import './index.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AuthGate>
      {({ email, signOut }) => <App userEmail={email} onSignOut={signOut} />}
    </AuthGate>
  </React.StrictMode>
);
