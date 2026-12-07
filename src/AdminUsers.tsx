import { useEffect, useState, useCallback } from 'react';
import { RefreshCw, ShieldCheck, Users } from 'lucide-react';
import { supabase } from './lib/supabase';

type Row = {
  user_id: string;
  email: string;
  role: string;
  tier: string;
  solves_today: number;
  tier_limit: number;
  override_limit: number | null;
  effective_limit: number;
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

export default function AdminUsers({ role }: { role: string }) {
  const isAdmin = role === 'admin';
  const [rows, setRows] = useState<Row[]>([]);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});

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
    const raw = (draft[r.user_id] ?? '').trim();
    const n = Number(raw);
    if (!raw || !Number.isFinite(n)) {
      setErr('Enter a whole number for the daily limit.');
      return;
    }
    void run(
      r.user_id + ':limit',
      () => supabase!.rpc('admin_set_limit', { target_user: r.user_id, new_limit: Math.trunc(n) }),
      `Daily limit for ${r.email} set to ${Math.trunc(n)}. It applies to their next question.`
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
                  <th className="text-left px-3 py-2 font-semibold">Joined</th>
                  <th className="text-left px-3 py-2 font-semibold">Last active</th>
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
                    <td className="px-3 py-2">{fmtDate(r.joined)}</td>
                    <td className="px-3 py-2">{fmtDate(r.last_active)}</td>
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <input
                          value={draft[r.user_id] ?? ''}
                          onChange={(e) => setDraft((d) => ({ ...d, [r.user_id]: e.target.value }))}
                          placeholder="limit"
                          inputMode="numeric"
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
                        <select
                          value={r.role === 'admin' ? 'admin' : r.role === 'professor' ? 'professor' : r.tier === 'university' ? 'university' : 'student'}
                          onChange={(e) => setTier(r, e.target.value)}
                          disabled={busy === r.user_id + ':tier'}
                          className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                        >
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
                    <td colSpan={8} className="px-3 py-6 text-center text-slate-500">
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
          </p>
        </>
      )}
    </div>
  );
}
