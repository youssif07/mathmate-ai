import React, { useEffect, useState } from 'react';
import { supabase, isSupabaseConfigured, INITIAL_HASH, readStoredAuthSession } from './lib/supabase';
import { AlertCircle, Loader2, LogOut, Mail, Lock, Sigma, User } from 'lucide-react';
import { CREDIT, CREDIT_SHORT } from './credit';

interface AuthGateProps {
  children: (props: { email: string; role: string; roleReady?: boolean; signOut: () => Promise<void> }) => React.ReactNode;
}

// The same rule the provider enforces, written once so the reset screen shows what it will accept.
const PW_RULE =
  'At least 8 characters, with a capital letter, a small letter, a number and a symbol like @.';
const pwOk = (v: string) =>
  v.length >= 8 && /[a-z]/.test(v) && /[A-Z]/.test(v) && /[0-9]/.test(v) && /[^A-Za-z0-9]/.test(v);

// A person who cannot get in has no way to reach the support page behind the sign-in screen, so the
// two entry screens carry their own way out. It is a plain email link: no account needed, and it
// lands in the inbox the site already sends student mail from.
const SUPPORT_EMAIL = 'youssif20077@gmail.com';
// Confirmation mail lands in spam often enough that saying so saves a dead end.
const SPAM_HINT = ' If it is not there in a minute, check your spam or junk folder.';
const helpMailto = (mode: 'login' | 'signup', typedEmail: string) => {
  const subject = mode === 'login' ? 'MathMate: I cannot sign in' : 'MathMate: I cannot sign up';
  // Context only: which screen, what was typed, the browser and the time. Never the password.
  const lines = [
    `I cannot get into MathMate while ${mode === 'login' ? 'signing in' : 'signing up'}.`,
    '',
    `The email I use: ${typedEmail.trim()}`,
    'What happens when I try: ',
    `Page: ${window.location.origin}${window.location.pathname}`,
    `Browser: ${navigator.userAgent}`,
    `When: ${new Date().toISOString()}`,
    '',
    'Please create or fix my account so I can get in.',
  ];
  return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(lines.join('\n'))}`;
};

// A recovery link arrives as #access_token=...&type=recovery; an expired or reused one arrives as
// #error=...&error_code=otp_expired. Both are read once, before the client clears the hash.
const CAME_FROM_RECOVERY_LINK = /type=recovery/.test(INITIAL_HASH);
const LINK_EXPIRED = /error_code=otp_expired|error_code=access_denied/.test(INITIAL_HASH);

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
  const [mode, setMode] = useState<'login' | 'signup' | 'forgot' | 'reset'>(
    CAME_FROM_RECOVERY_LINK ? 'reset' : 'login',
  );
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(
    LINK_EXPIRED ? 'That link has expired or was already used. Request a new one with Forgot password.' : null,
  );
  const [resetPw, setResetPw] = useState('');
  const [resetPw2, setResetPw2] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  useEffect(() => {
    if (!supabase) {
      setChecking(false);
      return;
    }
    // A session that is already saved in this browser must come back. getSession() can return
    // empty while the token is still in storage, so adopt the stored session before falling back
    // to the guest screen: a reload should never drop a signed-in account into guest mode.
    (async () => {
      const { data } = await supabase!.auth.getSession();
      let restored = data.session ?? null;
      if (!restored) {
        const stored = readStoredAuthSession();
        if (stored) {
          const { data: adopted } = await supabase!.auth.setSession(stored);
          restored = adopted.session ?? null;
        }
      }
      setSession(restored);
      setChecking(false);
    })();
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
      // No session is a guest, and a guest is ready: leaving this false left a guest staring at
      // "Loading..." forever instead of the solver.
      setRole('student');
      setRoleReady(true);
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

  // Forgot password: the provider sends the link, and its answer is the same whether or not the
  // address has an account, so the screen can never be used to find out who is registered.
  const requestReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    const { error: sendError } = await supabase.auth.resetPasswordForEmail(email.trim(), {
      redirectTo: `${window.location.origin}${window.location.pathname}`,
    });
    setBusy(false);
    if (sendError) {
      const raw = String(sendError.message || sendError);
      const secs = (raw.match(/after (\d+) seconds?/i) || [])[1];
      if (secs || /rate limit|too many/i.test(raw)) {
        setError(
          secs
            ? `Too many requests. Try again in ${secs} seconds.`
            : 'Too many requests. Try again in a minute.',
        );
        return;
      }
      if (/email not confirmed|not confirmed/i.test(raw)) {
        setError('Confirm your email first: open the confirmation link we sent you, then sign in.' + SPAM_HINT);
        return;
      }
      setError('Could not send the reset email right now. Try again in a moment.');
      return;
    }
    setNotice(
      'If that address has an account here, a reset link is on its way. It works once, and it expires in an hour.' +
        SPAM_HINT,
    );
  };

  // The link from the email leaves a short-lived recovery session, and the new password is written
  // through that session. Signing out afterwards makes the next sign-in prove the new password.
  const saveNewPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    setResetError(null);
    if (!pwOk(resetPw)) {
      setResetError(PW_RULE);
      return;
    }
    if (resetPw !== resetPw2) {
      setResetError('The two passwords do not match.');
      return;
    }
    setResetBusy(true);
    const { error: updError } = await supabase.auth.updateUser({ password: resetPw });
    if (updError) {
      setResetBusy(false);
      const raw = String(updError.message || updError);
      if (/session|expired|jwt/i.test(raw)) {
        setResetError('This reset link has expired. Request a new one with Forgot password.');
      } else if (/weak|at least|character/i.test(raw)) {
        setResetError('That password is too weak: ' + PW_RULE);
      } else if (/different from the old|same password/i.test(raw)) {
        setResetError('That is your current password. Type a different one.');
      } else {
        setResetError(raw);
      }
      return;
    }
    await supabase.auth.signOut();
    setResetBusy(false);
    setResetPw('');
    setResetPw2('');
    try {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    } catch {
      // the hash can stay; signing in still works
    }
    setMode('login');
    setPassword('');
    setNotice('Your password is changed. Sign in with the new one.');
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
          setNotice('Account created. Check your email to confirm, then sign in.' + SPAM_HINT);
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
          ? 'Confirm your email first: open the link we sent you, then sign in.' + SPAM_HINT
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

  if (mode === 'reset') {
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
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-4">Set a new password.</p>
          <p className="text-[11px] text-slate-500 mt-1">{PW_RULE}</p>
          <form onSubmit={saveNewPassword} className="space-y-3 mt-4">
            <label className="block">
              <span className="text-xs font-semibold text-slate-600 dark:text-slate-400">New password</span>
              <div className="mt-1 flex items-center gap-2 rounded-xl border border-slate-300 dark:border-slate-700 px-3 py-2">
                <Lock className="w-4 h-4 text-slate-400" />
                <input
                  type="password"
                  required
                  autoComplete="new-password"
                  value={resetPw}
                  onChange={(e) => setResetPw(e.target.value)}
                  className="w-full bg-transparent text-sm outline-none text-slate-900 dark:text-slate-100"
                  placeholder="New password"
                />
              </div>
            </label>
            <label className="block">
              <span className="text-xs font-semibold text-slate-600 dark:text-slate-400">New password again</span>
              <div className="mt-1 flex items-center gap-2 rounded-xl border border-slate-300 dark:border-slate-700 px-3 py-2">
                <Lock className="w-4 h-4 text-slate-400" />
                <input
                  type="password"
                  required
                  autoComplete="new-password"
                  value={resetPw2}
                  onChange={(e) => setResetPw2(e.target.value)}
                  className="w-full bg-transparent text-sm outline-none text-slate-900 dark:text-slate-100"
                  placeholder="New password again"
                />
              </div>
            </label>
            {resetError && (
              <div className="flex items-start gap-2 text-xs text-red-600 dark:text-red-400">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{resetError}</span>
              </div>
            )}
            <button
              type="submit"
              disabled={resetBusy}
              className="w-full rounded-xl bg-indigo-600 text-white text-sm font-semibold py-2.5 hover:bg-indigo-700 disabled:opacity-60 flex items-center justify-center gap-2"
            >
              {resetBusy && <Loader2 className="w-4 h-4 animate-spin" />}
              Save new password
            </button>
          </form>
          <button
            type="button"
            onClick={() => {
              setResetError(null);
              setMode('login');
              setNotice(null);
            }}
            className="mt-3 w-full text-xs text-indigo-600 dark:text-indigo-400 hover:underline"
          >
            Back to sign in
          </button>
        </div>
      </div>
    );
  }

  if (guest && !session) {
    return <>{children({ email: '', role: 'guest', signOut: async () => setGuest(false) })}</>;
  }

  if (session) {
    return <>{children({ email: session.user?.email || '', role, roleReady, signOut })}</>;
  }

  if (mode === 'forgot') {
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
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-4">Forgot your password?</p>
          <p className="text-[11px] text-slate-500 mt-1">
            Type the email you use here and we will send you a link to set a new password.
          </p>
          <form onSubmit={requestReset} className="space-y-3 mt-4">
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
              Send reset link
            </button>
          </form>
          <button
            type="button"
            onClick={() => {
              setMode('login');
              setError(null);
              setNotice(null);
            }}
            className="mt-3 w-full text-xs text-indigo-600 dark:text-indigo-400 hover:underline"
          >
            Back to sign in
          </button>
        </div>
      </div>
    );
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
                minLength={8}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full bg-transparent text-sm outline-none text-slate-900 dark:text-slate-100"
                placeholder={mode === 'login' ? 'Your password' : '8+ with a capital, a number and a symbol'}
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

        <button
          type="button"
          onClick={() => {
            setMode('forgot');
            setError(null);
            setNotice(null);
          }}
          className="mt-2 w-full text-xs text-slate-500 dark:text-slate-400 hover:underline"
        >
          Forgot password?
        </button>

        <div className="mt-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 p-3">
          <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
            {mode === 'login' ? 'Cannot sign in?' : 'Cannot sign up?'} Help and Support
          </p>
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            Email Youssif and he will make the account for you by hand until the problem is sorted. You do not
            need to be signed in to use this.
          </p>
          <a
            href={helpMailto(mode, email)}
            className="mt-2 inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:underline"
          >
            <Mail className="w-3.5 h-3.5" /> Email about the problem
          </a>
        </div>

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
