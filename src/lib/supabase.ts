import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || '';
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || '';

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

// A password-recovery link lands as #access_token=...&type=recovery, and Supabase Auth clears that
// hash once it has read it. Keep a copy from before the client starts, so the sign-in screen can
// still tell a recovery link (or an expired one) from an ordinary visit.
export const INITIAL_HASH = typeof window === 'undefined' ? '' : String(window.location.hash || '');

// One sentence the app shows when the session cannot be recovered.
export const SESSION_EXPIRED_MESSAGE = 'Your session expired. Please sign in again.';

/**
 * The session the auth client has already saved in this browser, read straight out of storage.
 * getSession() can come back empty while a perfectly good session sits there (a second tab that
 * took the auth lock, or a refresh that landed mid-boot). Reading it here lets the app adopt it
 * instead of falling through to the guest screen.
 */
export const readStoredAuthSession = (): { access_token: string; refresh_token: string } | null => {
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i) || '';
      if (!/^sb-.*-auth-token$/.test(key)) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.access_token === 'string' && typeof parsed.refresh_token === 'string') {
        return { access_token: parsed.access_token, refresh_token: parsed.refresh_token };
      }
    }
  } catch (_e) {
    // storage blocked or the value is not ours: no session to adopt
  }
  return null;
};

export const supabase = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseAnonKey)
  : null;

/**
 * Calls the solve-math function with the signed-in user's token.
 * supabase.functions.invoke hides the server's message on a non-2xx answer, and the server writes
 * the sentence the student should read ("You have used your 5 solves for today..."), so call it directly.
 */
export const invokeSolve = async (body: unknown, opts?: { anonymous?: boolean }): Promise<any> => {
  if (!supabase) throw new Error('Backend is not configured.');
  const tokenFor = async (force: boolean): Promise<string> => {
    if (!force) {
      const { data } = await supabase!.auth.getSession();
      if (data.session?.access_token) return data.session.access_token;
    }
    // A refresh fails on a network blip as readily as on a dead session: the moment a laptop wakes
    // or a tab regains focus is exactly when the first attempt lands badly. Ask twice before
    // deciding the session is gone, because deciding wrongly signs the student out and throws away
    // what they were doing. A refresh the server actually rejects is not retried.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { data, error } = await supabase!.auth.refreshSession();
      if (data.session?.access_token) return data.session.access_token;
      const message = String((error && error.message) || '');
      const transient = !error || /network|fetch|timeout|abort|load failed/i.test(message);
      if (!transient) break;
      await new Promise((r) => setTimeout(r, 800));
    }
    return '';
  };

  const call = async (token: string) =>
    fetch(`${supabaseUrl}/functions/v1/solve-math`, {
      method: 'POST',
      headers: {
        // A guest has no session, so no Authorization header goes out at all; the function
        // treats a request without one as the free trial.
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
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

  const anonymous = opts?.anonymous === true;
  let token = anonymous ? '' : await tokenFor(false);
  if (!token && !anonymous) await endSession();
  let res = await call(token);
  if (res.status === 401 && !anonymous) {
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
    // The body travels on the error: a 429 carries the code and the seconds left, and the page needs
    // both to start the countdown instead of just printing a sentence.
    const err = new Error(payload?.error || `The solver returned ${res.status}.`) as Error & {
      code?: string;
      retryAfter?: number;
    };
    err.code = payload?.code;
    err.retryAfter = typeof payload?.retryAfter === 'number' ? payload.retryAfter : undefined;
    throw err;
  }
  return payload;
};

/**
 * Calls the staff-account function with the signed-in user's token. Owner and admin actions that
 * need the auth layer (confirming an unconfirmed account) go through here, never through the browser
 * with a role the browser chose.
 */
export const invokeStaff = async (body: unknown): Promise<any> => {
  if (!supabase) throw new Error('Backend is not configured.');
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token || '';
  if (!token) throw new Error(SESSION_EXPIRED_MESSAGE);
  const res = await fetch(`${supabaseUrl}/functions/v1/staff-account`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      apikey: supabaseAnonKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  let payload: any = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) throw new Error(payload?.error || `The request returned ${res.status}.`);
  return payload;
};
