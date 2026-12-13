import { Fragment, useEffect, useState, useCallback } from 'react';
import { RefreshCw, ShieldCheck, Users, KeyRound, Copy, Check, Ban, Activity } from 'lucide-react';
import { invokeSolve, invokeStaff, supabase } from './lib/supabase';

type Row = {
  user_id: string;
  email: string;
  full_name: string | null;
  role: string;
  tier: string;
  solves_today: number;
  tier_limit: number;
  override_limit: number | null;
  bonus: number;
  effective_limit: number;
  remaining: number;
  joined: string;
  last_active: string | null;
  banned: boolean;
  email_unverified: boolean;
  allow_unverified: boolean;
  sheets_access: boolean;
};

type PendingReq = {
  request_id: string;
  user_id: string;
  full_name: string | null;
  email: string;
  student_no: string | null;
  message: string | null;
  university_name: string;
  created_at: string;
};

type Act = {
  id: string;
  at: string;
  question: string | null;
  course_id: string | null;
  lane_provider: string | null;
  lane_model: string | null;
  ip: string | null;
};

type IpBan = {
  ip: string;
  active: boolean;
  note: string | null;
  created_at: string;
  lifted_at: string | null;
};

type Guest = {
  token: string;
  ip: string | null;
  user_agent: string | null;
  solves: number;
  first_seen: string;
  last_seen: string;
  banned: boolean;
};

type Counts = {
  viewer: string;
  total: number;
  students: number;
  university: number;
  professors: number;
  admins: number;
  solves_today: number;
};

type Filter = 'all' | 'student' | 'university' | 'professor' | 'admin' | 'guests';

// The breakdown comes back with fixed English labels; the Arabic screen shows its own words.
const BALANCE_LABELS: Record<string, [string, string]> = {
  Invites: ['Invites', 'دعوات'],
  'Daily grant': ['Daily grant', 'الرصيد اليومي'],
  'Promo codes': ['Promo codes', 'أكواد البرومو'],
  'Daily claims': ['Daily claims', 'المطالبات اليومية'],
  'Solves used': ['Solves used', 'حلول مستخدمة'],
  'Added by you': ['Added by you', 'أضفتها أنت'],
  'Not granted yet': ['Not granted yet', 'لسه ما اتضافش'],
  Total: ['Total', 'الإجمالي'],
};

// Exam attempts record why one was ended by the lock, as a short code.
const VOID_LABELS: Record<string, [string, string]> = {
  tab_hidden: ['left the exam tab', 'ساب تاب الامتحان'],
  window_blur: ['another window took focus', 'نافذة تانية خدت التركيز'],
  fullscreen_exit: ['left fullscreen', 'خرج من ملء الشاشة'],
  page_leave: ['left the exam page', 'ساب صفحة الامتحان'],
  restarted: ['a new attempt was started', 'بدأ محاولة جديدة'],
};

const fmtDate = (iso: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
};


const UI_RANK: Record<string, number> = { owner: 4, admin: 3, professor: 2, student: 1 };

