import { useCallback, useEffect, useState } from 'react';
import { Activity, RefreshCw, AlertTriangle } from 'lucide-react';
import { invokeSolve, supabase } from './lib/supabase';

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

type GeminiQuota = {
  model: string;
  used_today: number;
  remaining: number;
  exhausted_until: string | null;
  out: boolean;
};

type LaneUsage = {
  lane_id: string;
  label: string;
  provider: string;
  model: string;
  enabled: boolean;
  daily_limit: number | null;
  reset_period: string | null;
  lane_position: number;
  solves: number;
  tokens: number;
};

type Upstream = {
  checked_at: string;
  limits: { gemini_per_model_per_day: number; openrouter_per_day: number };
  resets: { gemini: string; openrouter: string };
  costs: { open_math_tokens: number; course_tokens: number };
  gemini: { models: GeminiQuota[]; all_out: boolean; requests_left: number };
  openrouter: { used_today: number; remaining: number; exhausted_until: string | null; out: boolean };
  freellmapi: {
    reachable: boolean;
    reason: string | null;
    detail: string;
    latency_ms: number | null;
    tokens_used_this_month: number | null;
    assumed_monthly_tokens: number;
    tokens_left: number | null;
    solves_left_open_math: number | null;
    solves_left_course: number | null;
  };
  horde: { metered: boolean; note: string };
  remaining: {
    today_text_solves: number;
    today_image_solves: number;
    today_course_solves: number;
    router_open_math_solves: number | null;
    router_course_solves: number | null;
  };
  upstream_exhausted: boolean;
  capacity?: { remaining_today: number; serving: { label: string; remaining: number }[] };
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

const clock = (iso: string | null): string => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};

// A cooldown carries a timestamp; a spent quota carries a phrase. Do not glue "until" onto a phrase.
const outLabel = (value: string | null): string => {
  if (!value) return 'out';
  return Number.isNaN(new Date(value).getTime()) ? `out (${value})` : `out until ${clock(value)}`;
};

const n = (v: number | null | undefined): string => (typeof v === 'number' ? v.toLocaleString() : '—');

const dotClass = (status: ModelRow['status']) =>
  status === 'ok' ? 'bg-emerald-500' : status === 'fail' ? 'bg-rose-500' : 'bg-amber-400';

const word = (status: ModelRow['status']) =>
  status === 'ok' ? 'Working' : status === 'fail' ? 'Failing' : 'No key';

