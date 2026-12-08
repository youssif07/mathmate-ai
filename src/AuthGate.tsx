import React, { useEffect, useState } from 'react';
import { supabase, isSupabaseConfigured } from './lib/supabase';
import { AlertCircle, Loader2, LogOut, Mail, Lock, Sigma, User } from 'lucide-react';
import { CREDIT, CREDIT_SHORT } from './credit';

interface AuthGateProps {
  children: (props: { email: string; role: string; roleReady?: boolean; signOut: () => Promise<void> }) => React.ReactNode;
}

/**
 * Wraps the app: shows a sign-in screen until Supabase Auth has a session, then hands the
 * signed-in email to the app so it can show who is using it and offer a sign-out.
 */
export default function AuthGate({ children }: AuthGateProps) {
  const [session, setSession] = useState<any>(null);
  const [role, setRole] = useState<string>('student');
  // A visitor can try two solves before making an account; the server counts them.
  const [guest, setGuest] = useState(false);
  // False until the database has answered with the role, so a deep link is not judged too early.
  const [roleReady, setRoleReady] = useState(false);
  const [checking, setChecking] = useState(true);
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!supabase) {
      setChecking(false);
      return;
    }
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setChecking(false);
    });
    try {
      const flagged = sessionStorage.getItem('mathmate_auth_notice');
      if (flagged) {
        setNotice(flagged);
        sessionStorage.removeItem('mathmate_auth_notice');
      }
    } catch {
      // storage can be unavailable
    }
    const { data: sub } = supabase.auth.onAuthStateChange((_event, next) => setSession(next));
    return () => sub.subscription.unsubscribe();
  }, []);

  // The role comes from the database, and the server enforces it too: hiding a link is not access control.
  useEffect(() => {
    let cancelled = false;
    if (!supabase || !session?.user?.id) {
      setRole('student');
      return;
    }
    // On a fresh reload the session token may still be settling, so a profile read can come back
    // empty for a moment. Ask a few times before judging the role, and never judge before an answer.
    (async () => {
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const { data } = await supabase
            .from('profiles')
            .select('role')
            .eq('user_id', session.user.id)
            .maybeSingle();
          if (cancelled) return;
          const found = (data as any)?.role;
          if (found) {
            setRole(found);
            setRoleReady(true);
            return;
          }
        } catch {
          // fall through to the retry
        }
        if (cancelled) return;
        await new Promise((r) => setTimeout(r, 350));
      }
      if (!cancelled) {
        setRole('student');
        setRoleReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [session?.user?.id]);

  const signOut = async () => {
    if (!supabase) return;
    await supabase.auth.signOut();
    setSession(null);
  };

  // One tap instead of an email and a password. The provider is configured in Supabase.
  const signInWithGoogle = async () => {
    if (!supabase) return;
    setError(null);
    setNotice(null);
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: `${window.location.origin}${window.location.pathname}` },
    });
    if (error) setError(error.message);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      if (mode === 'signup') {
        const cleanName = fullName.trim().slice(0, 80);
        // A name is part of the account: the professor needs to know who is asking.
        if (!cleanName) {
          setError('Add your full name so your professor knows who is asking.');
          setBusy(false);
          return;
        }
        const { data, error: signUpError } = await supabase.auth.signUp({
          email: email.trim(),
          password,
          // Kept on the auth user as well, so the name survives even if the profile row is written later.
          // The confirmation link has to land inside the app: without this it resolved to the bare
          // origin, which is a GitHub Pages 404, so a new student could never confirm and sign in.
          options: {
            data: { full_name: cleanName },
            emailRedirectTo: `${window.location.origin}${import.meta.env.BASE_URL || '/'}`,
          },
        });
        if (signUpError) throw signUpError;
        if (cleanName && data.session) {
          await supabase.rpc('set_my_name', { p_name: cleanName });
        }
        if (!data.session) {
          setNotice('Account created. Check your email to confirm, then sign in.');
          setMode('login');
        }
      } else {
        const { error: signInError } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (signInError) throw signInError;
      }
    } catch (err: any) {
      const raw = String(err?.message || err);
      setError(
        /invalid login credentials/i.test(raw)
          ? 'That email and password do not match an account.'
          : /email not confirmed|not confirmed/i.test(raw)
          ? 'Confirm your email first: open the link we sent you, then sign in.'
          : /already registered|already exists/i.test(raw)
          ? 'That email already has an account. Sign in instead.'
          : /password/i.test(raw)
          ? raw
          : 'Could not sign you in right now. Try again in a moment.'
      );
    } finally {
      setBusy(false);
    }
  };

  if (!isSupabaseConfigured) {
    // No backend configured: the app runs its local preview mode as before.
    return <>{children({ email: '', role: 'student', signOut: async () => {} })}</>;
  }

  if (checking) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-100 dark:bg-slate-950">
        <Loader2 className="w-6 h-6 animate-spin text-indigo-600" />
      </div>
    );
  }

  if (guest && !session) {
    return <>{children({ email: '', role: 'guest', signOut: async () => setGuest(false) })}</>;
  }

  if (session) {
    return <>{children({ email: session.user?.email || '', role, roleReady, signOut })}</>;
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-100 dark:bg-slate-950 px-4">
      <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm p-6">
        <div className="flex items-center gap-2 mb-1">
          <div className="w-9 h-9 rounded-xl bg-indigo-600 flex items-center justify-center">
            <Sigma className="w-5 h-5 text-white" />
          </div>
          <div>
            <div className="text-base font-bold text-slate-900 dark:text-slate-100">MathMate AI</div>
            <div className="text-[11px] text-slate-500">Professor-Style Math Tutor</div>
          </div>
        </div>

        <div className="mt-3 space-y-0.5 text-center">
          <p className="text-[10px] leading-relaxed text-slate-400 dark:text-slate-500">{CREDIT_SHORT.en}</p>
          <p className="text-[10px] leading-relaxed text-slate-400 dark:text-slate-500" dir="rtl">
            {CREDIT_SHORT.ar}
          </p>
          <p className="pt-1 text-[10px] leading-relaxed">
            <a
              href="privacy.html"
              target="_blank"
              rel="noopener"
              className="text-slate-400 underline hover:text-slate-600 dark:text-slate-500 dark:hover:text-slate-300"
            >
              Privacy Policy
            </a>
          </p>
        </div>

        <p className="text-sm text-slate-600 dark:text-slate-400 mt-4 mb-4">
          {mode === 'login' ? 'Sign in to use the solver.' : 'Create an account to use the solver.'}
        </p>

        <button
          type="button"
          onClick={signInWithGoogle}
          className="w-full flex items-center justify-center gap-2 rounded-xl border border-slate-300 dark:border-slate-700 px-3 py-2.5 text-sm font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
        >
          <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">
            <path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9 3.6l6.7-6.7C35.6 2.4 30.2 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.8 6.1C12.3 13.2 17.6 9.5 24 9.5z" />
            <path fill="#4285F4" d="M46.1 24.6c0-1.6-.1-2.8-.4-4.1H24v8.4h12.5c-.3 2.1-1.6 5.2-4.6 7.3l7.6 5.9c4.5-4.1 6.6-10.2 6.6-17.5z" />
            <path fill="#FBBC05" d="M10.4 28.7A14.6 14.6 0 0 1 9.6 24c0-1.6.3-3.2.8-4.7l-7.8-6.1A24 24 0 0 0 0 24c0 3.9.9 7.5 2.6 10.8l7.8-6.1z" />
            <path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.6-5.8l-7.6-5.9c-2 1.4-4.8 2.4-8 2.4-6.4 0-11.7-3.7-13.6-9.8l-7.8 6.1C6.5 42.6 14.6 48 24 48z" />
          </svg>
          <span>{mode === 'signup' ? 'Sign up with Google' : 'Continue with Google'}</span>
        </button>
        <div className="flex items-center gap-2 my-3 text-[11px] text-slate-400">
          <span className="flex-1 h-px bg-slate-200 dark:bg-slate-800" />
          <span>or</span>
          <span className="flex-1 h-px bg-slate-200 dark:bg-slate-800" />
        </div>

        <form onSubmit={submit} className="space-y-3">
          {mode === 'signup' && (
            <label className="block">
              <span className="text-xs font-semibold text-slate-600 dark:text-slate-400">Full name</span>
              <div className="mt-1 flex items-center gap-2 rounded-xl border border-slate-300 dark:border-slate-700 px-3 py-2">
                <User className="w-4 h-4 text-slate-400" />
                <input
                  type="text"
                  required
                  maxLength={80}
                  autoComplete="name"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="w-full bg-transparent text-sm outline-none text-slate-900 dark:text-slate-100"
                  placeholder="Youssif Salama"
                />
              </div>
            </label>
          )}
          <label className="block">
            <span className="text-xs font-semibold text-slate-600 dark:text-slate-400">Email</span>
            <div className="mt-1 flex items-center gap-2 rounded-xl border border-slate-300 dark:border-slate-700 px-3 py-2">
              <Mail className="w-4 h-4 text-slate-400" />
              <input
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full bg-transparent text-sm outline-none text-slate-900 dark:text-slate-100"
                placeholder="you@university.edu"
              />
            </div>
          </label>
          <label className="block">
            <span className="text-xs font-semibold text-slate-600 dark:text-slate-400">Password</span>
            <div className="mt-1 flex items-center gap-2 rounded-xl border border-slate-300 dark:border-slate-700 px-3 py-2">
              <Lock className="w-4 h-4 text-slate-400" />
              <input
                type="password"
                required
                minLength={6}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full bg-transparent text-sm outline-none text-slate-900 dark:text-slate-100"
                placeholder="At least 6 characters"
              />
            </div>
          </label>

          {error && (
            <div className="flex items-start gap-2 text-xs text-red-600 dark:text-red-400">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}
          {notice && <div className="text-xs text-emerald-600 dark:text-emerald-400">{notice}</div>}

          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-xl bg-indigo-600 text-white text-sm font-semibold py-2.5 hover:bg-indigo-700 disabled:opacity-60 flex items-center justify-center gap-2"
          >
            {busy && <Loader2 className="w-4 h-4 animate-spin" />}
            {mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
        </form>

        <button
          type="button"
          onClick={() => {
            setMode(mode === 'login' ? 'signup' : 'login');
            setError(null);
            setNotice(null);
          }}
          className="mt-3 w-full text-xs text-indigo-600 dark:text-indigo-400 hover:underline"
        >
          {mode === 'login' ? 'No account yet? Create one' : 'Already have an account? Sign in'}
        </button>

        <div className="mt-4 pt-4 border-t border-slate-200 dark:border-slate-800">
          <button
            type="button"
            onClick={() => setGuest(true)}
            className="w-full rounded-xl border border-slate-300 dark:border-slate-700 text-sm font-semibold py-2.5 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            Try it without an account
          </button>
          <p className="mt-2 text-[11px] text-slate-500 text-center">
            Two free solves. An account keeps your history and lifts the limit.
          </p>
        </div>
      </div>
    </div>
  );
}
