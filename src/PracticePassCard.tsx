import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Clock, Hourglass, Loader2, Send, XCircle } from 'lucide-react';
import { supabase } from './lib/supabase';

export type PracticePass = {
  id: string;
  status: 'pending' | 'active' | 'declined' | 'cancelled' | 'ended';
  note: string | null;
  course_id: string | null;
  requested_minutes: number;
  granted_minutes: number | null;
  requested_at: string;
  starts_at: string | null;
  ends_at: string | null;
  remaining_seconds: number;
  decided_note: string | null;
  decided_at: string | null;
  ended_kind: string | null;
  ended_at: string | null;
  ended_by_me: boolean;
};

const duration = (mins: number, ar: boolean) => {
  if (mins % 60 === 0) {
    const h = mins / 60;
    if (ar) return h === 1 ? 'ساعة' : `${h} ساعات`;
    return h === 1 ? '1 hour' : `${h} hours`;
  }
  return ar ? `${mins} دقيقة` : `${mins} minutes`;
};

const countdown = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${m}:${String(sec).padStart(2, '0')}`;
};

const stamp = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '';

// A pass is not a chat message: half a minute is often enough to notice an approval without asking
// the server on every glance.
const POLL_MS = 45000;

/**
 * Practice time, asked for from the exam page and granted by the owner. While a pass is running the
 * server charges nothing for a paper started inside the window; the countdown here is only the
 * display of a clock the server keeps, so a page left open cannot extend a pass that has run out.
 * The card refreshes itself while the tab is visible, and never touches the paper on screen.
 */
export default function PracticePassCard({
  lang,
  courses,
  onActiveChange,
  onSignIn,
}: {
  lang: 'en' | 'ar';
  courses: { id: string; code: string; name: string }[];
  onActiveChange?: (live: boolean) => void;
  onSignIn?: () => void;
}) {
  const ar = lang === 'ar';
  const t = (en: string, a: string) => (ar ? a : en);
  const db = supabase as NonNullable<typeof supabase>;

  const [pass, setPass] = useState<PracticePass | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [minutes, setMinutes] = useState(60);
  const [custom, setCustom] = useState('');
  const [note, setNote] = useState('');
  const [courseId, setCourseId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const [confirmStop, setConfirmStop] = useState(false);
  // A visitor on the free trial can reach this page. Practice time is a per-student thing, so without
  // a session there is nothing to ask the server and nothing to show but the way in.
  const [hasSession, setHasSession] = useState<boolean | null>(null);

  useEffect(() => {
    if (!supabase) {
      setHasSession(false);
      return;
    }
    (async () => {
      const { data } = await supabase.auth.getSession();
      setHasSession(Boolean(data?.session));
    })();
  }, []);

  // The server's own words are not a sentence a student can act on when the cause is a permission or
  // a stale session. Those become one plain line; every other message here is already written for people.
  const soft = (message: string) =>
    /permission denied|row-level security|jwt|not authenticated|invalid claim|does not exist/i.test(message)
      ? t(
          'Practice time is not available here right now. Refresh the page, and if it still says that, sign in again.',
          'وقت التدريب مش متاح دلوقتي. اعمل ريفريش، ولو فضل بيقول كده سجّل الدخول تاني.',
        )
      : message;

  const load = useCallback(async () => {
    if (!supabase || hasSession === null) return;
    if (!hasSession) {
      setLoaded(true);
      return;
    }
    const r = await db.rpc('my_practice_pass');
    if (r.error) setError(soft(r.error.message));
    else setPass(((r.data || []) as PracticePass[])[0] || null);
    setLoaded(true);
  }, [db, hasSession]);

  useEffect(() => {
    void load();
  }, [load]);

  // Keep the card current without a reload: a pause while the tab is hidden, one catch-up the moment
  // it is visible again, and nothing left running after the page is gone.
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  const active = pass?.status === 'active';
  const endsAt = pass?.ends_at ? Date.parse(pass.ends_at) : 0;
  const remaining = active && endsAt ? Math.max(0, Math.floor((endsAt - now) / 1000)) : 0;
  const live = Boolean(active && remaining > 0);

  useEffect(() => {
    onActiveChange?.(live);
  }, [live, onActiveChange]);

  // One tick a second while a pass runs, so the number on screen is the server's expiry minus now.
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);

  // At zero the server decides, not this page: ask it once more and let its answer stand.
  useEffect(() => {
    if (active && endsAt && remaining === 0) void load();
  }, [active, endsAt, remaining, load]);

  useEffect(() => {
    setConfirmStop(false);
  }, [pass?.id, pass?.status]);

  const askedMinutes = custom.trim() ? Math.max(15, Math.min(480, Math.floor(Number(custom) || 0))) : minutes;

  const ask = async () => {
    if (!supabase) return;
    setBusy(true);
    setError('');
    const r = await db.rpc('request_practice_pass', {
      p_minutes: askedMinutes,
      p_note: note.trim() || null,
      p_course: courseId || null,
    });
    if (r.error) setError(soft(r.error.message));
    else {
      setNote('');
      setCustom('');
      await load();
    }
    setBusy(false);
  };

  // Withdrawing a request and stopping a pass both go through the server, which checks that the row
  // belongs to this student.
  const withdraw = async () => {
    if (!pass || !supabase) return;
    setBusy(true);
    setError('');
    const r = await db.rpc('cancel_practice_pass', { p_id: pass.id, p_note: null });
    if (r.error) setError(soft(r.error.message));
    else await load();
    setBusy(false);
  };

  const card = 'rounded-2xl border p-4';
  const label = 'block text-xs font-semibold mb-1.5';
  const input =
    'w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500';

  if (hasSession === false) {
    return (
      <div className={card + ' border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900'}>
        <div className="flex items-center gap-2 mb-1">
          <Clock className="w-4 h-4 text-slate-500" />
          <h3 className="text-sm font-bold">{t('Practice time', 'وقت التدريب')}</h3>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {t(
            'Sign in to ask for practice time. While a pass runs, the exams you start cost no solves.',
            'سجّل الدخول عشان تطلب وقت تدريب. ولما التصريح يشتغل، الامتحانات اللي تبدأها مش بتكلّف حلول.',
          )}
        </p>
        {onSignIn && (
          <button
            onClick={onSignIn}
            className="mt-3 w-full rounded-xl bg-indigo-600 px-3 py-2 text-sm font-semibold text-white"
          >
            {t('Sign in or create an account', 'سجّل الدخول أو اعمل حساب')}
          </button>
        )}
      </div>
    );
  }

  if (!loaded) {
    return (
      <div className={card + ' border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900'}>
        <div className="flex items-center gap-2 text-xs text-slate-500">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          {t('Checking your practice time…', 'بنتشيّك على وقت التدريب…')}
        </div>
      </div>
    );
  }

  const closed = pass && (pass.status === 'declined' || pass.status === 'cancelled' || pass.status === 'ended');

  return (
    <div className="space-y-3">
      <div
        className={
          card +
          (live
            ? ' border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40'
            : pass?.status === 'pending'
              ? ' border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40'
              : ' border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900')
        }
      >
        <div className="flex items-center gap-2 mb-1">
          {live ? (
            <Hourglass className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <Clock className="w-4 h-4 text-slate-500" />
          )}
          <h3 className="text-sm font-bold">{t('Practice time', 'وقت التدريب')}</h3>
        </div>

        {live ? (
          <>
            <p className="text-2xl font-bold tabular-nums text-emerald-700 dark:text-emerald-300" dir="ltr">
              {countdown(remaining)}
            </p>
            <p className="text-xs text-emerald-800 dark:text-emerald-200 mt-1">
              {t(
                `left, until ${stamp(pass!.ends_at)}. Every exam you start before then costs 0 solves.`,
                `باقيين، لحد ${stamp(pass!.ends_at)}. أي امتحان تبدأه قبل كده مش بيكلّف أي حلول.`,
              )}
            </p>
            {pass?.note && (
              <p className="mt-2 text-xs text-slate-600 dark:text-slate-400">
                {t('Your note: ', 'ملاحظتك: ')}
                {pass.note}
              </p>
            )}
            {confirmStop ? (
              <div className="mt-3 flex items-center gap-2">
                <button
                  onClick={() => void withdraw()}
                  disabled={busy}
                  className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                >
                  {t('Yes, stop it now', 'أيوه، وقّفه دلوقتي')}
                </button>
                <button onClick={() => setConfirmStop(false)} className="text-xs font-semibold text-slate-500">
                  {t('Keep it', 'سيبه')}
                </button>
              </div>
            ) : (
              <button
                onClick={() => setConfirmStop(true)}
                className="mt-3 text-xs font-semibold text-rose-600 dark:text-rose-400"
              >
                {t('Stop my pass early', 'وقّف التصريح بدري')}
              </button>
            )}
          </>
        ) : pass?.status === 'pending' ? (
          <>
            <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">
              {t('Waiting for approval', 'مستني الموافقة')}
            </p>
            <p className="text-xs text-amber-800 dark:text-amber-300 mt-1">
              {t(
                `You asked for ${duration(pass.requested_minutes, false)} on ${stamp(pass.requested_at)}. Exams stay charged until it is approved.`,
                `طلبت ${duration(pass.requested_minutes, true)} يوم ${stamp(pass.requested_at)}. الامتحانات بتتحسب عادي لحد ما تتوافق.`,
              )}
            </p>
            {pass.note && (
              <p className="mt-2 text-xs text-slate-600 dark:text-slate-400">
                {t('Your note: ', 'ملاحظتك: ')}
                {pass.note}
              </p>
            )}
            <div className="mt-3 flex items-center gap-3">
              <button onClick={() => void load()} className="text-xs font-semibold text-indigo-600 dark:text-indigo-400">
                {t('Check again', 'اتأكد تاني')}
              </button>
              <button
                onClick={() => void withdraw()}
                disabled={busy}
                className="text-xs font-semibold text-rose-600 dark:text-rose-400 disabled:opacity-50"
              >
                {t('Withdraw the request', 'اسحب الطلب')}
              </button>
            </div>
          </>
        ) : (
          <>
            {closed && (
              <div className="mb-3 rounded-xl bg-white/70 dark:bg-slate-950/40 px-3 py-2">
                <p className="flex items-center gap-1.5 text-xs font-semibold">
                  {pass!.status === 'declined' ? (
                    <XCircle className="w-3.5 h-3.5 text-rose-500" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5 text-slate-400" />
                  )}
                  {pass!.status === 'declined'
                    ? t('Your last request was not approved', 'طلبك الأخير ماتوافقش عليه')
                    : pass!.status === 'cancelled'
                      ? pass!.ended_by_me
                        ? t('You cancelled it', 'إنت لغيت التصريح')
                        : t('The team cancelled it', 'الفريق لغى التصريح')
                      : pass!.ended_kind === 'ended'
                        ? t('The team ended it early', 'الفريق وقّفه بدري')
                        : pass!.ended_kind === 'edited'
                          ? t('Its length was changed and it has now finished', 'المدة اتغيرت وخلص التصريح')
                          : t(
                              `Your pass finished (${duration(pass!.granted_minutes || pass!.requested_minutes, false)})`,
                              `التصريح خلص (${duration(pass!.granted_minutes || pass!.requested_minutes, true)})`,
                            )}
                </p>
                {pass!.decided_note && (
                  <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">{pass!.decided_note}</p>
                )}
                {pass!.ended_at && (
                  <p className="mt-1 text-[11px] text-slate-500">{stamp(pass!.ended_at)}</p>
                )}
              </div>
            )}
            <p className="text-xs text-slate-600 dark:text-slate-400 mb-3">
              {t(
                'Have an exam coming? Ask for a stretch of practice time. While it runs, the exams you start cost no solves.',
                'عندك امتحان؟ اطلب وقت تدريب. ولحد ما يخلص، الامتحانات اللي تبدأها مش بتكلّف حلول.',
              )}
            </p>

            <span className={label}>{t('How long do you want?', 'عايز وقت قد إيه؟')}</span>
            <div className="flex flex-wrap gap-1.5 mb-2">
              {[30, 60, 120, 180].map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    setMinutes(m);
                    setCustom('');
                  }}
                  className={
                    'rounded-lg border px-2.5 py-1 text-xs font-semibold ' +
                    (!custom.trim() && minutes === m
                      ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300'
                      : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300')
                  }
                >
                  {duration(m, ar)}
                </button>
              ))}
              <input
                type="number"
                inputMode="numeric"
                min={15}
                max={480}
                step={15}
                value={custom}
                onChange={(e) => setCustom(e.target.value)}
                placeholder={t('other', 'تاني')}
                className="w-20 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 text-xs"
                aria-label={t('Custom minutes', 'دقايق مخصصة')}
              />
            </div>

            {courses.length > 0 && (
              <div className="mb-2">
                <label className={label} htmlFor="pass-course">
                  {t('Which course? (optional)', 'أنهي كورس؟ (اختياري)')}
                </label>
                <select
                  id="pass-course"
                  className={input}
                  value={courseId}
                  onChange={(e) => setCourseId(e.target.value)}
                >
                  <option value="">{t('Not a specific course', 'مش كورس معين')}</option>
                  {courses.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.code} — {c.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <label className={label} htmlFor="pass-note">
              {t('What is it for?', 'الطلب ليه؟')}
            </label>
            <textarea
              id="pass-note"
              rows={2}
              maxLength={400}
              className={input + ' mb-2'}
              placeholder={t('For example: calculus midterm on Thursday', 'مثال: ميدتيرم كالكولاس الخميس')}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />

            <button
              onClick={() => void ask()}
              disabled={busy}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              {t('Ask for practice time', 'اطلب وقت تدريب')}
            </button>
          </>
        )}

        {error && <p className="mt-2 text-xs text-rose-600 dark:text-rose-400">{error}</p>}
      </div>
    </div>
  );
}