export default function ModelStatus() {
  const [rows, setRows] = useState<ModelRow[]>([]);
  const [upstream, setUpstream] = useState<Upstream | null>(null);
  const [lanes, setLanes] = useState<LaneUsage[]>([]);
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async (force: boolean) => {
    setLoading(true);
    setErr(null);
    try {
      const data = await invokeSolve({ mode: 'model_status', force });
      setRows((data?.models || []) as ModelRow[]);
      setUpstream((data?.upstream || null) as Upstream | null);
      if (supabase) {
        const lu = await supabase.rpc('owner_lane_usage');
        if (!lu.error) setLanes((lu.data || []) as LaneUsage[]);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  // The true total for today, summed across every lane that answered, with the breakdown below it.
  const solvesToday = lanes.reduce((sum, l) => sum + l.solves, 0);
  const tokensToday = lanes.reduce((sum, l) => sum + l.tokens, 0);
  const busyLanes = lanes.filter((l) => l.solves > 0);
  // Global capacity, built the way the owner asked for it: an estimate, and labelled as one.
  // A lane with a hard cap gives today's leftover; monthly lanes give their remaining credit; the
  // daily caps are multiplied for the month and the year. Uncapped lanes are named, not counted.
  // Only a lane that is keyed and answering right now counts toward capacity: a cap on a lane we
  // cannot call is not capacity. Lanes that are out of quota today, unkeyed lanes and uncapped lanes
  // are each named on their own so the number never implies a solve we cannot serve.
  const probeStatus = new Map<string, string>();
  const probeDetail = new Map<string, string>();
  rows.forEach((r) => {
    probeStatus.set(r.provider + '|' + r.model, r.status);
    probeDetail.set(r.provider + '|' + r.model, r.detail || '');
  });
  const statusOf = (l: LaneUsage) => probeStatus.get(l.provider + '|' + l.model) || 'unknown';
  const detailOf = (l: LaneUsage) => probeDetail.get(l.provider + '|' + l.model) || '';
  const capped = lanes.filter((l) => l.enabled && typeof l.daily_limit === 'number' && (l.daily_limit as number) > 0);
  // The estimate is each lane's allowance minus what it has used today. It is deliberately not
  // decided by the one-token probe: a lane that blinked for one check has not lost its quota, and
  // letting the probe decide is what made this number jump between about 13,000 and 2,000 minutes
  // apart. A lane leaves the count only when its allowance is really gone - the provider said the
  // quota is spent, or today's usage has reached the cap.
  const quotaSpent = (l: LaneUsage) =>
    statusOf(l) === 'fail' &&
    /rate limit|quota|exceeded|429|per.day|balance|402|401|unauthor|invalid.*key|not configured|no api key/i.test(detailOf(l));
  const usedUp = (l: LaneUsage) => typeof l.daily_limit === 'number' && l.solves >= (l.daily_limit as number);
  const countable = capped.filter((l) => !quotaSpent(l) && !usedUp(l) && statusOf(l) !== 'unconfigured');
  const outTodayLanes = capped.filter((l) => quotaSpent(l) || usedUp(l)).map((l) => l.label);
  // A lane whose probe failed for any other reason (a timeout, a 503) is still counted, and named
  // here, so the number stays explainable instead of quietly shrinking.
  const flakyLanes = capped
    .filter((l) => statusOf(l) === 'fail' && !quotaSpent(l) && !usedUp(l))
    .map((l) => l.label);
  const unkeyedLanes = capped.filter((l) => statusOf(l) === 'unconfigured').map((l) => l.label);
  // One number for the whole page: this list is the same lanes and the same arithmetic as the
  // estimate above, so the headline and the breakdown can never disagree.
  const servingList = countable
    .map((l) => ({ label: l.label, left: Math.max((l.daily_limit as number) - l.solves, 0) }))
    .sort((a, b) => b.left - a.left);
  const monthlyLanes = countable.filter((l) => l.reset_period === 'month');
  const dailyLanes = countable.filter((l) => l.reset_period !== 'month');
  const dailyCapSum = dailyLanes.reduce((sum, l) => sum + (l.daily_limit as number), 0);
  const monthlyLeft = monthlyLanes.reduce((sum, l) => sum + Math.max((l.daily_limit as number) - l.solves, 0), 0);
  const todayLeft = dailyLanes.reduce((sum, l) => sum + Math.max((l.daily_limit as number) - l.solves, 0), 0) + monthlyLeft;
  const monthLeft = dailyCapSum * 30 + monthlyLeft;
  const yearLeft = dailyCapSum * 365 + monthlyLeft;
  const uncappedLanes = lanes.filter((l) => l.enabled && (!l.daily_limit || l.daily_limit <= 0)).map((l) => l.label);
  const idleLanes = lanes.length - busyLanes.length;
  // The router lane is retired, so this panel stops listing it at all rather than showing a dead
  // lane beside the ones that answer. It is driven by the lane table, not by a constant: if the row
  // is ever enabled again, its card and its budget come back with it.
  const routerRetired = !lanes.some((l) => l.lane_id === 'freellmapi' && l.enabled);
  const needle = q.trim().toLowerCase();
  const shownRows = (routerRetired ? rows.filter((r) => r.provider !== 'freellmapi') : rows).filter(
    (r) => !needle || `${r.provider} ${r.model}`.toLowerCase().includes(needle),
  );
  const working = shownRows.filter((r) => r.status === 'ok').length;
  const failing = shownRows.filter((r) => r.status === 'fail').length;
  const tunnelDown = upstream
    ? !upstream.freellmapi.reachable
    : rows.some((r) => r.provider === 'freellmapi' && r.status === 'fail');

  const stat = (label: string, value: string, sub?: string, tone?: 'good' | 'bad') => (
    <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
      <div className="text-[11px] uppercase tracking-wide text-slate-500">{label}</div>
      <div
        className={`text-2xl font-bold ${
          tone === 'bad' ? 'text-rose-600' : tone === 'good' ? 'text-emerald-600' : 'text-slate-900 dark:text-slate-100'
        }`}
      >
        {value}
      </div>
      {sub && <div className="text-[11px] text-slate-500 mt-0.5">{sub}</div>}
    </div>
  );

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

      <div className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
        <div className="text-[11px] uppercase tracking-wide text-slate-500">Remaining solves (estimated)</div>
        <div className="grid grid-cols-3 gap-3 mt-1">
          <div>
            <div className="text-2xl font-bold text-slate-900 dark:text-slate-100">{n(todayLeft)}</div>
            <div className="text-[11px] text-slate-500">today</div>
          </div>
          <div>
            <div className="text-2xl font-bold text-slate-900 dark:text-slate-100">{n(monthLeft)}</div>
            <div className="text-[11px] text-slate-500">this month</div>
          </div>
          <div>
            <div className="text-2xl font-bold text-slate-900 dark:text-slate-100">{n(yearLeft)}</div>
            <div className="text-[11px] text-slate-500">this year</div>
          </div>
        </div>
        <p className="text-[11px] text-slate-500 mt-1.5">
          Estimated from the lanes that are keyed and answering right now: each one's cap minus what it has used
          today. The month and year multiply those daily caps and add whatever monthly credit is left.
          {outTodayLanes.length > 0 ? ` Out for today, not counted: ${outTodayLanes.join(', ')}.` : ''}
          {flakyLanes.length > 0 ? ` Slow or unreachable on the last check, still counted: ${flakyLanes.join(', ')}.` : ''}
          {unkeyedLanes.length > 0 ? ` No key, not counted: ${unkeyedLanes.join(', ')}.` : ''}
          {uncappedLanes.length > 0 ? ` No hard cap, not counted: ${uncappedLanes.join(', ')}.` : ''}
        </p>
      </div>

      {upstream && (
        <>
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold">Remaining today</h3>
            <span className="text-[11px] text-slate-500">counted {ago(upstream.checked_at)}</span>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {stat(
              'Solves today',
              n(solvesToday),
              `${busyLanes.length} of ${lanes.length} lanes used, about ${n(tokensToday)} tokens`
            )}
            {stat(
              'PDF / course solves',
              n(upstream.remaining.today_course_solves),
              'same Google requests as a text solve'
            )}
            {!routerRetired &&
              stat(
                'Router budget',
                upstream.freellmapi.solves_left_open_math === null
                  ? '—'
                  : n(upstream.freellmapi.solves_left_open_math),
                upstream.freellmapi.tokens_left === null
                  ? 'router counter unavailable'
                  : `${n(upstream.freellmapi.tokens_left)} tokens left this month, ${n(
                      upstream.freellmapi.solves_left_course
                    )} course solves`,
                upstream.freellmapi.solves_left_open_math === 0 ? 'bad' : 'good'
              )}
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold">Solves today, lane by lane</h3>
              <span className="text-[11px] text-slate-500">
                {n(solvesToday)} in total{idleLanes > 0 ? `, ${idleLanes} lanes idle` : ''}
              </span>
            </div>
            {busyLanes.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">Nothing solved yet today.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="text-slate-500">
                    <tr>
                      <th className="text-left py-1.5 font-semibold">Lane</th>
                      <th className="text-left py-1.5 font-semibold">Model</th>
                      <th className="text-right py-1.5 font-semibold">Solves</th>
                      <th className="text-right py-1.5 font-semibold">Tokens</th>
                      <th className="text-left py-1.5 font-semibold pl-4">Allowance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {busyLanes.map((l) => (
                      <tr key={l.lane_id} className="border-t border-slate-100 dark:border-slate-800">
                        <td className="py-1.5 font-medium text-slate-800 dark:text-slate-200">{l.label}</td>
                        <td className="py-1.5 text-slate-500 dark:text-slate-400">{l.model}</td>
                        <td className="py-1.5 text-right">{n(l.solves)}</td>
                        <td className="py-1.5 text-right">{n(l.tokens)}</td>
                        <td className="py-1.5 pl-4 text-slate-500 dark:text-slate-400">
                          {l.daily_limit === null ? 'no cap set' : `${n(l.solves)} of ${n(l.daily_limit)} a day`}
                          {l.reset_period === 'month' ? ', resets monthly' : ''}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <p className="text-[11px] text-slate-500">
            Left today across every lane with a hard cap: {n(todayLeft)} solves. Google
            and OpenRouter share one pool, {n(upstream.remaining.today_text_solves)} left of it, and Groq, Cloudflare
            and Cohere each carry their own allowance in the table below.
            {routerRetired ? '' : ' The router budget is separate and runs on tokens for the whole month.'}
          </p>

          {upstream.upstream_exhausted ? (
            <div className="flex items-start gap-2 p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                Every lane with a daily or monthly cap is out. Only the uncapped lanes can answer now, Kilo Gateway and
                AI Horde, and they may be slow or fail.
              </span>
            </div>
          ) : (
            <div className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-xs text-amber-700 dark:text-amber-300">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                {n(todayLeft)} solves left today from the lanes that can answer
                {servingList.length
                  ? ': ' + servingList.map((s) => s.label + ' (' + n(s.left) + ')').join(', ')
                  : ''}
                .{' '}
                {!routerRetired &&
                  !upstream.freellmapi.reachable &&
                  'The FreeLLMAPI router lane is down; none of the number above depends on it.'}
              </span>
            </div>
          )}

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold">By source</h3>
              <span className="text-[11px] text-slate-500">checked {ago(upstream.checked_at)}</span>
            </div>

            <div className="grid gap-2 md:grid-cols-2">
              <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800">
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[11px] uppercase tracking-wide text-slate-500">Google (Gemini)</span>
                  <span className="text-[11px] text-slate-500">resets {upstream.resets.gemini}</span>
                </div>
                <ul className="space-y-1">
                  {upstream.gemini.models.map((g) => (
                    <li key={g.model} className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-mono text-[11px] text-slate-600 dark:text-slate-300">{g.model}</span>
                      {g.out ? (
                        <span className="text-rose-600 dark:text-rose-400 font-semibold">
                          {outLabel(g.exhausted_until)}
                        </span>
                      ) : (
                        <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                          {g.remaining}/{upstream.limits.gemini_per_model_per_day} left
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>

              <div className="space-y-2">
                <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-[11px] uppercase tracking-wide text-slate-500">OpenRouter</span>
                    <span className="text-[11px] text-slate-500">resets {upstream.resets.openrouter}</span>
                  </div>
                  {upstream.openrouter.out ? (
                    <div className="text-xs text-rose-600 dark:text-rose-400 font-semibold">
                      {outLabel(upstream.openrouter.exhausted_until)}
                    </div>
                  ) : (
                    <div className="text-xs text-emerald-600 dark:text-emerald-400 font-semibold">
                      {upstream.openrouter.remaining}/{upstream.limits.openrouter_per_day} left
                    </div>
                  )}
                </div>

                {!routerRetired && (
                <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800">
                  <div className="text-[11px] uppercase tracking-wide text-slate-500 mb-1">FreeLLMAPI router</div>
                  {upstream.freellmapi.reachable ? (
                    <div className="text-xs text-emerald-600 dark:text-emerald-400 font-semibold">
                      reachable{upstream.freellmapi.latency_ms !== null ? ` (${upstream.freellmapi.latency_ms} ms)` : ''}
                    </div>
                  ) : (
                    <div className="text-xs text-rose-600 dark:text-rose-400 font-semibold">
                      {upstream.freellmapi.reason === 'tunnel_down'
                        ? 'tunnel down'
                        : upstream.freellmapi.reason === 'app_down'
                          ? 'app not running'
                          : upstream.freellmapi.reason === 'auth'
                            ? 'key rejected'
                            : 'unreachable'}
                    </div>
                  )}
                  <div className="text-[11px] text-slate-500 mt-0.5">{upstream.freellmapi.detail}</div>
                  {upstream.freellmapi.tokens_used_this_month !== null && (
                    <div className="text-[11px] text-slate-500 mt-1">
                      {n(upstream.freellmapi.tokens_used_this_month)} of{' '}
                      {n(upstream.freellmapi.assumed_monthly_tokens)} tokens used this month
                    </div>
                  )}
                </div>
                )}

                <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800">
                  <div className="text-[11px] uppercase tracking-wide text-slate-500 mb-1">AI Horde</div>
                  <div className="text-xs text-emerald-600 dark:text-emerald-400 font-semibold">unmetered</div>
                  <div className="text-[11px] text-slate-500 mt-0.5">{upstream.horde.note}</div>
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      {tunnelDown && !routerRetired && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-xs text-amber-800 dark:text-amber-200">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            The FreeLLMAPI tunnel is not answering. That window on the laptop is closed or the router is down. Solves
            still work: they fall through to the next provider in the chain, just slower.
          </span>
        </div>
      )}

      {err && (
        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
          {err}
        </div>
      )}

      <div className="flex items-center gap-3">
        <h3 className="text-sm font-bold">Models</h3>
        <span className="text-[11px] text-slate-500">
          {working} working, {failing} failing, {shownRows.length} listed
        </span>
      </div>

      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Search a model or lane"
        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
      />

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
            {shownRows.map((r, i) => (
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
                  {r.cached && <span className="ml-1 text-[10px] text-slate-400">(cached)</span>}
                </td>
                <td className="px-3 py-2 text-slate-600 dark:text-slate-300 break-words max-w-[420px]">{r.detail}</td>
              </tr>
            ))}
            {!shownRows.length && !loading && (
              <tr>
                <td colSpan={6} className="px-3 py-6 text-center text-slate-500">
                  No status yet.
                </td>
              </tr>
            )}
            {loading && !shownRows.length && (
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
        window so opening the panel does not spend quota: 10 minutes for the Horde, 15 for OpenRouter,
        1 hour for Gemini (each Gemini probe costs one of its 20 daily requests). "Check now" forces a fresh probe on
        every row. A model the solver has parked after a real failure reads red with the provider's own message, and
        that row is not re-probed until its cooldown ends. The solve counters count this app's own requests today;
        other tools using the same keys are not visible here.
        {routerRetired
          ? ' The router lane is retired, so it is not probed and not counted.'
          : ` The router budget uses ${n(upstream?.costs.open_math_tokens ?? 1250)} tokens per open-math solve and ${n(
              upstream?.costs.course_tokens ?? 3370
            )} per course solve, both measured, against the 135M monthly figure.`}
      </p>
    </div>
  );
}
