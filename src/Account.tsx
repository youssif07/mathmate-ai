import React, { useEffect, useState } from 'react';
import { supabase } from './lib/supabase';

// The Account page: your name, your email and your password, and nothing else.
// English only, as asked. Every action says what it did and what it will not do yet.
type Props = {
  email: string;
  name: string;
  onNameSaved: (name: string) => void;
};

const CARD = 'bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800';
const LABEL = 'text-xs text-slate-500 uppercase font-semibold';
const INPUT =
  'w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm';
const BTN = 'px-4 py-2 rounded-xl bg-indigo-600 text-white text-sm font-semibold disabled:opacity-50';

export default function Account({ email, name, onNameSaved }: Props) {
  const [nameDraft, setNameDraft] = useState(name || '');
  const [nameBusy, setNameBusy] = useState(false);
  const [nameMsg, setNameMsg] = useState('');
  const [nameErr, setNameErr] = useState('');

  const [newEmail, setNewEmail] = useState('');
  const [emailBusy, setEmailBusy] = useState(false);
  const [emailMsg, setEmailMsg] = useState('');
  const [emailErr, setEmailErr] = useState('');
  const [pendingEmail, setPendingEmail] = useState('');
  const [confirmedAt, setConfirmedAt] = useState<string | null>(null);
  // The address the provider actually has. After a confirmed change the stored
  // session still carries the old address, so this page refreshes it on mount.
  const [liveEmail, setLiveEmail] = useState(email || '');

  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNew, setPwNew] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [pwMsg, setPwMsg] = useState('');
  const [pwErr, setPwErr] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const [resetMsg, setResetMsg] = useState('');
  const [resetErr, setResetErr] = useState('');

  useEffect(() => {
    setNameDraft(name || '');
  }, [name]);

  useEffect(() => {
    setLiveEmail(email || '');
  }, [email]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      if (!supabase) return;
      const { data } = await supabase.auth.getUser();
      if (!alive || !data.user) return;
      setPendingEmail(String((data.user as any).new_email || ''));
      setConfirmedAt((data.user as any).email_confirmed_at || null);
      const real = String((data.user as any).email || '');
      if (real) setLiveEmail(real);
    })();
    return () => {
      alive = false;
    };
  }, [email, emailMsg]);

  const saveName = async () => {
    if (!supabase) return;
    setNameErr('');
    setNameMsg('');
    setNameBusy(true);
    const r = await supabase.rpc('set_my_name', { p_name: nameDraft.trim() });
    setNameBusy(false);
    if (r.error) {
      setNameErr(r.error.message);
      return;
    }
    const saved = String(r.data || '');
    onNameSaved(saved);
    setNameDraft(saved);
    setNameMsg('Your name is saved.');
  };

  const sendEmailChange = async () => {
    if (!supabase) return;
    setEmailErr('');
    setEmailMsg('');
    const target = newEmail.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(target)) {
      setEmailErr('Type a valid email address.');
      return;
    }
    if (target === String(liveEmail || '').toLowerCase()) {
      setEmailErr('That is already your address.');
      return;
    }
    setEmailBusy(true);
    const r = await supabase.auth.updateUser(
      { email: target },
      { emailRedirectTo: window.location.origin + window.location.pathname + '#/account' },
    );
    setEmailBusy(false);
    if (r.error) {
      setEmailErr(r.error.message);
      return;
    }
    setPendingEmail(target);
    setNewEmail('');
    setEmailMsg(
      'Confirmation sent to ' +
        target +
        '. Your address stays ' +
        liveEmail +
        ' until you open the link in that inbox, so nothing changes if you change your mind.' +
        ' If it is not there in a minute, check your spam or junk folder.',
    );
  };

  const resendConfirmation = async () => {
    if (!supabase || !liveEmail) return;
    setEmailErr('');
    setEmailMsg('');
    setEmailBusy(true);
    const r = await supabase.auth.resend({
      type: 'signup',
      email: liveEmail,
      options: { emailRedirectTo: window.location.origin + window.location.pathname + '#/account' },
    });
    setEmailBusy(false);
    if (r.error) {
      setEmailErr(r.error.message);
      return;
    }
    setEmailMsg('Confirmation sent again to ' + liveEmail + '.');
  };

  const pwRule = (v: string) =>
    v.length >= 8 && /[a-z]/.test(v) && /[A-Z]/.test(v) && /[0-9]/.test(v) && /[^A-Za-z0-9]/.test(v);

  // A student who cannot remember the current password gets the same emailed reset link the sign-in
  // screen offers; the answer never says whether the address exists.
  const sendResetLink = async () => {
    if (!supabase || !liveEmail) return;
    setResetErr('');
    setResetMsg('');
    setResetBusy(true);
    const { error } = await supabase.auth.resetPasswordForEmail(liveEmail, {
      redirectTo: window.location.origin + window.location.pathname,
    });
    setResetBusy(false);
    if (error) {
      const raw = String(error.message || error);
      const secs = (raw.match(/after (\d+) seconds?/i) || [])[1];
      if (secs || /rate limit|too many/i.test(raw)) {
        setResetErr(secs ? `Too many requests. Try again in ${secs} seconds.` : 'Too many requests. Try again in a minute.');
      } else {
        setResetErr('Could not send the reset email right now. Try again in a moment.');
      }
      return;
    }
    setResetMsg(
      'A reset link is on its way to ' + liveEmail + '. It works once, and it expires in an hour.',
    );
  };

  const savePassword = async () => {
    if (!supabase || !liveEmail) return;
    setPwErr('');
    setPwMsg('');
    if (!pwRule(pwNew)) {
      setPwErr('At least 8 characters, with a capital letter, a small letter, a number and a symbol like @.');
      return;
    }
    if (pwNew !== pwConfirm) {
      setPwErr('The two passwords do not match.');
      return;
    }
    setPwBusy(true);
    const check = await supabase.auth.signInWithPassword({ email: liveEmail, password: pwCurrent });
    if (check.error) {
      setPwBusy(false);
      setPwErr('That is not your current password.');
      return;
    }
    const upd = await supabase.auth.updateUser({ password: pwNew });
    setPwBusy(false);
    if (upd.error) {
      const raw = String(upd.error.message || '');
      setPwErr(
        /weak|at least|character/i.test(raw)
          ? 'That password is too weak: 8 characters minimum, with a capital, a small letter, a number and a symbol like @.'
          : raw,
      );
      return;
    }
    setPwCurrent('');
    setPwNew('');
    setPwConfirm('');
    setPwMsg('Your password has been changed. Use the new one next time you sign in.');
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold">Account</h2>
        <p className="text-sm text-slate-500 mt-1">Your name, your email and your password.</p>
      </div>

      <div className={CARD}>
        <p className={LABEL}>Name</p>
        <p className="text-sm text-slate-700 dark:text-slate-300 mt-1">
          This is the name the site greets you with. Only you and the staff can see it.
        </p>
        <div className="mt-3 flex flex-col sm:flex-row gap-2 max-w-md">
          <input
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            maxLength={80}
            placeholder="Your full name"
            className={INPUT}
          />
          <button onClick={() => void saveName()} disabled={nameBusy} className={BTN}>
            {nameBusy ? 'Saving…' : 'Save name'}
          </button>
        </div>
        {nameErr && <p className="text-[12px] text-red-600 mt-2">{nameErr}</p>}
        {nameMsg && <p className="text-[12px] text-emerald-600 mt-2">{nameMsg}</p>}
      </div>

      <div className={CARD}>
        <p className={LABEL}>Email</p>
        <p className="text-sm text-slate-700 dark:text-slate-300 mt-1">
          You sign in with <span className="font-semibold">{liveEmail}</span>.
          {confirmedAt ? ' This address is confirmed.' : ' This address is not confirmed yet.'}
        </p>
        {pendingEmail && (
          <p className="text-[12px] text-amber-600 mt-2">
            Waiting for confirmation: <span className="font-semibold">{pendingEmail}</span>. Open the link we sent
            there to finish the change. Until then you keep signing in with {liveEmail}. If it is not there in a
            minute, check your spam or junk folder.
          </p>
        )}
        {!confirmedAt && (
          <button
            onClick={() => void resendConfirmation()}
            disabled={emailBusy}
            className="mt-3 px-3 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 text-sm font-semibold disabled:opacity-50"
          >
            Resend the confirmation link
          </button>
        )}
        <div className="mt-3 flex flex-col sm:flex-row gap-2 max-w-md">
          <input
            value={newEmail}
            onChange={(e) => setNewEmail(e.target.value)}
            placeholder="New email address"
            inputMode="email"
            autoComplete="email"
            className={INPUT}
          />
          <button onClick={() => void sendEmailChange()} disabled={emailBusy || !newEmail} className={BTN}>
            {emailBusy ? 'Sending…' : 'Send confirmation'}
          </button>
        </div>
        <p className="text-[11px] text-slate-500 mt-2">
          Changing your address needs a confirmation from the new inbox. The switch happens only after you open that
          link.
        </p>
        {emailErr && <p className="text-[12px] text-red-600 mt-2">{emailErr}</p>}
        {emailMsg && <p className="text-[12px] text-emerald-600 mt-2">{emailMsg}</p>}
      </div>

      <div className={CARD}>
        <p className={LABEL}>Password</p>
        <p className="text-sm text-slate-700 dark:text-slate-300 mt-1">Change it whenever you like.</p>
        <div className="mt-3 space-y-2 max-w-md">
          <input
            type="password"
            autoComplete="current-password"
            value={pwCurrent}
            onChange={(e) => setPwCurrent(e.target.value)}
            placeholder="Current password"
            className={INPUT}
          />
          <input
            type="password"
            autoComplete="new-password"
            value={pwNew}
            onChange={(e) => setPwNew(e.target.value)}
            placeholder="New password"
            className={INPUT}
          />
          <input
            type="password"
            autoComplete="new-password"
            value={pwConfirm}
            onChange={(e) => setPwConfirm(e.target.value)}
            placeholder="New password again"
            className={INPUT}
          />
          <p className="text-[11px] text-slate-500">
            At least 8 characters, with a capital letter, a small letter, a number and a symbol like @.
          </p>
          {pwErr && <p className="text-[12px] text-red-600">{pwErr}</p>}
          {pwMsg && <p className="text-[12px] text-emerald-600">{pwMsg}</p>}
          <button
            onClick={() => void savePassword()}
            disabled={pwBusy || !pwCurrent || !pwNew || !pwConfirm}
            className={BTN}
          >
            {pwBusy ? 'Saving…' : 'Save password'}
          </button>
          <div className="pt-1">
            <button
              onClick={() => void sendResetLink()}
              disabled={resetBusy || !liveEmail}
              className="text-[12px] text-indigo-600 dark:text-indigo-400 hover:underline disabled:opacity-50"
            >
              {resetBusy ? 'Sending…' : 'Forgot your current password? Send a reset link to your email'}
            </button>
            {resetMsg && <p className="text-[12px] text-emerald-600 mt-1">{resetMsg}</p>}
            {resetErr && <p className="text-[12px] text-red-600 mt-1">{resetErr}</p>}
          </div>
        </div>
      </div>
    </div>
  );
}
