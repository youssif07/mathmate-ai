import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, ShieldCheck, UserPlus, Trash2, History, Ticket } from 'lucide-react';
import { supabase } from './lib/supabase';

type AdminRow = {
  user_id: string;
  email: string;
  role: string;
  own_override: number | null;
  own_effective: number;
  solves_today: number;
  can_set_limit: boolean;
  can_reset_password: boolean;
  can_appoint_admin: boolean;
  last_active: string | null;
  perms_updated: string | null;
};

type PromoRow = {
  code: string;
  problems: number;
  hours: number;
  max_accounts: number;
  used_count: number;
  expires_at: string;
  created_at: string;
  live: boolean;
};

type Candidate = { user_id: string; email: string; role: string };

type AuditRow = {
  id: number;
  at: string;
  admin_email: string | null;
  target_email: string | null;
  action: string;
  old_value: string | null;
  new_value: string | null;
};

type Perm = 'set_limit' | 'reset_password' | 'appoint_admin';

const PERM_LABEL: Record<Perm, string> = {
  set_limit: 'set limits',
  reset_password: 'reset passwords',
  appoint_admin: 'appoint admins',
};

const fmtWhen = (iso: string | null) => {
  if (!iso) return 'never';
  const d = new Date(iso);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

const limitText = (n: number) => (n < 0 ? 'unlimited' : String(n));

// One sentence per audit entry, written the way the owner described it: who did what, to whom.
const sentence = (a: AuditRow) => {
  const who = a.admin_email || 'someone';
  const whom = a.target_email || 'an account';
  const from = a.old_value ?? '';
  const to = a.new_value ?? '';
  if (a.action === 'set_daily_limit') return `${who} changed the daily limit of ${whom} from ${from} to ${to}`;
  if (a.action === 'reset_password') return `${who} reset the password of ${whom}`;
  if (a.action.startsWith('set_admin_permission:')) {
    const perm = a.action.split(':')[1] as Perm;
    const label = PERM_LABEL[perm] || perm;
    return `${who} ${to === 'true' ? 'gave' : 'removed'} the "${label}" permission ${to === 'true' ? 'to' : 'from'} ${whom}`;
  }
  if (a.action === 'create_promo') return `${who} made the code ${whom} (${to})`;
  if (a.action === 'appoint_admin') return `${who} made ${whom} an admin (was ${from})`;
  if (a.action === 'remove_admin') return `${who} removed admin from ${whom} (now ${to})`;
  if (a.action === 'reset_usage') return `${who} reset the daily usage counter of ${whom} (was ${from})`;
  if (a.action === 'set_tier') return `${who} changed the tier of ${whom} from ${from} to ${to}`;
  if (a.action === 'delete_document') return `${who} deleted the course document ${whom}`;
  return `${who} did ${a.action} to ${whom} (${from} -> ${to})`;
};

export default function AdminAdmins() {
  const [admins, setAdmins] = useState<AdminRow[]>([]);
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [pick, setPick] = useState('');
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [promos, setPromos] = useState<PromoRow[]>([]);
  const [promoForm, setPromoForm] = useState({ code: '', problems: '10', hours: '24', accounts: '1' });
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!supabase) {
      setErr('Supabase is not configured.');
      return;
    }
    const a = await supabase.rpc('owner_admins');
    if (a.error) setErr(a.error.message);
    else setAdmins((a.data || []) as AdminRow[]);
    const h = await supabase.rpc('owner_admin_audit', { max_rows: 100 });
    if (h.error) setErr(h.error.message);
    else setAudit((h.data || []) as AuditRow[]);
    const pr = await supabase.rpc('owner_promos');
    if (pr.error) setErr(pr.error.message);
    else setPromos((pr.data || []) as PromoRow[]);
    const u = await supabase.rpc('admin_user_overview');
    if (!u.error) {
      const rows = (u.data || []) as { user_id: string; email: string; role: string }[];
      setCandidates(rows.filter((r) => r.role !== 'admin' && r.role !== 'owner'));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (id: string, fn: () => PromiseLike<{ error: { message: string } | null }>, ok: string) => {
    setBusy(id);
    setErr(null);
    setNote(null);
    const { error } = await fn();
    if (error) setErr(error.message);
    else {
      setNote(ok);
      await load();
    }
    setBusy(null);
  };

  const toggle = (r: AdminRow, perm: Perm) => {
    const current = perm === 'set_limit' ? r.can_set_limit : perm === 'reset_password' ? r.can_reset_password : r.can_appoint_admin;
    const next = !current;
    if (perm === 'appoint_admin' && next) {
      if (!window.confirm(`Let ${r.email} appoint other admins? They will be able to promote any student or professor to admin. Only you can remove an admin.`)) return;
    }
    void run(
      `${r.user_id}:${perm}`,
      () => supabase!.rpc('owner_set_admin_permission', { target_user: r.user_id, perm, allowed: next }),
      next ? `${r.email} can now ${PERM_LABEL[perm]}.` : `${r.email} can no longer ${PERM_LABEL[perm]}.`
    );
  };

  const saveLimit = (r: AdminRow) => {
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
    const value = requested > 1000 ? 1000 : requested;
    if (requested > 1000 && !window.confirm(`${requested} is above the 1,000-a-day ceiling, so it will be saved as 1,000. Continue?`)) return;
    void run(
      `${r.user_id}:limit`,
      () => supabase!.rpc('admin_set_limit', { target_user: r.user_id, new_limit: value }),
      value < 0 ? `${r.email} now has unlimited solves a day.` : `${r.email} is limited to ${value} solves a day.`
    );
  };

  const createPromo = () => {
    const code = promoForm.code.trim().toUpperCase();
    const problems = Number(promoForm.problems);
    const hours = Number(promoForm.hours);
    const accounts = Number(promoForm.accounts);
    if (!code) {
      setErr('Give the code a name.');
      return;
    }
    if (!Number.isFinite(problems) || problems <= 0 || !Number.isFinite(hours) || hours <= 0 || !Number.isFinite(accounts) || accounts <= 0) {
      setErr('Problems, hours and accounts all need to be numbers above zero.');
      return;
    }
    void run(
      'promo:create',
      () => supabase!.rpc('owner_create_promo', { p_code: code, p_problems: problems, p_hours: hours, p_max_accounts: accounts }),
      `Code ${code} is live: ${problems} problems, valid for ${hours} hours, for ${accounts} account(s).`
    );
    setPromoForm({ code: '', problems: '10', hours: '24', accounts: '1' });
  };

  const appoint = () => {
    if (!pick) {
      setErr('Pick an account to make an admin.');
      return;
    }
    const email = candidates.find((c) => c.user_id === pick)?.email || 'this account';
    if (!window.confirm(`Make ${email} an admin? They will start with set limits and reset passwords, and nothing else.`)) return;
    void run('appoint', () => supabase!.rpc('owner_appoint_admin', { target_user: pick }), `${email} is now an admin.`);
    setPick('');
  };

  const remove = (r: AdminRow) => {
    if (!window.confirm(`Remove admin from ${r.email}? They lose the Users page immediately and go back to their previous role.`)) return;
    void run(r.user_id + ':remove', () => supabase!.rpc('owner_remove_admin', { target_user: r.user_id }), `${r.email} is no longer an admin.`);
  };

  const pill = (on: boolean, onClick: () => void, id: string, label: string) => (
    <button
      key={id}
      onClick={onClick}
      disabled={busy === id}
      className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition ${
        on
          ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
          : 'bg-slate-50 dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-500 dark:text-slate-400'
      }`}
      aria-pressed={on}
      title={`${label}: ${on ? 'allowed' : 'blocked'}`}
    >
      {label} {on ? 'on' : 'off'}
    </button>
  );

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-indigo-600" /> Admins
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            Only you see this page. Each admin starts with set limits and reset passwords; appointing admins is
            something you hand out deliberately. Changes apply on their next action, not their next page load.
          </p>
        </div>
        <button
          onClick={() => void load()}
          className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold"
        >
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </button>
      </div>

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

      <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 dark:bg-slate-900 text-slate-500">
            <tr>
              <th className="text-left px-3 py-2 font-semibold">Admin</th>
              <th className="text-left px-3 py-2 font-semibold">Permissions</th>
              <th className="text-left px-3 py-2 font-semibold">Own daily limit</th>
              <th className="text-left px-3 py-2 font-semibold">Last active</th>
              <th className="text-left px-3 py-2 font-semibold"></th>
            </tr>
          </thead>
          <tbody>
            {admins.map((r) => (
              <tr key={r.user_id} className="border-t border-slate-100 dark:border-slate-800 align-top">
                <td className="px-3 py-2 font-medium text-slate-800 dark:text-slate-200">{r.email}</td>
                <td className="px-3 py-2">
                  <div className="flex flex-wrap gap-1.5">
                    {pill(r.can_set_limit, () => toggle(r, 'set_limit'), `${r.user_id}:set_limit`, 'set limits')}
                    {pill(r.can_reset_password, () => toggle(r, 'reset_password'), `${r.user_id}:reset_password`, 'reset passwords')}
                    {pill(r.can_appoint_admin, () => toggle(r, 'appoint_admin'), `${r.user_id}:appoint_admin`, 'appoint admins')}
                  </div>
                </td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-1.5">
                    <input
                      value={draft[r.user_id] ?? (r.own_override === null ? '' : String(r.own_override))}
                      onChange={(e) => setDraft((d) => ({ ...d, [r.user_id]: e.target.value }))}
                      placeholder={limitText(r.own_effective)}
                      className="w-20 px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                    />
                    <button
                      onClick={() => saveLimit(r)}
                      disabled={busy === `${r.user_id}:limit`}
                      className="px-2 py-1 rounded-lg bg-indigo-600 text-white text-[11px] font-semibold"
                    >
                      Save
                    </button>
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                    {r.solves_today} used today, {limitText(r.own_effective)} a day
                  </div>
                </td>
                <td className="px-3 py-2 text-slate-500 dark:text-slate-400">{fmtWhen(r.last_active)}</td>
                <td className="px-3 py-2">
                  <button
                    onClick={() => remove(r)}
                    disabled={busy === `${r.user_id}:remove`}
                    className="flex items-center gap-1 px-2 py-1 rounded-lg border border-rose-300 dark:border-rose-900 text-[11px] font-semibold text-rose-600 dark:text-rose-300"
                  >
                    <Trash2 className="w-3 h-3" /> Remove admin
                  </button>
                </td>
              </tr>
            ))}
            {admins.length === 0 && (
              <tr>
                <td colSpan={5} className="px-3 py-6 text-center text-slate-500 dark:text-slate-400">
                  No admin accounts yet. Promote someone below and they will appear here.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="flex items-center gap-2 font-semibold text-sm mb-2">
          <UserPlus className="w-4 h-4 text-indigo-600" /> Make someone an admin
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={pick}
            onChange={(e) => setPick(e.target.value)}
            className="px-2 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs min-w-[240px]"
          >
            <option value="">Choose an account</option>
            {candidates.map((c) => (
              <option key={c.user_id} value={c.user_id}>
                {c.email} ({c.role})
              </option>
            ))}
          </select>
          <button
            onClick={appoint}
            disabled={busy === 'appoint' || !pick}
            className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold disabled:opacity-50"
          >
            Make admin
          </button>
        </div>
      </div>

      <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3">
        <div className="flex items-center gap-2 font-semibold text-sm">
          <Ticket className="w-4 h-4 text-indigo-600" /> Promo codes
        </div>
        <p className="text-[11px] text-slate-500 dark:text-slate-400">
          A code adds its problems on top of the normal allowance, with no ceiling, and only that account can use it
          once. It stops working when its hours run out or when the account limit is reached.
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-[11px] text-slate-500 dark:text-slate-400">
            Code
            <input
              value={promoForm.code}
              onChange={(e) => setPromoForm({ ...promoForm, code: e.target.value.toUpperCase() })}
              placeholder="MATH2026"
              className="block mt-0.5 px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs w-36 uppercase"
            />
          </label>
          <label className="text-[11px] text-slate-500 dark:text-slate-400">
            Problems
            <input
              value={promoForm.problems}
              onChange={(e) => setPromoForm({ ...promoForm, problems: e.target.value })}
              className="block mt-0.5 px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs w-20"
            />
          </label>
          <label className="text-[11px] text-slate-500 dark:text-slate-400">
            Hours
            <input
              value={promoForm.hours}
              onChange={(e) => setPromoForm({ ...promoForm, hours: e.target.value })}
              className="block mt-0.5 px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs w-20"
            />
          </label>
          <label className="text-[11px] text-slate-500 dark:text-slate-400">
            Accounts
            <input
              value={promoForm.accounts}
              onChange={(e) => setPromoForm({ ...promoForm, accounts: e.target.value })}
              className="block mt-0.5 px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs w-20"
            />
          </label>
          <button
            onClick={createPromo}
            disabled={busy === 'promo:create'}
            className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold disabled:opacity-50"
          >
            Create code
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-slate-500">
              <tr>
                <th className="text-left py-1.5 font-semibold">Code</th>
                <th className="text-right py-1.5 font-semibold">Problems</th>
                <th className="text-right py-1.5 font-semibold">Hours</th>
                <th className="text-right py-1.5 font-semibold">Used</th>
                <th className="text-left py-1.5 font-semibold pl-4">Expires</th>
                <th className="text-left py-1.5 font-semibold pl-4">State</th>
              </tr>
            </thead>
            <tbody>
              {promos.map((c) => (
                <tr key={c.code} className="border-t border-slate-100 dark:border-slate-800">
                  <td className="py-1.5 font-semibold text-slate-800 dark:text-slate-200">{c.code}</td>
                  <td className="py-1.5 text-right">{c.problems}</td>
                  <td className="py-1.5 text-right">{c.hours}</td>
                  <td className="py-1.5 text-right">
                    {c.used_count} of {c.max_accounts}
                  </td>
                  <td className="py-1.5 pl-4 text-slate-500 dark:text-slate-400">{fmtWhen(c.expires_at)}</td>
                  <td className="py-1.5 pl-4">
                    <span className={c.live ? 'text-emerald-600 font-semibold' : 'text-slate-400'}>
                      {c.live ? 'live' : 'spent or expired'}
                    </span>
                  </td>
                </tr>
              ))}
              {promos.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-4 text-center text-slate-500 dark:text-slate-400">
                    No codes yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="flex items-center gap-2 font-semibold text-sm mb-2">
          <History className="w-4 h-4 text-indigo-600" /> What admins did
        </div>
        <ul className="space-y-1.5">
          {audit.map((a) => (
            <li key={a.id} className="text-xs text-slate-700 dark:text-slate-300 flex flex-wrap gap-x-2">
              <span>{sentence(a)}</span>
              <span className="text-slate-400">{fmtWhen(a.at)}</span>
            </li>
          ))}
          {audit.length === 0 && <li className="text-xs text-slate-500 dark:text-slate-400">Nothing yet.</li>}
        </ul>
      </div>
    </div>
  );
}
