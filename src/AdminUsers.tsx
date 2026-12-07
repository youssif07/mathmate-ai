import { useEffect, useState, useCallback } from 'react';
import { RefreshCw, ShieldCheck, Users, KeyRound, Copy, Check } from 'lucide-react';
import { invokeSolve, supabase } from './lib/supabase';

type Row = {
  user_id: string;
  email: string;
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

type Filter = 'all' | 'student' | 'university' | 'professor' | 'admin';

const fmtDate = (iso: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
};

const limitLabel = (r: Row) => (r.effective_limit < 0 ? 'Unlimited' : String(r.effective_limit));

const UI_RANK: Record<string, number> = { owner: 4, admin: 3, professor: 2, student: 1 };

export default function AdminUsers({ role }: { role: string }) {
  // Same order as the server: an owner keeps every control, an admin gets the two actions only.
  const rank = UI_RANK[String(role || '').toLowerCase()] ?? 1;
  const isAdmin = rank >= 3;
  const isOwner = rank >= 4;
  const [rows, setRows] = useState<Row[]>([]);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [fresh, setFresh] = useState<{ email: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);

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
  }, [isAdmin]);

  useEffect(() => {
    void load();
  }, [load]);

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

  const setLimit = (r: Row) => {
    const raw = (draft[r.user_id] ?? '').trim().toLowerCase();
    if (!raw) {
      setErr('Enter a daily limit, or the word "unlimited".');
      return;
    }
    const unlimited = raw === 'unlimited' || raw === 'none' || raw === 'no limit' || raw === '∞';
    const n = Number(raw);
    if (!unlimited && !Number.isFinite(n)) {
      setErr('Enter a whole number for the daily limit, or the word "unlimited".');
      return;
    }
    const requested = unlimited ? -1 : Math.trunc(n);
    // Zero is a real setting (it pauses someone), but it is never what an admin means to do quietly.
    if (requested === 0) {
      if (!window.confirm(`Set ${r.email}'s daily limit to 0? They cannot solve anything at all until you raise it again.`)) return;
    }
    // The database caps this at 1,000 as well; saying so here means nobody is surprised by what lands.
    const value = requested > 1000 ? 1000 : requested;
    if (requested > 1000) {
      if (!window.confirm(`${requested} is above the 1,000-a-day ceiling, so it will be saved as 1,000. Continue?`)) return;
    }
    void run(
      r.user_id + ':limit',
      () => supabase!.rpc('admin_set_limit', { target_user: r.user_id, new_limit: value }),
      value < 0
        ? `Daily limit for ${r.email} removed: unlimited solves.`
        : `Daily limit for ${r.email} set to ${value}. It applies to their next question.`
    );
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

  const activeLabel = (iso: string | null): { text: string; tone: 'good' | 'warn' | 'bad' } => {
    if (!iso) return { text: 'Never signed in', tone: 'bad' };
    const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
    if (days <= 0) return { text: 'Active today', tone: 'good' };
    if (days === 1) return { text: 'Active yesterday', tone: 'good' };
    if (days <= 7) return { text: `Active ${days} days ago`, tone: 'warn' };
    return { text: `Inactive ${days} days`, tone: 'bad' };
  };

  const shown = rows.filter((r) => {
    if (filter === 'all') return true;
    if (filter === 'student') return r.role === 'student';
    if (filter === 'professor') return r.role === 'professor';
    if (filter === 'admin') return r.role === 'admin';
    return r.tier === 'university';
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
          <h2 className="text-lg font-bold">Users</h2>
        </div>
        <button
          onClick={() => void load()}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium"
        >
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </button>
      </div>

      <p className="text-[11px] text-slate-500">
        Supabase stores passwords as hashes, so no one, admin included, can read an existing one. The per-user action
        below sets a brand new password and shows it to you once to pass on. It is a reset, not a reveal.
      </p>

      {fresh && (
        <div className="p-4 rounded-xl bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-900 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-indigo-800 dark:text-indigo-200">
              <KeyRound className="w-4 h-4" /> New password for {fresh.email}
            </div>
            <button
              onClick={() => setFresh(null)}
              className="text-[11px] text-indigo-700 dark:text-indigo-300 underline"
            >
              Done
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <code className="px-3 py-2 rounded-lg bg-white dark:bg-slate-950 border border-indigo-200 dark:border-indigo-900 font-mono text-sm select-all">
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
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <p className="text-[11px] text-indigo-800 dark:text-indigo-200">
            This replaced the old password and will not be shown again after you close it. Send it to the student
            yourself; nothing here stores it.
          </p>
        </div>
      )}

      {counts && (
        <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
          {card('Total users', counts.total)}
          {card('Students', counts.students)}
          {card('University', counts.university)}
          {card('Professors', counts.professors)}
          {card('Admins', counts.admins)}
          {card('Solves today', counts.solves_today)}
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
            <ShieldCheck className="w-4 h-4 text-indigo-600" /> Professor view
          </div>
          These are the site-wide counts. The per-user list, emails and limits are admin-only; the knowledge base is
          on the Professor Admin KB page.
        </div>
      )}

      {isAdmin && (
        <>
          <div className="flex flex-wrap gap-2">
            {(['all', 'student', 'university', 'professor', 'admin'] as Filter[]).map((f) => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold capitalize border ${
                  filter === f
                    ? 'bg-indigo-600 text-white border-indigo-600'
                    : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                }`}
              >
                {f}
              </button>
            ))}
          </div>

          <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 dark:bg-slate-900 text-slate-500">
                <tr>
                  <th className="text-left px-3 py-2 font-semibold">Email</th>
                  <th className="text-left px-3 py-2 font-semibold">Role</th>
                  <th className="text-left px-3 py-2 font-semibold">Tier</th>
                  <th className="text-left px-3 py-2 font-semibold">Used today</th>
                  <th className="text-left px-3 py-2 font-semibold">Daily limit</th>
                  <th className="text-left px-3 py-2 font-semibold">Remaining</th>
                  <th className="text-left px-3 py-2 font-semibold">Joined</th>
                  <th className="text-left px-3 py-2 font-semibold">Last active</th>
                  <th className="text-left px-3 py-2 font-semibold">Status</th>
                  <th className="text-left px-3 py-2 font-semibold">Controls</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.user_id} className="border-t border-slate-100 dark:border-slate-800">
                    <td className="px-3 py-2 font-medium text-slate-800 dark:text-slate-200">{r.email}</td>
                    <td className="px-3 py-2 capitalize">{r.role}</td>
                    <td className="px-3 py-2 capitalize">{r.tier}</td>
                    <td className="px-3 py-2">{r.solves_today}</td>
                    <td className="px-3 py-2">
                      {limitLabel(r)}
                      {r.override_limit !== null && (
                        <span className="ml-1 text-[10px] text-indigo-600 font-semibold">override</span>
                      )}
                    </td>
                    <td className="px-3 py-2 font-semibold text-slate-800 dark:text-slate-200">
                      {r.effective_limit < 0 ? 'Unlimited' : `${Math.max(0, r.remaining)} left`}
                      {r.bonus > 0 && (
                        <span className="ml-1 text-[10px] text-emerald-600 font-semibold">+{r.bonus} promo</span>
                      )}
                    </td>
                    <td className="px-3 py-2">{fmtDate(r.joined)}</td>
                    <td className="px-3 py-2">{fmtDate(r.last_active)}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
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
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <input
                          value={draft[r.user_id] ?? ''}
                          onChange={(e) => setDraft((d) => ({ ...d, [r.user_id]: e.target.value }))}
                          placeholder="limit / unlimited"
                          inputMode="text"
                          className="w-16 px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                        />
                        <button
                          onClick={() => setLimit(r)}
                          disabled={busy === r.user_id + ':limit'}
                          className="px-2 py-1 rounded bg-indigo-600 text-white font-semibold disabled:opacity-50"
                        >
                          Set limit
                        </button>
                        <button
                          onClick={() => resetUsage(r)}
                          disabled={busy === r.user_id + ':reset'}
                          className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 font-semibold disabled:opacity-50"
                        >
                          Reset today
                        </button>
                        <button
                          onClick={() => void resetPassword(r)}
                          disabled={busy === r.user_id + ':reset-pass'}
                          className="px-2 py-1 rounded border border-amber-300 dark:border-amber-800 text-amber-700 dark:text-amber-300 font-semibold disabled:opacity-50"
                          title="Sets a new password and shows it once. It cannot show the existing one."
                        >
                          Reset password
                        </button>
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
                ))}
                {!shown.length && (
                  <tr>
                    <td colSpan={9} className="px-3 py-6 text-center text-slate-500">
                      No users match this filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="text-[11px] text-slate-500">
            A per-user limit overrides the tier default and survives the daily reset; the usage counter still resets
            every 24 hours. Every change is recorded in the admin audit log with who changed what and when.
. The ceiling is 1,000 a day; type "unlimited" to remove a limit.</p>
        </>
      )}
    </div>
  );
}
