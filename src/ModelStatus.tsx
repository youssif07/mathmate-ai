import { useCallback, useEffect, useState } from 'react';
import { Activity, RefreshCw, AlertTriangle } from 'lucide-react';
import { invokeSolve } from './lib/supabase';

type ModelRow = {
  provider: string;
  label: string;
  model: string;
  status: 'ok' | 'fail' | 'unconfigured';
  detail: string;
  latencyMs: number | null;
  checkedAt: string;
  cached: boolean;
};

const ago = (iso: string): string => {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins === 1) return '1 min ago';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  return hours === 1 ? '1 hr ago' : `${hours} hrs ago`;
};

const dotClass = (status: ModelRow['status']) =>
  status === 'ok' ? 'bg-emerald-500' : status === 'fail' ? 'bg-rose-500' : 'bg-amber-400';

const word = (status: ModelRow['status']) =>
  status === 'ok' ? 'Working' : status === 'fail' ? 'Failing' : 'No key';

export default function ModelStatus() {
  const [rows, setRows] = useState<ModelRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async (force: boolean) => {
    setLoading(true);
    setErr(null);
    try {
      const data = await invokeSolve({ mode: 'model_status', force });
      setRows((data?.models || []) as ModelRow[]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  const working = rows.filter((r) => r.status === 'ok').length;
  const failing = rows.filter((r) => r.status === 'fail').length;
  const tunnelDown = rows.some((r) => r.provider === 'freellmapi' && r.status === 'fail');

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Activity className="w-5 h-5 text-indigo-600" />
          <h2 className="text-lg font-bold">Model Status</h2>
        </div>
        <button
          onClick={() => void load(true)}
          disabled={loading}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Check now
        </button>
      </div>

      <div className="grid grid-cols-3 gap-3">
        <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-[11px] uppercase tracking-wide text-slate-500">Working</div>
          <div className="text-2xl font-bold text-emerald-600">{working}</div>
        </div>
        <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-[11px] uppercase tracking-wide text-slate-500">Failing</div>
          <div className="text-2xl font-bold text-rose-600">{failing}</div>
        </div>
        <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-[11px] uppercase tracking-wide text-slate-500">Last check</div>
          <div className="text-sm font-semibold pt-1 text-slate-700 dark:text-slate-200">
            {rows.length ? ago(rows[0].checkedAt) : 'not checked yet'}
          </div>
        </div>
      </div>

      {tunnelDown && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-xs text-amber-800 dark:text-amber-200">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            The FreeLLMAPI tunnel is not answering. That window on his laptop is closed or the router is down. Solves
            still work: they fall through to the next provider in the chain, just slower.
          </span>
        </div>
      )}

      {err && (
        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
          {err}
        </div>
      )}

      <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 dark:bg-slate-900 text-slate-500">
            <tr>
              <th className="text-left px-3 py-2 font-semibold">Status</th>
              <th className="text-left px-3 py-2 font-semibold">Provider</th>
              <th className="text-left px-3 py-2 font-semibold">Model</th>
              <th className="text-left px-3 py-2 font-semibold">Latency</th>
              <th className="text-left px-3 py-2 font-semibold">Checked</th>
              <th className="text-left px-3 py-2 font-semibold">Detail</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={`${r.provider}-${r.model}-${i}`} className="border-t border-slate-100 dark:border-slate-800 align-top">
                <td className="px-3 py-2 whitespace-nowrap">
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    <span className={`w-2.5 h-2.5 rounded-full ${dotClass(r.status)}`} />
                    {word(r.status)}
                  </span>
                </td>
                <td className="px-3 py-2 font-medium text-slate-800 dark:text-slate-200">{r.label}</td>
                <td className="px-3 py-2 font-mono text-[11px] text-slate-600 dark:text-slate-300">{r.model || '—'}</td>
                <td className="px-3 py-2 whitespace-nowrap">{r.latencyMs === null ? '—' : `${(r.latencyMs / 1000).toFixed(1)}s`}</td>
                <td className="px-3 py-2 whitespace-nowrap text-slate-500">
                  {ago(r.checkedAt)}
                  {r.cached && <span className="ml-1 text-[10px] text-slate-400">cached</span>}
                </td>
                <td className="px-3 py-2 text-slate-600 dark:text-slate-300 break-words max-w-[420px]">{r.detail}</td>
              </tr>
            ))}
            {!rows.length && !loading && (
              <tr>
                <td colSpan={6} className="px-3 py-6 text-center text-slate-500">
                  No status yet.
                </td>
              </tr>
            )}
            {loading && !rows.length && (
              <tr>
                <td colSpan={6} className="px-3 py-6 text-center text-slate-500">
                  Probing every model now. This takes a few seconds.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <p className="text-[11px] text-slate-500">
        Each row is a real one-token request to that model, made when this page opens. Results are reused for a short
        window so opening the panel does not spend quota: 10 minutes for the router and the Horde, 15 for OpenRouter,
        1 hour for Gemini (each Gemini probe costs one of its 20 daily requests). "Check now" forces a fresh probe on
        every row. A model the solver has parked after a real failure reads red with the provider's own message, and
        that row is not re-probed until its cooldown ends.
      </p>
    </div>
  );
}
