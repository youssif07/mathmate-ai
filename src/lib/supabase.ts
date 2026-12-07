import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || '';
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || '';

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

// One sentence the app shows when the session cannot be recovered.
export const SESSION_EXPIRED_MESSAGE = 'Your session expired. Please sign in again.';

export const supabase = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseAnonKey)
  : null;

/**
 * Calls the solve-math function with the signed-in user's token.
 * supabase.functions.invoke hides the server's message on a non-2xx answer, and the server writes
 * the sentence the student should read ("You have used your 5 solves for today..."), so call it directly.
 */
export const invokeSolve = async (body: unknown): Promise<any> => {
  if (!supabase) throw new Error('Backend is not configured.');
  const tokenFor = async (force: boolean): Promise<string> => {
    if (!force) {
      const { data } = await supabase!.auth.getSession();
      if (data.session?.access_token) return data.session.access_token;
    }
    const { data } = await supabase!.auth.refreshSession();
    return data.session?.access_token || '';
  };

  const call = async (token: string) =>
    fetch(`${supabaseUrl}/functions/v1/solve-math`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: supabaseAnonKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

  const endSession = async (): Promise<never> => {
    // One clean end: drop the dead session so the app returns to the sign-in screen once,
    // with a single sentence explaining why.
    try {
      sessionStorage.setItem('mathmate_auth_notice', SESSION_EXPIRED_MESSAGE);
    } catch {
      // storage can be unavailable; the sign-in screen still shows
    }
    try {
      await supabase!.auth.signOut();
    } catch {
      // signing out of an already-dead session is fine
    }
    throw new Error(SESSION_EXPIRED_MESSAGE);
  };

  let token = await tokenFor(false);
  if (!token) await endSession();
  let res = await call(token);
  if (res.status === 401) {
    // The stored session can lapse while the page stays open: refresh it once and retry.
    let recovered = await tokenFor(true);
    if (!recovered) {
      // Another tab may have rotated the refresh token and already stored a fresh one.
      const { data } = await supabase!.auth.getSession();
      recovered = data.session?.access_token || '';
    }
    if (!recovered) await endSession();
    token = recovered;
    res = await call(token);
    if (res.status === 401) await endSession();
  }
  let payload: any = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    throw new Error(payload?.error || `The solver returned ${res.status}.`);
  }
  return payload;
};
