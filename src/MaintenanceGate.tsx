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
 */
export default function MaintenanceGate({ children }: { children: React.ReactNode }) {
  // checked=false renders a neutral loader, so a locked site never flashes the app first.
  const [state, setState] = useState<{ checked: boolean; locked: boolean; signedIn: boolean }>({
    checked: false,
    locked: false,
    signedIn: false,
  });
  const [staffSignIn, setStaffSignIn] = useState(false);

  const check = useCallback(async () => {
    setState((s) => ({ ...s, checked: false }));
    if (!supabase) {
      // No backend configured: nothing to enforce here, and the app itself is unusable anyway.
      setState({ checked: true, locked: false, signedIn: false });
      return;
    }
    let signedIn = false;
    try {
      const { data: session } = await supabase.auth.getSession();
      signedIn = Boolean(session?.session?.user);
    } catch (_e) {
      signedIn = false;
    }
    try {
      const { data, error } = await supabase.rpc('app_access_state');
      if (error) {
        // A read that fails is not a reason to lock people out of a working site; the server-side
        // lock still refuses every solve and every shared link.
        setState({ checked: true, locked: false, signedIn });
        return;
      }
      setState({ checked: true, locked: Boolean(data?.maintenance) && !Boolean(data?.exempt), signedIn });
    } catch (_e) {
      setState({ checked: true, locked: false, signedIn });
    }
  }, []);

  useEffect(() => {
    void check();
    if (!supabase) return;
    // Signing in or out changes the answer (the owner comes in, everyone else is sent back out).
    // A token refresh does not, so only these two events re-ask.
    const { data: sub } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') void check();
    });
    return () => sub.subscription.unsubscribe();
  }, [check]);

  if (!state.checked) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center">
        <Loader2 className="w-6 h-6 animate-spin text-indigo-600" />
      </div>
    );
  }

  if (state.locked) {
    // The sign-in screen only stands in for the maintenance page while nobody is signed in: a
    // non-owner who signs in there is dropped straight back onto the maintenance page.
    if (staffSignIn && !state.signedIn) {
      // The ordinary sign-in screen, with nothing behind it: whoever signs in is checked again,
      // and a non-owner is dropped straight back onto the maintenance page.
      return <AuthGate>{() => <Loader2 className="w-6 h-6 animate-spin text-indigo-600" />}</AuthGate>;
    }
    return <Maintenance onStaffSignIn={() => setStaffSignIn(true)} />;
  }

  return <>{children}</>;
}
