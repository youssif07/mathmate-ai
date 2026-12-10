import React, { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { supabase } from './lib/supabase';
import Maintenance from './Maintenance';
import AuthGate from './AuthGate';

/**
 * The site-wide maintenance lock.
 *
 * The switch is one row in the database (`app_settings` key 'maintenance'), and the server decides
 * who is exempt: `app_access_state()` returns {maintenance, exempt} for whoever is asking, with
 * exempt true only for an account whose profile role is owner. Nothing here trusts the browser for
 * that answer, and the same rule is enforced again on the server side (solve-math and the
 * shared-solution function), so hiding the app is not the only thing standing in the way.
 *
 * While the lock is on, everyone else gets one screen: the maintenance page. There is no sign-in
 * form on it. The owner, signed out, can still reach the ordinary sign-in screen through the small
 * staff line, and comes straight into the app once he is in.
 *
 * This gate never reads the session itself. It asks the server one question and listens to the
 * auth events, so it cannot race the sign-in screen's own session restore.
 */
export default function MaintenanceGate({ children }: { children: React.ReactNode }) {
  // checked=false renders a neutral loader, so a locked site never flashes the app first.
  const [checked, setChecked] = useState(false);
  const [locked, setLocked] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [staffSignIn, setStaffSignIn] = useState(false);

  const check = useCallback(async () => {
    if (!supabase) {
      // No backend configured: nothing to enforce here, and the app itself is unusable anyway.
      setChecked(true);
      setLocked(false);
      return;
    }
    setChecked(false);
    try {
      const { data, error } = await supabase.rpc('app_access_state');
      if (error) {
        // A switch that cannot be read counts as on. The lock is meant to keep people out, so the
        // failure that hides the site for a moment is the safe one; the owner lifts it by flipping
        // the row off, which needs no working app.
        setLocked(true);
      } else {
        setLocked(Boolean(data?.maintenance) && !Boolean(data?.exempt));
      }
    } catch (_e) {
      setLocked(true);
    }
    setChecked(true);
  }, []);

  useEffect(() => {
    if (!supabase) {
      void check();
      return;
    }
    // The first answer must be asked AFTER the auth client has restored the session it has in
    // storage. Asking before that asks as an anonymous visitor, which would show the owner the
    // maintenance page on every reload. INITIAL_SESSION is that moment; the timer is the fallback
    // for a browser where the event never arrives.
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      void check();
    };
    const timer = setTimeout(start, 2000);
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      setSignedIn(Boolean(session?.user));
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'INITIAL_SESSION') {
        start();
        void check();
      }
    });
    return () => {
      clearTimeout(timer);
      sub.subscription.unsubscribe();
    };
  }, [check]);

  if (!checked) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center">
        <Loader2 className="w-6 h-6 animate-spin text-indigo-600" />
      </div>
    );
  }

  if (locked) {
    // The sign-in screen only stands in for the maintenance page while nobody is signed in: a
    // non-owner who signs in there is dropped straight back onto the maintenance page.
    if (staffSignIn && !signedIn) {
      return <AuthGate>{() => <Loader2 className="w-6 h-6 animate-spin text-indigo-600" />}</AuthGate>;
    }
    return <Maintenance onStaffSignIn={() => setStaffSignIn(true)} />;
  }

  return <>{children}</>;
}
