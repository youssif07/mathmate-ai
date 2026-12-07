import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || '';
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || '';

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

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

  let token = await tokenFor(false);
  if (!token) throw new Error('Sign in to solve problems.');
  let res = await call(token);
  if (res.status === 401) {
    // The stored session can lapse while the page stays open: refresh it once and retry.
    token = await tokenFor(true);
    if (!token) throw new Error('Your session expired. Sign in again.');
    res = await call(token);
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
