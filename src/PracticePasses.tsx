import { useCallback, useEffect, useState } from 'react';
import { Check, Clock, Hourglass, Pencil, RefreshCw, Timer, X } from 'lucide-react';
import { supabase } from './lib/supabase';

type Row = {
  id: string;
  user_id: string;
  name: string;
  course_code: string | null;
  note: string | null;
  requested_minutes: number;
  granted_minutes: number | null;
  status: 'pending' | 'active' | 'declined' | 'cancelled' | 'ended';
  requested_at: string;
  starts_at: string | null;
  ends_at: string | null;
  remaining_seconds: number;
  decided_note: string | null;
  ended_kind: string | null;
  ended_at: string | null;
};

const duration = (mins: number, ar: boolean) => {
  if (mins % 60 === 0) {
    const h = mins / 60;
    if (ar) return h === 1 ? 'ساعة' : `${h} ساعات`;
    return h === 1 ? '1 hour' : `${h} hours`;
  }
  return ar ? `${mins} دقيقة` : `${mins} minutes`;
};

const stamp = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '';

const left = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m`;
};

// A request is not a chat message: this cadence keeps the list fresh without hammering the database.
const POLL_MS = 45000;

/**
 * Practice passes: a student asks for a stretch of exam practice, the owner or an admin approves a
 * duration here, and until it runs out every paper that student starts costs nothing. The window is
 * kept on the server; this page only decides it, shows it, and lets the owner cut it short.
 */
export default function PracticePasses({ lang = 'en', isOwner = false }: { lang?: 'en' | 'ar'; isOwner?: boolean }) {
  const ar = lang === 'ar';
  const t = (en: string, a: string) => (ar ? a : en);
  const db = supabase as NonNullable<typeof supabase>;

  const [rows, setRows] = useState<Row[]>([]);
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [decideNote, setDecideNote] = useState<Record<string, string>>({});
  const [edit, setEdit] = useState<Record<string, string>>({});
  const [confirmEnd, setConfirmEnd] = useState('');
  const [busyId, setBusyId] = useState('');
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async () => {
    if (!supabase) return;
    const r = await db.rpc('staff_practice_passes');
    if (r.error) setErr(r.error.message);
    else {
      setErr('');
      setRows((r.data || []) as Row[]);
    }
  }, [db]);

  useEffect(() => {
    void load();
  }, [load]);

  // Refresh while the tab is visible, pause when it is hidden, catch up the moment it comes back, and
  // stop when the page is left.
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

  // The countdowns are the server's remaining_seconds, ticked down locally so the page does not have
  // to ask again every second.
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(id);
  }, []);

  const decide = async (row: Row, approve: boolean, minutes: number | null) => {
    if (!supabase) return;
    setBusyId(row.id);
    setErr('');
    setNote('');
    const r = await db.rpc('decide_practice_pass', {
      p_id: row.id,
      p_approve: approve,
      p_minutes: approve ? minutes : null,
      p_note: (decideNote[row.id] || '').trim() || null,
    });
    if (r.error) setErr(r.error.message);
    else {
      setNote(
        approve
          ? t(
              `${row.name} has ${duration(minutes || row.requested_minutes, false)} of free practice now, and a message in their inbox.`,
              `${row.name} عنده ${duration(minutes || row.requested_minutes, true)} تدريب مجاني دلوقتي، ووصلته رسالة في صندوقه.`,
            )
          : t(`Request from ${row.name} declined, and they were told.`, `تم رفض طلب ${row.name}، ووصلته رسالة.`),
      );
      await load();
    }
    setBusyId('');
  };

  const cancel = async (row: Row) => {
    if (!supabase) return;
    setBusyId(row.id);
    setErr('');
    setNote('');
    const r = await db.rpc('cancel_practice_pass', {
      p_id: row.id,
      p_note: (decideNote[row.id] || '').trim() || null,
    });
    if (r.error) setErr(r.error.message);
    else {
      setNote(t(`Cancelled for ${row.name}.`, `اتلغى لـ ${row.name}.`));
      setConfirmEnd('');
      await load();
    }
    setBusyId('');
  };

  const endNow = async (row: Row) => {
    if (!supabase) return;
    setBusyId(row.id);
    setErr('');
    setNote('');
    const r = await db.rpc('end_practice_pass', {
      p_id: row.id,
      p_note: (decideNote[row.id] || '').trim() || null,
    });
    if (r.error) setErr(r.error.message);
    else {
      setNote(t(`Ended for ${row.name}. The next paper is charged again.`, `اتوقّف لـ ${row.name}. الامتحان الجاي بيتحسب تاني.`));
      setConfirmEnd('');
      await load();
    }
    setBusyId('');
  };

  const saveMinutes = async (row: Row) => {
    if (!supabase) return;
    const m = Math.floor(Number(edit[row.id] || 0));
    if (!m || m < 15) {
      setErr(t('Type a number of minutes, 15 or more.', 'اكتب عدد دقايق ١٥ أو أكتر.'));
      return;
    }
    setBusyId(row.id);
    setErr('');
    setNote('');
    const r = await db.rpc('set_practice_pass_minutes', { p_id: row.id, p_minutes: Math.min(480, m) });
    if (r.error) setErr(r.error.message);
    else {
      setNote(t(`Now ${duration(Math.min(480, m), false)} from when it started.`, `بقت ${duration(Math.min(480, m), true)} من وقت ما بدأت.`));
      setEdit((prev) => ({ ...prev, [row.id]: '' }));
      await load();
    }
    setBusyId('');
  };

  const pending = rows.filter((r) => r.status === 'pending');
  const decided = rows.filter((r) => r.status !== 'pending');
  const card = 'rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4';
  const smallBtn = 'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold disabled:opacity-50';

  return (
    <div className="space-y-4" dir={ar ? 'rtl' : 'ltr'}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Timer className="w-5 h-5 text-indigo-600" />
          <h2 className="text-lg font-bold">{t('Practice passes', 'تصاريح التدريب')}</h2>
        </div>
        <button
          onClick={() => void load()}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium"
        >
          <RefreshCw className="w-3.5 h-3.5" /> {t('Refresh', 'تحديث')}
        </button>
      </div>

      <p className="text-[11px] text-slate-500">
        {t(
          'A student asks for practice time from the exam page. Approve it with a duration and every exam they start until it runs out costs no solves. The window is enforced on the server, so it ends on time even if the page stays open. The student gets a message in their inbox either way, and the list below keeps itself up to date.',
          'الطالب بيطلب وقت تدريب من صفحة الامتحان. وافق بمدة، وكل امتحان يبدأه لحد ما المدة تخلص مش بيكلّف حلول. المدة محسوبة على السيرفر، فبتخلص في وقتها حتى لو الصفحة فضلت مفتوحة. الطالب بتوصله رسالة في صندوقه في الحالتين، والقائمة بتتحدث لوحدها.',
        )}
      </p>

      {err && (
        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
          {err}
        </div>
      )}
      {note && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
          {note}
        </div>
      )}

      <div className="space-y-3">
        <h3 className="text-sm font-bold flex items-center gap-2">
          {t('Waiting for you', 'مستنيين قرارك')}
          <span className="rounded-full bg-indigo-600 text-white text-[10px] font-bold px-2 py-0.5">{pending.length}</span>
        </h3>

        {!pending.length && (
          <div className={card}>
            <p className="text-xs text-slate-500">{t('No requests waiting right now.', 'مفيش طلبات مستنية دلوقتي.')}</p>
          </div>
        )}

        {pending.map((row) => (
          <div key={row.id} className={card + ' space-y-3'}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm font-bold">{row.name}</p>
                <p className="text-xs text-slate-500 mt-0.5">
                  {t('asked for', 'طالب')} <strong>{duration(row.requested_minutes, ar)}</strong> · {stamp(row.requested_at)}
                  {row.course_code ? ` · ${row.course_code}` : ''}
                </p>
              </div>
              <span className="rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-[10px] font-bold px-2 py-0.5">
                {t('pending', 'مستني')}
              </span>
            </div>

            {row.note && (
              <p className="rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 px-3 py-2 text-xs text-slate-700 dark:text-slate-300">
                {row.note}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {[60, 120].map((m) => (
                <button
                  key={m}
                  onClick={() => void decide(row, true, m)}
                  disabled={busyId === row.id}
                  className={smallBtn + ' bg-emerald-600 text-white'}
                >
                  <Check className="w-3.5 h-3.5" />
                  {t(`Approve ${duration(m, false)}`, `وافق ${duration(m, true)}`)}
                </button>
              ))}
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  inputMode="numeric"
                  min={15}
                  max={480}
                  step={15}
                  value={custom[row.id] || ''}
                  onChange={(e) => setCustom((prev) => ({ ...prev, [row.id]: e.target.value }))}
                  placeholder={t('minutes', 'دقايق')}
                  className="w-24 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5 text-xs"
                  aria-label={t('Custom minutes', 'دقايق مخصصة')}
                />
                <button
                  onClick={() => {
                    const m = Math.floor(Number(custom[row.id] || 0));
                    if (!m || m < 15) {
                      setErr(t('Type a number of minutes, 15 or more.', 'اكتب عدد دقايق ١٥ أو أكتر.'));
                      return;
                    }
                    void decide(row, true, Math.min(480, m));
                  }}
                  disabled={busyId === row.id}
                  className={smallBtn + ' border border-emerald-600 text-emerald-700 dark:text-emerald-400'}
                >
                  {t('Approve custom', 'وافق بمدة مخصصة')}
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 dark:border-slate-800 pt-2">
              <input
                value={decideNote[row.id] || ''}
                onChange={(e) => setDecideNote((prev) => ({ ...prev, [row.id]: e.target.value }))}
                placeholder={t('Note to the student (optional, goes in the message)', 'ملاحظة للطالب (اختياري، بتوصل في الرسالة)')}
                className="flex-1 min-w-[12rem] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5 text-xs"
              />
              <button
                onClick={() => void decide(row, false, null)}
                disabled={busyId === row.id}
                className={smallBtn + ' border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-400'}
              >
                <X className="w-3.5 h-3.5" />
                {t('Decline', 'ارفض')}
              </button>
              {isOwner && (
                <button
                  onClick={() => void cancel(row)}
                  disabled={busyId === row.id}
                  className={smallBtn + ' border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'}
                >
                  {t('Cancel the request', 'الغي الطلب')}
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-bold pt-2">{t('Running and recent', 'الشغال والأخير')}</h3>
        {!decided.length && (
          <div className={card}>
            <p className="text-xs text-slate-500">{t('Nothing yet.', 'لسه مفيش حاجة.')}</p>
          </div>
        )}
        {decided.map((row) => {
          const running = row.status === 'active' && row.ends_at && Date.parse(row.ends_at) > now;
          const mins = row.granted_minutes || row.requested_minutes;
          return (
            <div key={row.id} className={card + ' space-y-3'}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-semibold">{row.name}</p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {duration(mins, ar)}
                    {row.course_code ? ` · ${row.course_code}` : ''} · {stamp(row.requested_at)}
                    {row.decided_note ? ` · ${row.decided_note}` : ''}
                  </p>
                </div>
                {running ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 text-[10px] font-bold px-2 py-0.5">
                    <Hourglass className="w-3 h-3" />
                    {t('running,', 'شغال،')} {left(row.remaining_seconds)} {t('left', 'باقي')}
                  </span>
                ) : row.status === 'declined' ? (
                  <span className="rounded-full bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300 text-[10px] font-bold px-2 py-0.5">
                    {t('declined', 'مرفوض')}
                  </span>
                ) : row.status === 'cancelled' ? (
                  <span className="rounded-full bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] font-bold px-2 py-0.5">
                    {t('cancelled', 'ملغي')} {stamp(row.ended_at)}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-bold px-2 py-0.5">
                    <Clock className="w-3 h-3" />
                    {row.ended_kind === 'ended' ? t('ended early', 'اتوقّف بدري') : t('ended', 'خلص')} {stamp(row.ends_at)}
                  </span>
                )}
              </div>

              {running && isOwner && (
                <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 dark:border-slate-800 pt-2">
                  {confirmEnd === row.id ? (
                    <>
                      <button
                        onClick={() => void endNow(row)}
                        disabled={busyId === row.id}
                        className={smallBtn + ' bg-rose-600 text-white'}
                      >
                        {t('Yes, end it now', 'أيوه، وقّفه دلوقتي')}
                      </button>
                      <button onClick={() => setConfirmEnd('')} className="text-xs font-semibold text-slate-500">
                        {t('Keep it running', 'سيبه شغال')}
                      </button>
                    </>
                  ) : (
                    <button
                      onClick={() => setConfirmEnd(row.id)}
                      className={smallBtn + ' border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-400'}
                    >
                      <X className="w-3.5 h-3.5" />
                      {t('End now', 'وقّفه دلوقتي')}
                    </button>
                  )}
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      inputMode="numeric"
                      min={15}
                      max={480}
                      step={15}
                      value={edit[row.id] || ''}
                      onChange={(e) => setEdit((prev) => ({ ...prev, [row.id]: e.target.value }))}
                      placeholder={String(mins)}
                      className="w-24 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5 text-xs"
                      aria-label={t('New length in minutes', 'المدة الجديدة بالدقايق')}
                    />
                    <button
                      onClick={() => void saveMinutes(row)}
                      disabled={busyId === row.id}
                      className={smallBtn + ' border border-indigo-300 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300'}
                    >
                      <Pencil className="w-3.5 h-3.5" />
                      {t('Set length', 'غيّر المدة')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