export default function AdminUsers({ role, lang = 'en' }: { role: string; lang?: string }) {
  // The page is bilingual; stored data (emails, roles) stays as it is in the database.
  const ar = lang === 'ar';
  const t = (en: string, arText: string) => (ar ? arText : en);
  // Same order as the server: an owner keeps every control, an admin gets the two actions only.
  const rank = UI_RANK[String(role || '').toLowerCase()] ?? 1;
  const isAdmin = rank >= 3;
  const isOwner = rank >= 4;
  const [rows, setRows] = useState<Row[]>([]);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // Students who asked for their university and are still waiting. The request also lands in the
  // Inbox as a message, but that buries it; this is the one place an admin can clear the queue.
  const [pend, setPend] = useState<PendingReq[]>([]);
  const [breakdown, setBreakdown] = useState<{ label: string; amount: number }[] | null>(null);
  const [exams, setExams] = useState<
    { id: string; course_code: string | null; status: string; score: number | null; total: number | null; started_at: string; submitted_at: string | null; void_reason: string | null; void_at: string | null }[] | null
  >(null);
  const [balDraft, setBalDraft] = useState('');
  const [fresh, setFresh] = useState<{ email: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [openUser, setOpenUser] = useState<string | null>(null);
  const [acts, setActs] = useState<Record<string, Act[]>>({});
  const [ipDraft, setIpDraft] = useState('');
  const [ipNote, setIpNote] = useState('');
  const [ips, setIps] = useState<IpBan[]>([]);
  const [guests, setGuests] = useState<Guest[]>([]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [detail, setDetail] = useState<any | null>(null);
  const [detailFor, setDetailFor] = useState<string | null>(null);
  const [unis, setUnis] = useState<{ id: string; name: string; courses: number }[]>([]);
  const [grantUni, setGrantUni] = useState('');
  const [grantNote, setGrantNote] = useState('');
  // The same two columns the ticket control writes: support_block_until and solve_block_until.
  const [blocks, setBlocks] = useState<Record<string, { support: string | null; solve: string | null }>>({});
  const [blockPick, setBlockPick] = useState<Record<string, 'support' | 'solve' | 'both'>>({});

  const load = useCallback(async () => {
    if (!supabase) {
      setErr('Supabase is not configured.');
      return;
    }
    const c = await supabase.rpc('staff_counts');
    if (c.error) setErr(c.error.message);
    else setCounts(c.data as Counts);
    if (!isAdmin) return;
    const r = await supabase.rpc('admin_user_overview');
    if (r.error) setErr(r.error.message);
    else setRows((r.data || []) as Row[]);
    const ip = await supabase.rpc('staff_ip_bans');
    if (!ip.error) setIps((ip.data || []) as IpBan[]);
    const ul = await supabase.rpc('universities_list');
    if (!ul.error) setUnis(((ul.data || []) as { id: string; name: string; courses: number }[]));
    const g = await supabase.rpc('owner_guest_sessions');
    if (!g.error) setGuests((g.data || []) as Guest[]);
    const pq = await supabase.rpc('staff_pending_access_requests');
    if (!pq.error) setPend((pq.data || []) as PendingReq[]);
    const bl = await supabase.rpc('admin_block_states');
    if (!bl.error) {
      const map: Record<string, { support: string | null; solve: string | null }> = {};
      ((bl.data || []) as { user_id: string; support_block_until: string | null; solve_block_until: string | null }[]).forEach((x) => {
        map[x.user_id] = { support: x.support_block_until, solve: x.solve_block_until };
      });
      setBlocks(map);
    }
  }, [isAdmin]);

  useEffect(() => {
    void load();
  }, [load]);

  // The counts on this page are watched, so the table refreshes itself every 30 seconds. It replaces
  // only the numbers: the filter, the search box, an open row and anything typed into a field live in
  // their own state, so a refresh never clears them. A write in flight pauses the timer.
  useEffect(() => {
    if (busy) return;
    const every = setInterval(() => {
      void load();
    }, 30000);
    return () => clearInterval(every);
  }, [load, busy]);

  // Approve or refuse a waiting university request in one click. The server writes the message the
  // student reads, so nothing here needs typing.
  const decidePending = async (row: PendingReq, approve: boolean) => {
    if (!supabase) return;
    setBusy('pend:' + row.request_id);
    const r = await supabase.rpc('decide_university_access', { p_request: row.request_id, p_approve: approve });
    setBusy(null);
    if (r.error) setErr(r.error.message);
    else setPend((prev) => prev.filter((x) => x.request_id !== row.request_id));
  };

  const grantAccess = async () => {
    if (!supabase || !detailFor || !grantUni) return;
    setBusy('grant');
    setGrantNote('');
    const r = await supabase.rpc('admin_set_user_university', { p_user: detailFor, p_university: grantUni });
    setBusy(null);
    if (r.error) {
      setGrantNote(r.error.message);
      return;
    }
    setGrantNote(t('Access granted.', 'تم إعطاء الصلاحية.'));
    setGrantUni('');
    await openDetail(detailFor);
  };

  const revokeAccess = async () => {
    if (!supabase || !detailFor) return;
    setBusy('revoke');
    setGrantNote('');
    const r = await supabase.rpc('admin_clear_user_university', { p_user: detailFor });
    setBusy(null);
    if (r.error) {
      setGrantNote(r.error.message);
      return;
    }
    setGrantNote(t('Access removed.', 'تم سحب الصلاحية.'));
    await openDetail(detailFor);
  };

  const openDetail = async (id: string) => {
    if (!supabase) return;
    setDetailFor(id);
    setDetail(null);
    setBreakdown(null);
    setExams(null);
    const { data, error } = await supabase.rpc('admin_user_detail', { p_user: id });
    if (error) {
      setErr(error.message);
      setDetailFor(null);
      return;
    }
    setDetail(data);
    const b = await supabase.rpc('admin_balance_breakdown', { p_user: id });
    setBreakdown(b.error ? null : ((b.data || []) as { label: string; amount: number }[]));
    const x = await supabase.rpc('admin_user_exams', { p_user: id });
    setExams(x.error ? null : ((x.data || []) as typeof exams));
  };

  const run = async (id: string, fn: () => PromiseLike<{ error: { message: string } | null }>, okNote: string) => {
    setBusy(id);
    setErr(null);
    setNote(null);
    const { error } = await fn();
    if (error) setErr(error.message);
    else {
      setNote(okNote);
      await load();
    }
    setBusy(null);
  };

  const adjustDetail = (sign: 1 | -1) => {
    // Both buttons are one-off changes to the running balance: nothing here sets a daily allowance.
    if (!supabase || !detailFor) return;
    const raw = balDraft.trim();
    const n = Math.trunc(Number(raw));
    if (!raw || !Number.isFinite(n) || n <= 0) {
      setErr('Enter a whole number of solves, for example 25.');
      return;
    }
    const amount = Math.min(n, 1000);
    const delta = sign > 0 ? amount : -amount;
    const who = detail?.email || 'this account';
    // The number is an amount, not a new total: the daily limit moves by it, floored at zero,
    // and the balance moves by the same amount. The server returns both so the note is exact.
    setBusy('detail:limit');
    setErr(null);
    setNote(null);
    void (async () => {
      const { data, error } = await supabase!.rpc('admin_adjust_balance', { target_user: detailFor, delta });
      if (error) setErr(error.message);
      else {
        const r = (data || {}) as { balance?: number; limit?: number };
        setNote(
          `${sign > 0 ? 'Added' : 'Removed'} ${amount} ${amount === 1 ? 'solve' : 'solves'} ${sign > 0 ? 'to' : 'from'} ${who}. ` +
            `The daily limit is now ${r.limit ?? '?'} and the balance is ${r.balance ?? '?'}.`,
        );
        setBalDraft('');
        await openDetail(detailFor);
      }
      setBusy(null);
    })();
  };

  const resetUsage = (r: Row) => {
    void run(
      r.user_id + ':reset',
      () => supabase!.rpc('admin_reset_usage', { target_user: r.user_id }),
      `Today's usage for ${r.email} reset to zero.`
    );
  };

  const setTier = (r: Row, tier: string) => {
    void run(
      r.user_id + ':tier',
      () => supabase!.rpc('admin_set_tier', { target_user: r.user_id, new_tier: tier }),
      `${r.email} is now ${tier}.`
    );
  };

  // A reset sets a new password and shows it once. Nothing can read an existing one.
  const resetPassword = async (r: Row) => {
    setBusy(r.user_id + ':reset-pass');
    setErr(null);
    setNote(null);
    setCopied(false);
    try {
      const data = await invokeSolve({ mode: 'admin_reset_password', user_id: r.user_id });
      setFresh({ email: data?.email || r.email, password: String(data?.password || '') });
      setNote(`New password set for ${data?.email || r.email}.`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  // One mechanism for a block, everywhere: the same two columns the ticket control writes, so there
  // is no second switch that can be set while the other is read. Timed blocks live in the ticket,
  // where the end time is previewed; this page applies the until-lifted case.
  const blockForever = (r: Row) => {
    const target = blockPick[r.user_id] || 'solve';
    const what = target === 'both' ? 'solving and tickets' : target === 'support' ? 'tickets' : 'solving';
    if (!window.confirm(`Block ${what} for ${r.email} until you lift it?`)) return;
    void run(
      r.user_id + ':block',
      () => supabase!.rpc('admin_set_block', { p_user: r.user_id, p_target: target, p_value: 0, p_unit: 'forever' }),
      `${r.email}: blocked ${what} until you lift it.`
    );
  };

  const liftBlocks = (r: Row) => {
    if (!window.confirm(`Lift every block on ${r.email}?`)) return;
    void run(
      r.user_id + ':block',
      () => supabase!.rpc('admin_set_block', { p_user: r.user_id, p_target: 'both', p_value: 0, p_unit: 'lift' }),
      `${r.email}: blocks lifted.`
    );
  };

  const loadActivity = async (r: Row) => {
    if (openUser === r.user_id) {
      setOpenUser(null);
      return;
    }
    setOpenUser(r.user_id);
    if (acts[r.user_id]) return;
    const res = await supabase!.rpc('staff_user_activity', { p_user: r.user_id, p_limit: 50 });
    if (res.error) setErr(res.error.message);
    else setActs((a) => ({ ...a, [r.user_id]: (res.data || []) as Act[] }));
  };

  const setIpBan = (ip: string, ban: boolean, note?: string | null) => {
    if (!ip.trim()) {
      setErr('Enter an IP address first.');
      return;
    }
    void run(
      'ip:' + ip,
      () => supabase!.rpc('staff_set_ip_ban', { p_ip: ip.trim(), p_ban: ban, p_note: note ?? null }),
      ban ? `${ip.trim()} is banned. Guests and signed-in users from it are refused.` : `${ip.trim()} is unbanned.`
    );
  };

  const activeLabel = (iso: string | null): { text: string; tone: 'good' | 'warn' | 'bad' } => {
    if (!iso) return { text: t('Never signed in', 'لم يسجّل دخول أبدًا'), tone: 'bad' };
    const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
    if (days <= 0) return { text: t('Active today', 'نشط اليوم'), tone: 'good' };
    if (days === 1) return { text: t('Active yesterday', 'نشط أمس'), tone: 'good' };
    if (days <= 7) return { text: ar ? `نشط من ${days} أيام` : `Active ${days} days ago`, tone: 'warn' };
    return { text: ar ? `غير نشط من ${days} يوم` : `Inactive ${days} days`, tone: 'bad' };
  };

  const needle = q.trim().toLowerCase();
  const shown = rows.filter((r) => {
    if (filter !== 'all') {
      if (filter === 'student' && r.role !== 'student') return false;
      if (filter === 'professor' && r.role !== 'professor') return false;
      if (filter === 'admin' && r.role !== 'admin') return false;
      if (filter === 'university' && r.tier !== 'university') return false;
    }
    if (!needle) return true;
    return `${r.full_name || ''} ${r.email || ''}`.toLowerCase().includes(needle);
  });

  const card = (label: string, value: number | string) => (
    <div key={label} className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
      <div className="text-[11px] uppercase tracking-wide text-slate-500">{label}</div>
      <div className="text-2xl font-bold text-slate-900 dark:text-slate-100">{value}</div>
    </div>
  );

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Users className="w-5 h-5 text-indigo-600" />
          <h2 className="text-lg font-bold">{t('Users', 'المستخدمون')}</h2>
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
          'Supabase stores passwords as hashes, so no one, admin included, can read an existing one. The per-user action below sets a brand new password and shows it to you once to pass on. It is a reset, not a reveal.',
          'قاعدة البيانات تخزّن كلمات المرور مشفّرة، فمفيش حد - ولا المشرف - يقدر يقرأ كلمة مرور موجودة. الزر الموجود أمام كل مستخدم بيعمل كلمة مرور جديدة ويعرضها لك مرة واحدة لتمررها له. ده إعادة تعيين، مش كشف لكلمة المرور القديمة.',
        )}
      </p>

      {pend.length > 0 && (
        <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 space-y-3">
          <div className="text-xs font-semibold text-amber-900 dark:text-amber-200">
            {t(
              `${pend.length} waiting for university approval`,
              `${pend.length} مستني موافقة الجامعة`,
            )}
          </div>
          <div className="space-y-2">
            {pend.map((p) => (
              <div
                key={p.request_id}
                className="flex flex-wrap items-center gap-2 justify-between p-2 rounded-lg bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-900"
              >
                <div className="text-[11px] leading-snug">
                  <div className="font-semibold text-slate-800 dark:text-slate-100">
                    {p.full_name || p.email} <span className="font-normal text-slate-500">· {p.email}</span>
                  </div>
                  <div className="text-slate-500">
                    {p.university_name}
                    {p.student_no ? ` · ${t('student no.', 'رقم الطالب')} ${p.student_no}` : ''}
                    {p.message ? ` · ${p.message.slice(0, 80)}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => void decidePending(p, true)}
                    disabled={busy === 'pend:' + p.request_id}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-[11px] font-semibold disabled:opacity-50"
                  >
                    {t('Approve', 'موافقة')}
                  </button>
                  <button
                    onClick={() => void decidePending(p, false)}
                    disabled={busy === 'pend:' + p.request_id}
                    className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-[11px] font-medium disabled:opacity-50"
                  >
                    {t('Refuse', 'رفض')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {fresh && (
        <div className="p-4 rounded-xl bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-900 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-indigo-800 dark:text-indigo-200">
              <KeyRound className="w-4 h-4" /> {t('New password for', 'كلمة مرور جديدة لـ')} {fresh.email}
            </div>
            <button
              onClick={() => setFresh(null)}
              className="text-[11px] text-indigo-700 dark:text-indigo-300 underline"
            >
              {t('Done', 'تم')}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <code className="px-2 py-2 rounded-lg bg-white dark:bg-slate-950 border border-indigo-200 dark:border-indigo-900 font-mono text-sm select-all">
              {fresh.password}
            </code>
            <button
              onClick={() => {
                void navigator.clipboard.writeText(fresh.password);
                setCopied(true);
              }}
              className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-indigo-600 text-white text-xs font-semibold"
            >
              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? t('Copied', 'تم النسخ') : t('Copy', 'نسخ')}
            </button>
          </div>
          <p className="text-[11px] text-indigo-800 dark:text-indigo-200">
            {t(
              'This replaced the old password and will not be shown again after you close it. Send it to the student yourself; nothing here stores it.',
              'دي بتحل محل كلمة المرور القديمة ومش هتظهر تاني بعد ما تقفل. ابعت الكلمة للطالب بنفسك؛ مفيش حاجة هنا بتحتفظ بيها.',
            )}
          </p>
        </div>
      )}

      {counts && (
        <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
          {card(t('Total users', 'إجمالي المستخدمين'), counts.total)}
          {card(t('Students', 'الطلاب'), counts.students)}
          {card(t('University', 'جامعي'), counts.university)}
          {card(t('Professors', 'الأساتذة'), counts.professors)}
          {card(t('Admins', 'المشرفون'), counts.admins)}
          {card(t('Solves today', 'حلول اليوم'), counts.solves_today)}
        </div>
      )}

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

      {!isAdmin && (
        <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-sm text-slate-600 dark:text-slate-300">
          <div className="flex items-center gap-2 font-semibold mb-1">
            <ShieldCheck className="w-4 h-4 text-indigo-600" /> {t('Professor view', 'عرض الأستاذ')}
          </div>
          {t(
            'These are the site-wide counts. The per-user list, emails and limits are admin-only; the knowledge base is on the Professor Admin KB page.',
            'دي أرقام الموقع كله. قائمة المستخدمين والإيميلات والحدود للمشرفين فقط؛ ملفات الأستاذ موجودة في صفحة إدارة ملفات الأستاذ.',
          )}
        </div>
      )}

      {isAdmin && (
        <>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={t('Search a user by name or email', 'ابحث عن مستخدم بالاسم أو الإيميل')}
            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
          />
          <div className="flex flex-wrap gap-2">
            {(['all', 'student', 'university', 'professor', 'admin', 'guests'] as Filter[]).map((f) => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold capitalize border ${
                  filter === f
                    ? 'bg-indigo-600 text-white border-indigo-600'
                    : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                }`}
              >
                {t(f, ({ all: 'الكل', student: 'طالب', university: 'جامعي', professor: 'أستاذ', admin: 'مشرف', guests: 'الضيوف' } as Record<string, string>)[f] || f)}
              </button>
            ))}
          </div>

          {filter === 'guests' ? (
            <>
            <p className="text-[11px] text-slate-500">
              {t(
                'Guests are people who used the site without signing in. Each row is one browser session, keyed by a token that browser keeps, with the IP it came from. IP is a rough identifier: mobile networks and whole campuses can put many people behind one address, so check the solve count and timing before banning.',
                'الضيوف هم من استخدموا الموقع بدون تسجيل دخول. كل سطر جلسة متصفح واحدة، مربوطة بتوكن يحتفظ به المتصفح، مع عنوان IP الذي جاءت منه. العنوان تقدير تقريبي: شبكات الموبايل والجامعات كلها قد تظهر بعنوان واحد، فتحقق من عدد الحلول والتوقيت قبل الحظر.',
              )}
            </p>
            <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 dark:bg-slate-900 text-slate-500">
                  <tr>
                    <th className="text-left px-2 py-2 font-semibold">{t('Guest IP', 'IP الزائر')}</th>
                    <th className="text-left px-2 py-2 font-semibold">{t('Role', 'الدور')}</th>
                    <th className="text-left px-2 py-2 font-semibold">{t('Tier', 'الفئة')}</th>
                    <th className="text-left px-2 py-2 font-semibold">{t('Solves', 'الحلول')}</th>
                    <th className="text-left px-2 py-2 font-semibold">{t('Daily limit', 'الحد اليومي')}</th>
                    <th className="text-left px-2 py-2 font-semibold">{t('Remaining', 'المتبقي')}</th>
                    <th className="text-left px-2 py-2 font-semibold">{t('First seen', 'أول ظهور')}</th>
                    <th className="text-left px-2 py-2 font-semibold">{t('Last active', 'آخر نشاط')}</th>
                    <th className="text-left px-2 py-2 font-semibold">{t('Status', 'الحالة')}</th>
                    <th className="text-left px-2 py-2 font-semibold">{t('Controls', 'التحكم')}</th>
                  </tr>
                </thead>
                <tbody>
                  {guests.map((g) => (
                    <tr key={g.token} className="border-t border-slate-100 dark:border-slate-800">
                      <td className="px-2 py-2 font-mono text-slate-800 dark:text-slate-200 max-w-[170px]">
                        {g.ip || t('no IP', 'بدون IP')}
                        {g.banned && (
                          <span className="ml-1.5 px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300 text-[10px] font-bold uppercase">
                            {t('banned', 'محظور')}
                          </span>
                        )}
                        <div className="text-[10px] text-slate-400 truncate max-w-[165px]" title={g.user_agent || ''}>
                          {g.user_agent || t('unknown device', 'جهاز غير معروف')}
                        </div>
                      </td>
                      <td className="px-2 py-2 capitalize">{t('guest', 'زائر')}</td>
                      <td className="px-2 py-2 capitalize">{t('guest', 'زائر')}</td>
                      <td className="px-2 py-2">{g.solves}</td>
                      <td className="px-2 py-2">{t('2 / session', '٢ لكل جلسة')}</td>
                      <td className="px-2 py-2 text-slate-500">—</td>
                      <td className="px-2 py-2">{fmtDate(g.first_seen)}</td>
                      <td className="px-2 py-2">{fmtDate(g.last_seen)}</td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        <span
                          className={`font-semibold ${
                            g.banned ? 'text-rose-600' : Date.now() - new Date(g.last_seen).getTime() < 86400000 ? 'text-emerald-600' : 'text-amber-600'
                          }`}
                        >
                          {g.banned ? t('Banned', 'محظور') : Date.now() - new Date(g.last_seen).getTime() < 86400000 ? t('Active today', 'نشط اليوم') : t('Idle', 'غير نشط')}
                        </span>
                      </td>
                      <td className="px-2 py-2">
                        <button
                          onClick={() => setIpBan(g.ip || '', !g.banned, 'Guest session, ' + g.solves + ' solves')}
                          disabled={!g.ip || busy === 'ip:' + g.ip}
                          title={g.ip ? 'Bans every guest and signed-in user on this address.' : 'No IP recorded for this session.'}
                          className={`flex items-center gap-1 px-2 py-1 rounded font-semibold disabled:opacity-40 ${
                            g.banned
                              ? 'bg-emerald-600 text-white'
                              : 'border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300'
                          }`}
                        >
                          <Ban className="w-3 h-3" /> {g.banned ? t('Unban', 'رفع الحظر') : t('Ban', 'حظر')}
                        </button>
                      </td>
                    </tr>
                  ))}
                  {!guests.length && (
                    <tr>
                      <td colSpan={10} className="px-3 py-6 text-center text-slate-500">
                        {t('No guest sessions recorded yet. A row appears the first time someone solves without signing in.', 'لا توجد جلسات زوار مسجلة بعد. يظهر سطر أول مرة يحل فيها حد بدون تسجيل دخول.')}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            </>
          ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 dark:bg-slate-900 text-slate-500">
                <tr>
                  <th className="text-left px-2 py-2 font-semibold">{t('Name', 'الاسم')}</th>
                  <th className="text-left px-2 py-2 font-semibold">{t('Role', 'الدور')}</th>
                  <th className="text-left px-2 py-2 font-semibold">{t('Tier', 'الفئة')}</th>
                  <th className="text-left px-2 py-2 font-semibold">{t('Used today', 'المستخدم اليوم')}</th>
                  <th className="text-left px-2 py-2 font-semibold">{t('Per day', 'يوميًا')}</th>
                  <th className="text-left px-2 py-2 font-semibold">{t('Balance', 'الرصيد')}</th>
                  <th className="text-left px-2 py-2 font-semibold">{t('Joined', 'تاريخ الانضمام')}</th>
                  <th className="text-left px-2 py-2 font-semibold">{t('Last active', 'آخر نشاط')}</th>
                  <th className="text-left px-2 py-2 font-semibold">{t('Status', 'الحالة')}</th>
                  <th className="text-left px-2 py-2 font-semibold">{t('Controls', 'التحكم')}</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <Fragment key={r.user_id}>
                  <tr
                    onClick={(e) => {
                      if ((e.target as HTMLElement).closest('button, input, select, a')) return;
                      void openDetail(r.user_id);
                    }}
                    className="border-t border-slate-100 dark:border-slate-800 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50"
                  >
                    <td className="px-2 py-2 font-medium text-slate-800 dark:text-slate-200 max-w-[170px]" title={r.email}>
                      <div className="truncate max-w-[165px]">{r.full_name || r.email}</div>
                      {r.full_name && (
                        <div className="truncate max-w-[165px] text-[10px] font-normal text-slate-500">{r.email}</div>
                      )}
                      <div className="flex flex-wrap gap-1 mt-0.5">
                      {(blocks[r.user_id]?.support || blocks[r.user_id]?.solve) && (
                        <span
                          className="px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300 text-[10px] font-bold uppercase"
                          title={[
                            blocks[r.user_id]?.support ? `tickets blocked until ${blocks[r.user_id]?.support === 'infinity' ? 'you lift it' : new Date(String(blocks[r.user_id]?.support)).toLocaleString()}` : '',
                            blocks[r.user_id]?.solve ? `solving blocked until ${blocks[r.user_id]?.solve === 'infinity' ? 'you lift it' : new Date(String(blocks[r.user_id]?.solve)).toLocaleString()}` : '',
                          ].filter(Boolean).join(' · ')}
                        >
                          {blocks[r.user_id]?.support && blocks[r.user_id]?.solve
                            ? t('blocked', 'محظور')
                            : blocks[r.user_id]?.support
                              ? t('tickets blocked', 'الدعم موقوف')
                              : t('solving blocked', 'الحل موقوف')}
                        </span>
                      )}
                      {r.email_unverified && (
                        <span
                          className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300 text-[10px] font-bold uppercase"
                          title="The email address was never confirmed. The account cannot solve until it is confirmed or you let it in."
                        >
                          {t('unverified', 'غير مؤكد')}
                        </span>
                      )}
                      </div>
                    </td>
                    <td className="px-2 py-2 capitalize">{r.role}</td>
                    <td className="px-2 py-2 capitalize">{r.tier}</td>
                    <td className="px-2 py-2">{r.solves_today}</td>
                    <td className="px-2 py-2">{r.tier_limit < 0 ? t('Unlimited', 'غير محدود') : r.tier_limit}</td>
                    <td className="px-2 py-2 font-semibold text-slate-800 dark:text-slate-200">
                      {r.effective_limit < 0 ? t('Unlimited', 'غير محدود') : Math.max(0, r.remaining)}
                      {r.bonus > 0 && (
                        <span className="ml-1 text-[10px] text-emerald-600 font-semibold">+{r.bonus} {t('promo', 'برومو')}</span>
                      )}
                    </td>
                    <td className="px-2 py-2">{fmtDate(r.joined)}</td>
                    <td className="px-2 py-2">{fmtDate(r.last_active)}</td>
                    <td className="px-2 py-2 whitespace-nowrap">
                      <span
                        className={`font-semibold ${
                          activeLabel(r.last_active).tone === 'good'
                            ? 'text-emerald-600'
                            : activeLabel(r.last_active).tone === 'warn'
                              ? 'text-amber-600'
                              : 'text-rose-600'
                        }`}
                      >
                        {activeLabel(r.last_active).text}
                      </span>
                    </td>
                    <td className="px-2 py-2">
                      <div className="flex flex-wrap items-center gap-1.5 min-w-[300px] max-w-[340px]">
                        <button
                          onClick={() => resetUsage(r)}
                          disabled={busy === r.user_id + ':reset'}
                          className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 font-semibold disabled:opacity-50"
                        >
                          {t('Reset today', 'تصفير اليوم')}
                        </button>
                        {r.email_unverified && (
                          <button
                            onClick={() =>
                              void run(
                                'unv:' + r.user_id,
                                () => invokeStaff({ action: 'confirm_email', user_id: r.user_id }),
                                `${r.email} is confirmed now and can sign in. The audit log records that you let it in.`
                              )
                            }
                            disabled={busy === 'unv:' + r.user_id}
                            title="Confirms this address for them, so the account can sign in without the email link. One way: it cannot be un-confirmed."
                            className="px-2 py-1 rounded border border-amber-300 dark:border-amber-800 text-amber-700 dark:text-amber-300 font-semibold disabled:opacity-50"
                          >
                            {t('Let in', 'اسمح بالدخول')}
                          </button>
                        )}
                        {r.allow_unverified && (
                          <span
                            className="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 text-[10px] font-bold uppercase"
                            title="An owner or admin confirmed this address by hand instead of the user clicking the link."
                          >
                            {t('let in by staff', 'مسموح من الفريق')}
                          </span>
                        )}
                        {isOwner && (
                          <button
                            onClick={() =>
                              void run(
                                'sheets:' + r.user_id,
                                () => supabase!.rpc('owner_set_sheets_access', { p_user: r.user_id, p_allow: !r.sheets_access }),
                                r.sheets_access
                                  ? `${r.email} can no longer read the course sheets.`
                                  : `${r.email} can read the course sheets again, whatever their university.`,
                              )
                            }
                            disabled={busy === 'sheets:' + r.user_id}
                            title={t(
                              'Course sheets: the per-account override, on top of the university rule. It does not change their university or their solves.',
                              'شيتات المقررات: استثناء لهذا الحساب فوق قاعدة الجامعة. لا يغيّر جامعته ولا عدد حلوله.',
                            )}
                            className={`px-2 py-1 rounded border font-semibold disabled:opacity-50 ${
                              r.sheets_access
                                ? 'border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                                : 'border-slate-300 dark:border-slate-700'
                            }`}
                          >
                            {r.sheets_access ? t('Sheets: on', 'الشيتات: مفعّلة') : t('Sheets: off', 'الشيتات: موقوفة')}
                          </button>
                        )}
                        <button
                          onClick={() => void resetPassword(r)}
                          disabled={busy === r.user_id + ':reset-pass'}
                          className="px-2 py-1 rounded border border-amber-300 dark:border-amber-800 text-amber-700 dark:text-amber-300 font-semibold disabled:opacity-50"
                          title="Sets a new password and shows it once. It cannot show the existing one."
                        >
                          {t('Reset password', 'إعادة تعيين كلمة المرور')}
                        </button>
                        <button
                          onClick={() => void loadActivity(r)}
                          className="flex items-center gap-1 px-2 py-1 rounded border border-slate-300 dark:border-slate-700 font-semibold"
                        >
                          <Activity className="w-3 h-3" /> {openUser === r.user_id ? t('Hide', 'إخفاء') : t('Activity', 'النشاط')}
                        </button>
                        <select
                          value={blockPick[r.user_id] || 'solve'}
                          onChange={(e) =>
                            setBlockPick((prev) => ({ ...prev, [r.user_id]: e.target.value as 'support' | 'solve' | 'both' }))
                          }
                          disabled={r.role === 'owner'}
                          className="px-1.5 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-semibold"
                        >
                          <option value="solve">{t('Solving', 'الحل')}</option>
                          <option value="support">{t('Tickets', 'الدعم')}</option>
                          <option value="both">{t('Both', 'الاتنين')}</option>
                        </select>
                        <button
                          onClick={() => blockForever(r)}
                          disabled={busy === r.user_id + ':block' || r.role === 'owner'}
                          title={r.role === 'owner' ? 'An owner account cannot be blocked.' : 'Blocks until you lift it. For a timed block use the control inside their ticket.'}
                          className="flex items-center gap-1 px-2 py-1 rounded border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 font-semibold disabled:opacity-40"
                        >
                          <Ban className="w-3 h-3" /> {t('Block', 'حظر')}
                        </button>
                        {(blocks[r.user_id]?.support || blocks[r.user_id]?.solve) && (
                          <button
                            onClick={() => liftBlocks(r)}
                            disabled={busy === r.user_id + ':block'}
                            className="flex items-center gap-1 px-2 py-1 rounded bg-emerald-600 text-white font-semibold disabled:opacity-40"
                          >
                            {t('Lift', 'رفع')}
                          </button>
                        )}
                        <select
                          value={r.role === 'owner' ? 'owner' : r.role === 'admin' ? 'admin' : r.role === 'professor' ? 'professor' : r.tier === 'university' ? 'university' : 'student'}
                          onChange={(e) => setTier(r, e.target.value)}
                          disabled={busy === r.user_id + ':tier' || !isOwner}
                          className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                        >
                          <option value="owner">owner</option>
                          <option value="student">student</option>
                          <option value="university">university</option>
                          <option value="professor">professor</option>
                          <option value="admin">admin</option>
                        </select>
                      </div>
                    </td>
                  </tr>
                  {openUser === r.user_id && (
                    <tr className="bg-slate-50 dark:bg-slate-900/60">
                      <td colSpan={10} className="px-3 py-3">
                        {!acts[r.user_id] ? (
                          <span className="text-slate-500">{t('Loading activity…', 'جارٍ تحميل النشاط…')}</span>
                        ) : !acts[r.user_id].length ? (
                          <span className="text-slate-500">{t('No solves recorded for this account.', 'لا توجد حلول مسجلة لهذا الحساب.')}</span>
                        ) : (
                          <div className="space-y-1.5">
                            <div className="font-semibold text-slate-700 dark:text-slate-200">
                              {ar ? `آخر ${acts[r.user_id].length} حل` : `Last ${acts[r.user_id].length} solves`}
                            </div>
                            <table className="w-full text-[11px]">
                              <thead className="text-slate-500">
                                <tr>
                                  <th className="text-left py-1 pr-3 font-semibold">{t('When', 'الوقت')}</th>
                                  <th className="text-left py-1 pr-3 font-semibold">{t('Question', 'السؤال')}</th>
                                  <th className="text-left py-1 pr-3 font-semibold">{t('Course', 'المقرر')}</th>
                                  <th className="text-left py-1 pr-3 font-semibold">{t('Lane', 'المسار')}</th>
                                  <th className="text-left py-1 pr-3 font-semibold">{t('IP', 'IP')}</th>
                                  <th className="text-left py-1 font-semibold" />
                                </tr>
                              </thead>
                              <tbody>
                                {acts[r.user_id].map((a) => (
                                  <tr key={a.id} className="border-t border-slate-200 dark:border-slate-800">
                                    <td className="py-1 pr-3 whitespace-nowrap">{new Date(a.at).toLocaleString()}</td>
                                    <td className="py-1 pr-3 max-w-[320px] truncate" title={a.question || ''}>
                                      {a.question || '—'}
                                    </td>
                                    <td className="py-1 pr-3">{a.course_id || '—'}</td>
                                    <td className="py-1 pr-3">
                                      {a.lane_provider ? `${a.lane_provider}${a.lane_model ? ' / ' + a.lane_model : ''}` : '—'}
                                    </td>
                                    <td className="py-1 pr-3 font-mono">{a.ip || '—'}</td>
                                    <td className="py-1">
                                      {a.ip && (
                                        <button
                                          onClick={() => {
                                            setIpDraft(a.ip!);
                                            setIpNote(`Banned from ${r.email}'s activity on ${new Date(a.at).toLocaleDateString()}`);
                                          }}
                                          className="px-2 py-0.5 rounded border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 font-semibold"
                                        >
                                          {t('Ban this IP', 'احظر هذا IP')}
                                        </button>
                                      )}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                  </Fragment>
                ))}
                {!shown.length && (
                  <tr>
                    <td colSpan={10} className="px-3 py-6 text-center text-slate-500">
                      {t('No users match this filter.', 'لا يوجد مستخدمون مطابقون لهذا الفلتر.')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          )}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3">
            <div className="flex items-center gap-2 text-sm font-bold">
              <Ban className="w-4 h-4 text-rose-600" /> {t('IP bans', 'حظر عناوين IP')}
            </div>
            <p className="text-[11px] text-slate-500">
              {t(
                'An IP ban refuses solves for everyone on that address, signed in or not, so it covers guests too. Lift it here when it has done its job.',
                'حظر العنوان يمنع الحل لكل من يستخدمه، مسجّل أو زائر. ارفع الحظر من هنا بعد ما ينتهي غرضه.',
              )}
            </p>
            <div className="flex flex-wrap items-end gap-2">
              <div className="flex flex-col gap-1">
                <label className="text-[11px] text-slate-500">{t('IP address', 'عنوان IP')}</label>
                <input
                  value={ipDraft}
                  onChange={(e) => setIpDraft(e.target.value)}
                  placeholder="203.0.113.7"
                  className="w-40 px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs font-mono"
                />
              </div>
              <div className="flex flex-col gap-1 flex-1 min-w-[200px]">
                <label className="text-[11px] text-slate-500">{t('Note (optional, kept in the audit log)', 'ملاحظة (اختياري، تُحفظ في سجل التدقيق)')}</label>
                <input
                  value={ipNote}
                  onChange={(e) => setIpNote(e.target.value)}
                  placeholder={t('why this IP is banned', 'سبب حظر هذا العنوان')}
                  className="w-full px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
                />
              </div>
              <button
                onClick={() => setIpBan(ipDraft, true, ipNote || null)}
                disabled={busy === 'ip:' + ipDraft.trim()}
                className="px-3 py-1.5 rounded bg-rose-600 text-white text-xs font-semibold disabled:opacity-50"
              >
                {t('Ban IP', 'احظر العنوان')}
              </button>
            </div>
            {ips.length ? (
              <table className="w-full text-[11px]">
                <thead className="text-slate-500">
                  <tr>
                    <th className="text-left py-1 pr-3 font-semibold">{t('IP', 'IP')}</th>
                    <th className="text-left py-1 pr-3 font-semibold">{t('State', 'الحالة')}</th>
                    <th className="text-left py-1 pr-3 font-semibold">{t('Note', 'ملاحظة')}</th>
                    <th className="text-left py-1 pr-3 font-semibold">{t('Banned', 'محظور')}</th>
                    <th className="text-left py-1 font-semibold">{t('Controls', 'التحكم')}</th>
                  </tr>
                </thead>
                <tbody>
                  {ips.map((b) => (
                    <tr key={b.ip} className="border-t border-slate-200 dark:border-slate-800">
                      <td className="py-1 pr-3 font-mono">{b.ip}</td>
                      <td className={`py-1 pr-3 font-semibold ${b.active ? 'text-rose-600' : 'text-slate-500'}`}>
                        {b.active ? t('Banned', 'محظور') : t('Lifted', 'مرفوع')}
                      </td>
                      <td className="py-1 pr-3">{b.note || '—'}</td>
                      <td className="py-1 pr-3 whitespace-nowrap">{new Date(b.created_at).toLocaleDateString()}</td>
                      <td className="py-1">
                        <button
                          onClick={() => setIpBan(b.ip, !b.active)}
                          disabled={busy === 'ip:' + b.ip}
                          className={`px-2 py-0.5 rounded font-semibold disabled:opacity-50 ${
                            b.active
                              ? 'bg-emerald-600 text-white'
                              : 'border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300'
                          }`}
                        >
                          {b.active ? t('Lift ban', 'ارفع الحظر') : t('Ban again', 'احظر مرة أخرى')}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="text-[11px] text-slate-500">{t('No IP bans yet.', 'لا توجد عناوين محظورة بعد.')}</p>
            )}
          </div>
          <p className="text-[11px] text-slate-500">
            {t(
              'A balance is a running total: whatever is left carries over, and each day the account tier adds its own amount on top. Adding or removing solves from a user detail page changes that balance once, and moves the account\'s own daily limit by the same amount, floored at zero. Every change is recorded in the admin audit log with who changed what and when.',
              'الرصيد تراكمي: المتبقي بيتنقل لليوم اللي بعده، وكل يوم بتضاف كمية فئة الحساب. الإضافة أو الخصم من صفحة المستخدم بتغيّر الرصيد مرة واحدة ومش المبلغ اليومي. كل تغيير يُسجل في سجل التدقيق بمن غيّر ماذا ومتى.',
            )}
          </p>
        </>
      )}

      {detailFor && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/40" onClick={() => setDetailFor(null)}>
          <div
            className="w-full max-w-md h-full bg-white dark:bg-slate-900 shadow-2xl overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sticky top-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 py-3 flex items-center justify-between">
              <div className="min-w-0">
                <div className="text-sm font-bold truncate">
                  {(detail?.profile?.full_name || detail?.user_metadata?.full_name || detail?.email || t('Loading…', 'جارٍ التحميل…'))}
                </div>
                <div className="text-[11px] text-slate-500 truncate">{detail?.email || ''}</div>
              </div>
              <button
                onClick={() => setDetailFor(null)}
                className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold"
              >
                {t('Close', 'إغلاق')}
              </button>
            </div>
            {!detail ? (
              <div className="p-4 text-xs text-slate-500">{t('Loading…', 'جارٍ التحميل…')}</div>
            ) : (
              <div className="p-4 space-y-4 text-xs">
                {([
                  [t('Account type', 'نوع الحساب'), String(detail.profile?.role || 'student')],
                  [t('Tier', 'الفئة'), String(detail.profile?.tier || 'free')],
                  [t('University', 'الجامعة'),
                    detail.university
                      ? (ar && detail.university.name_ar ? detail.university.name_ar : detail.university.name) +
                        (detail.profile?.sheets_access
                          ? ''
                          : (detail.access_requests || []).some((r: { status: string }) => r.status === 'rejected')
                            ? t(' - from the email domain, access rejected', ' - من دومين الإيميل، الطلب مرفوض')
                            : t(' - from the email domain, no access granted', ' - من دومين الإيميل، مفيش صلاحية'))
                      : '—'],
                  [t('Email', 'الإيميل'), String(detail.email || '—')],
                  [t('Phone', 'الموبايل'), String(detail.phone || '—')],
                  [t('Sign-in method', 'طريقة الدخول'), String(detail.auth_provider || 'email')],
                  [t('Email confirmed', 'الإيميل مُفعّل'), detail.email_confirmed_at ? new Date(detail.email_confirmed_at).toLocaleString() : t('not confirmed', 'غير مُفعّل')],
                  [t('Joined', 'تاريخ الانضمام'), detail.created_at ? new Date(detail.created_at).toLocaleString() : '—'],
                  [t('Last sign-in', 'آخر دخول'), detail.last_sign_in_at ? new Date(detail.last_sign_in_at).toLocaleString() : '—'],
                  [t('Solves today', 'حلول اليوم'), String(detail.solves_today ?? 0)],
                  [t('Solves total', 'إجمالي الحلول'), String(detail.solves_total ?? 0)],
                  [t('Last solve', 'آخر حل'), detail.last_solve_at ? new Date(detail.last_solve_at).toLocaleString() : '—'],
                  [t('Last IP', 'آخر IP'), String(detail.last_ip || '—')],
                  [t('Leftover one-time override', 'استثناء قديم'), detail.profile?.daily_limit_override == null ? t('none', 'لا يوجد') : String(detail.profile.daily_limit_override)],
                  [t('Bonus solves', 'حلول إضافية'), String(detail.profile?.bonus_solves ?? 0)],
                  [t('Solve balance', 'رصيد الحلول'), detail.profile?.solve_balance == null ? '—' : String(detail.profile.solve_balance)],
                  [t('Referral code', 'كود الإحالة'), String(detail.profile?.referral_code || '—')],
                  [t('Sheets access', 'صلاحية الشيتات'), detail.profile?.sheets_access ? t('yes', 'نعم') : t('no', 'لا')],
                  [t('Banned', 'محظور'), detail.profile?.banned ? `${t('yes', 'نعم')}${detail.profile?.banned_reason ? ' - ' + detail.profile.banned_reason : ''}` : t('no', 'لا')],
                  [t('Message threads', 'المحادثات'), String(detail.threads ?? 0)],
                  [t('User ID', 'معرّف المستخدم'), String(detail.user_id)],
                ] as [string, string][]).map(([k, v]) => (
                  <div key={k} className="flex items-start justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-1.5">
                    <span className="text-slate-500 shrink-0">{k}</span>
                    <span className="font-semibold text-end break-all">{v}</span>
                  </div>
                ))}
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3">
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <div className="font-bold text-slate-700 dark:text-slate-200">{t('Balance breakdown', 'تفصيل الرصيد')}</div>
                    <div className="text-[11px] text-slate-500">{t('every line is a recorded change', 'كل سطر تغيير مسجّل')}</div>
                  </div>
                  {!breakdown ? (
                    <div className="text-slate-500">{t('Loading…', 'جارٍ التحميل…')}</div>
                  ) : (
                    <div className="space-y-1">
                      {breakdown.map((b) => {
                        const isTotal = b.label === 'Total';
                        const words = BALANCE_LABELS[b.label];
                        return (
                          <div
                            key={b.label}
                            className={`flex items-center justify-between gap-3 ${isTotal ? 'border-t border-slate-200 dark:border-slate-800 pt-1.5 font-bold' : ''}`}
                          >
                            <span className={isTotal ? '' : 'text-slate-500'}>{words ? t(words[0], words[1]) : b.label}</span>
                            <span className={`tabular-nums ${b.amount < 0 ? 'text-rose-600' : ''}`}>
                              {!isTotal && b.amount > 0 ? '+' : ''}
                              {b.amount}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <div className="mt-3 flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                      {t('Amount', 'المقدار')}
                    </span>
                    <input
                      value={balDraft}
                      onChange={(e) => setBalDraft(e.target.value)}
                      placeholder={t('e.g. 50', 'مثال 50')}
                      inputMode="numeric"
                      aria-label={t('Amount of solves to add or remove', 'مقدار الحلول اللي هتتضاف أو تتخصم')}
                      className="w-20 px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                    <button
                      onClick={() => adjustDetail(1)}
                      disabled={busy === 'detail:limit'}
                      className="px-2.5 py-1 rounded bg-emerald-600 text-white font-semibold disabled:opacity-50"
                    >
                      {t('Add this amount', 'زوّد بالمقدار')}
                    </button>
                    <button
                      onClick={() => adjustDetail(-1)}
                      disabled={busy === 'detail:limit'}
                      className="px-2.5 py-1 rounded bg-rose-600 text-white font-semibold disabled:opacity-50"
                    >
                      {t('Remove this amount', 'اخصم المقدار')}
                    </button>
                  </div>
                  <p className="mt-1 text-[11px] text-slate-500">
                    {t(
                      'The number is an amount, not a new total. Remove takes that many off the daily limit and the balance, never below zero; an empty field changes nothing.',
                      'الرقم مقدار، مش إجمالي جديد. الخصم بيشيل المقدار ده من الحد اليومي ومن الرصيد، ومش بينزل تحت الصفر؛ خانة فاضية مش بتغيّر حاجة.',
                    )}
                  </p>
                </div>
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3">
                  <div className="font-bold text-slate-700 dark:text-slate-200 mb-2">{t('Practice exams', 'الامتحانات التدريبية')}</div>
                  {!exams ? (
                    <div className="text-slate-500">{t('Loading…', 'جارٍ التحميل…')}</div>
                  ) : exams.length === 0 ? (
                    <div className="text-slate-500">{t('No exam attempts yet.', 'مفيش محاولات امتحان بعد.')}</div>
                  ) : (
                    <div className="space-y-1.5">
                      {exams.map((x) => (
                        <div
                          key={x.id}
                          className="flex items-start justify-between gap-2 border-b border-slate-100 dark:border-slate-800 pb-1.5 last:border-0 last:pb-0"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold">{x.course_code || '—'}</div>
                            <div className="text-[11px] text-slate-500">
                              {new Date(x.started_at).toLocaleString()} · {x.status}
                              {x.void_reason
                                ? ' · ' +
                                  (VOID_LABELS[x.void_reason]
                                    ? t(VOID_LABELS[x.void_reason][0], VOID_LABELS[x.void_reason][1])
                                    : x.void_reason)
                                : ''}
                              {x.void_at ? ' · ' + new Date(x.void_at).toLocaleTimeString() : ''}
                            </div>
                          </div>
                          <div
                            className={`shrink-0 font-bold ${x.status === 'voided' ? 'text-rose-600' : ''}`}
                            dir="ltr"
                          >
                            {x.score ?? 0} / {x.total ?? 0}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div>
                  <div className="text-slate-500 mb-1">{t('Course access', 'صلاحية الكورسات')}</div>
                  {!detail.course_access ? (
                    <p className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 px-2 py-2 text-slate-500">
                      {t(
                        'No course access. This account cannot open any course files or lecture sheets.',
                        'لا توجد صلاحية كورسات. الحساب ده مش قادر يفتح أي ملفات كورسات أو شيتات.',
                      )}
                    </p>
                  ) : (detail.courses && detail.courses.length) ? (
                    <ul className="space-y-1">
                      {detail.courses.map((c: { course_id: string; code: string | null; name: string | null; university: string }) => (
                        <li
                          key={c.course_id}
                          className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 px-2 py-1.5"
                        >
                          <span className="font-semibold truncate">
                            {c.name || c.course_id}
                            {c.code ? <span className="font-normal text-slate-500"> ({c.code})</span> : null}
                          </span>
                          <span className="shrink-0 text-slate-500">{c.university}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 px-2 py-2 text-slate-500">
                      {t(
                        'Sheets access is on, but no course is attached to this account yet.',
                        'الصلاحية مفتوحة، بس مفيش كورس مربوط بالحساب ده لحد الآن.',
                      )}
                    </p>
                  )}
                  {detail.access_requests && detail.access_requests.length > 0 && (
                    <div className="mt-2 space-y-1">
                      <div className="text-slate-500">{t('University access requests', 'طلبات فتح المحتوى')}</div>
                      {detail.access_requests.map((r: { status: string; university: string; created_at: string }, i: number) => (
                        <div key={i} className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="truncate">{r.university}</span>
                          <span className={r.status === 'approved' ? 'text-emerald-600 font-semibold' : r.status === 'rejected' ? 'text-rose-600 font-semibold' : 'text-amber-600 font-semibold'}>
                            {r.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div>
                  <div className="text-slate-500 mb-1">{t('Give access', 'إعطاء صلاحية')}</div>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={grantUni}
                      onChange={(e) => setGrantUni(e.target.value)}
                      className="flex-1 min-w-[160px] px-2 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
                    >
                      <option value="">{t('Pick a university', 'اختر جامعة')}</option>
                      {unis.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name}
                          {u.courses ? ` (${u.courses})` : ''}
                        </option>
                      ))}
                    </select>
                    <button
                      onClick={() => void grantAccess()}
                      disabled={!grantUni || busy === 'grant'}
                      className="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold disabled:opacity-50"
                    >
                      {t('Give access', 'إعطاء')}
                    </button>
                    <button
                      onClick={() => void revokeAccess()}
                      disabled={busy === 'revoke' || !detail.course_access}
                      className="px-2.5 py-1.5 rounded-lg border border-rose-300 dark:border-rose-800 text-rose-600 dark:text-rose-400 text-xs font-bold disabled:opacity-40"
                    >
                      {t('Remove access', 'سحب')}
                    </button>
                  </div>
                  <p className="mt-1 text-[11px] text-slate-500">
                    {t(
                      'Giving access sets this account to that university and opens its course files straight away. Removing it takes both back.',
                      'إعطاء الصلاحية بيربط الحساب بالجامعة دي ويفتح ملفات كورساتها على طول. السحب بيرجع الاتنين.',
                    )}
                  </p>
                  {grantNote && <p className="mt-1 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">{grantNote}</p>}
                </div>
                <div>
                  <div className="text-slate-500 mb-1">{t('Stored signup data', 'بيانات التسجيل المحفوظة')}</div>
                  <pre className="rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-2 overflow-x-auto text-[10px] leading-4">
                    {JSON.stringify(detail.user_metadata || {}, null, 1)}
                  </pre>
                </div>
                <div>
                  <div className="text-slate-500 mb-1">{t('Stored profile record', 'سجل الملف الشخصي')}</div>
                  <pre className="rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-2 overflow-x-auto text-[10px] leading-4">
                    {JSON.stringify(detail.profile || {}, null, 1)}
                  </pre>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
