import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Ticket } from 'lucide-react';
import { supabase } from './lib/supabase';

type PromoRow = {
  code: string;
  problems: number;
  hours: number;
  duration_seconds: number | null;
  max_accounts: number;
  used_count: number;
  expires_at: string;
  created_at: string;
  live: boolean;
  revoked: boolean;
};

const fmtWhen = (iso: string) => {
  if (!iso) return 'never';
  const d = new Date(iso);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
};

export default function PromoCodes() {
  const [promos, setPromos] = useState<PromoRow[]>([]);
  const [q, setQ] = useState('');
  const [form, setForm] = useState({ code: '', problems: '10', duration: '24', unit: 'hours', accounts: '1' });
  const [busy, setBusy] = useState(false);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!supabase) {
      setErr('Supabase is not configured.');
      return;
    }
    const pr = await supabase.rpc('owner_promos');
    if (pr.error) setErr(pr.error.message);
    else setPromos((pr.data || []) as PromoRow[]);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (code: string, revoke: boolean) => {
    setErr(null);
    setNote(null);
    const { error } = await supabase!.rpc('owner_set_promo', { p_code: code, p_revoked: revoke });
    if (error) setErr(error.message);
    else {
      setNote(revoke ? `${code} is off. Nobody can redeem it now; its history stays.` : `${code} is back on.`);
      await load();
    }
  };

  const remove = async (code: string) => {
    setConfirmDel(null);
    setErr(null);
    setNote(null);
    const { data, error } = await supabase!.rpc('owner_delete_promo', { p_code: code });
    if (error) setErr(error.message);
    else {
      setNote(
        Number(data) > 0
          ? `${code} is deleted. ${data} redemption${Number(data) === 1 ? '' : 's'} kept in the record.`
          : `${code} is deleted.`
      );
      await load();
    }
  };

  const create = async () => {
    const code = form.code.trim().toUpperCase();
    const problems = Number(form.problems);
    const duration = Number(form.duration);
    const accounts = Number(form.accounts);
    setErr(null);
    setNote(null);
    if (!code) {
      setErr('Give the code a name.');
      return;
    }
    if (!Number.isFinite(problems) || problems <= 0 || !Number.isFinite(duration) || duration <= 0 || !Number.isFinite(accounts) || accounts <= 0) {
      setErr('Problems, duration and accounts all need to be numbers above zero.');
      return;
    }
    setBusy(true);
    const { error } = await supabase!.rpc('owner_create_promo', {
      p_code: code,
      p_problems: problems,
      p_duration: duration,
      p_unit: form.unit,
      p_max_accounts: accounts,
    });
    if (error) setErr(error.message);
    else {
      setNote(`Code ${code} is live: ${problems} problems, valid for ${duration} ${form.unit}, for ${accounts} account(s).`);
      setForm({ code: '', problems: '10', duration: '24', unit: 'hours', accounts: '1' });
      await load();
    }
    setBusy(false);
  };

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold flex items-center gap-2">
            <Ticket className="w-5 h-5 text-indigo-600" /> Promo Codes
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            A code adds its problems on top of the normal allowance, with no ceiling. Each account can use a code once,
            and a code stops working when its hours run out or its account limit is reached.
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

      <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-[11px] text-slate-500 dark:text-slate-400">
            Code
            <input
              value={form.code}
              onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })}
              placeholder="MATH2026"
              className="block mt-0.5 px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs w-36 uppercase"
            />
          </label>
          <label className="text-[11px] text-slate-500 dark:text-slate-400">
            Problems
            <input
              value={form.problems}
              onChange={(e) => setForm({ ...form, problems: e.target.value })}
              className="block mt-0.5 px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs w-20"
            />
          </label>
          <label className="text-[11px] text-slate-500 dark:text-slate-400">
            Duration
            <span className="flex items-center gap-1 mt-0.5">
              <input
                value={form.duration}
                onChange={(e) => setForm({ ...form, duration: e.target.value })}
                className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs w-20"
              />
              <select
                value={form.unit}
                onChange={(e) => setForm({ ...form, unit: e.target.value })}
                className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
              >
                <option value="seconds">seconds</option>
                <option value="minutes">minutes</option>
                <option value="hours">hours</option>
              </select>
            </span>
          </label>
          <label className="text-[11px] text-slate-500 dark:text-slate-400">
            Accounts
            <input
              value={form.accounts}
              onChange={(e) => setForm({ ...form, accounts: e.target.value })}
              className="block mt-0.5 px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs w-20"
            />
          </label>
          <button
            onClick={() => void create()}
            disabled={busy}
            className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold disabled:opacity-50"
          >
            Create code
          </button>
        </div>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search a code"
          className="w-full mb-2 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
        />
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-slate-500">
              <tr>
                <th className="text-left py-1.5 font-semibold">Code</th>
                <th className="text-right py-1.5 font-semibold">Problems</th>
                <th className="text-right py-1.5 font-semibold">Lasts</th>
                <th className="text-right py-1.5 font-semibold">Used</th>
                <th className="text-left py-1.5 font-semibold pl-4">Expires</th>
                <th className="text-left py-1.5 font-semibold pl-4">State</th>
                <th className="text-left py-1.5 font-semibold pl-4">Controls</th>
              </tr>
            </thead>
            <tbody>
              {promos
                .filter((c) => !q.trim() || (c.code || '').toLowerCase().includes(q.trim().toLowerCase()))
                .map((c) => (
                <tr key={c.code} className="border-t border-slate-100 dark:border-slate-800">
                  <td className="py-1.5 font-semibold text-slate-800 dark:text-slate-200">{c.code}</td>
                  <td className="py-1.5 text-right">{c.problems}</td>
                  <td className="py-1.5 text-right">
                    {c.duration_seconds ? `${c.duration_seconds}s` : `${c.hours} h`}
                  </td>
                  <td className="py-1.5 text-right">
                    {c.used_count} of {c.max_accounts}
                  </td>
                  <td className="py-1.5 pl-4 text-slate-500 dark:text-slate-400">{fmtWhen(c.expires_at)}</td>
                  <td className="py-1.5 pl-4">
                    {c.revoked ? (
                      <span className="text-rose-600 font-semibold">off</span>
                    ) : (
                      <span className={c.live ? 'text-emerald-600 font-semibold' : 'text-slate-400'}>
                        {c.live ? 'live' : 'spent or expired'}
                      </span>
                    )}
                  </td>
                  <td className="py-1.5 pl-4">
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => void toggle(c.code, !c.revoked)}
                        className={`px-2 py-1 rounded font-semibold border ${
                          c.revoked
                            ? 'bg-emerald-600 text-white border-emerald-600'
                            : 'border-amber-300 dark:border-amber-800 text-amber-700 dark:text-amber-300'
                        }`}
                        title={c.revoked ? 'Let this code be redeemed again.' : 'Stop this code being redeemed. History stays.'}
                      >
                        {c.revoked ? 'Turn on' : 'Turn off'}
                      </button>
                      {confirmDel === c.code ? (
                        <>
                          <button
                            onClick={() => void remove(c.code)}
                            className="px-2 py-1 rounded font-semibold bg-rose-600 text-white"
                            title="Removes the code for good. The redemption record and the points already given stay."
                          >
                            Confirm delete
                          </button>
                          <button
                            onClick={() => setConfirmDel(null)}
                            className="px-2 py-1 rounded font-semibold border border-slate-300 dark:border-slate-700"
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          onClick={() => setConfirmDel(c.code)}
                          className="px-2 py-1 rounded font-semibold border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300"
                          title="Removes the code. The redemption record and the points already given stay."
                        >
                          Delete
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {promos.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-4 text-center text-slate-500 dark:text-slate-400">
                    No codes yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
