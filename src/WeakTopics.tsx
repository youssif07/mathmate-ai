import { useCallback, useEffect, useState } from 'react';
import { TrendingDown, ArrowRight, RefreshCw } from 'lucide-react';
import { supabase, invokeSolve } from './lib/supabase';

type Row = { topic: string; solves: number; reasks: number; last_at: string };
type Pending = { solve_id: string; question: string; course_id: string | null };
type Prior = { solve_id: string; question: string; topic: string };

const when = (iso: string, ar: boolean) => {
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
  if (days <= 0) return ar ? 'النهاردة' : 'today';
  if (days === 1) return ar ? 'امبارح' : 'yesterday';
  if (days < 30) return ar ? `قبل ${days} يوم` : `${days} days ago`;
  return new Date(iso).toLocaleDateString(ar ? 'ar-EG' : 'en-GB', { day: 'numeric', month: 'short' });
};

export default function WeakTopics({
  lang,
  onPractice,
}: {
  lang: 'en' | 'ar';
  onPractice: (topic: string) => void;
}) {
  const ar = lang === 'ar';
  const db = supabase as NonNullable<typeof supabase>;
  const [rows, setRows] = useState<Row[]>([]);
  const [progress, setProgress] = useState<{ labelled: number; total: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [labelling, setLabelling] = useState(false);

  // The report draws from what is already labelled. Nothing here waits on the model.
  const load = useCallback(async () => {
    if (!supabase) {
      setLoading(false);
      return;
    }
    const [r, p] = await Promise.all([db.rpc('weak_topics_report'), db.rpc('weak_topics_progress')]);
    if (!r.error) setRows(((r.data || []) as Row[]) ?? []);
    if (!p.error) {
      const row = Array.isArray(p.data) ? p.data[0] : p.data;
      setProgress({ labelled: Number(row?.labelled || 0), total: Number(row?.total || 0) });
    }
    setLoading(false);
  }, [db]);

  // One batch of labels at a time, in the background. A failure leaves the report as it was and
  // the next visit tries again; it never blocks the card and never costs the student a solve.
  const labelInBackground = useCallback(async () => {
    if (!supabase) return;
    setLabelling(true);
    try {
      const { data: pending, error: pErr } = await db.rpc('weak_topics_pending', { p_limit: 20 });
      const items = ((pending || []) as Pending[]).filter((p) => p.question);
      if (pErr || !items.length) return;
      const { data: prior } = await db.rpc('weak_topics_context', { p_limit: 20 });
      const res = await invokeSolve({
        mode: 'topic_labels',
        items: items.map((p) => ({ id: p.solve_id, question: p.question })),
        prior: ((prior || []) as Prior[]).map((p) => ({ id: p.solve_id, question: p.question, topic: p.topic })),
      });
      const labels: { id: string; topic: string; same_as: string | null }[] = Array.isArray(res?.labels)
        ? res.labels
        : [];
      if (!labels.length) return;
      await db.rpc('weak_topics_save', {
        p_items: labels
          .filter((l) => l && l.id && l.topic)
          .map((l) => ({ solve_id: l.id, topic: l.topic, same_as: l.same_as || null })),
      });
      await load();
    } catch {
      // keep whatever the report already shows
    } finally {
      setLabelling(false);
    }
  }, [db, load]);

  useEffect(() => {
    void (async () => {
      await load();
      void labelInBackground();
    })();
  }, [load, labelInBackground]);

  if (!supabase) return null;
  if (loading) return null;
  // Nothing solved yet: the card would be an empty shell, so it stays out of the way.
  if (!progress || progress.total === 0) return null;

  return (
    <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs text-slate-500 uppercase font-semibold flex items-center gap-1.5">
            <TrendingDown className="w-3.5 h-3.5 text-rose-500" />
            {ar ? 'نقاط الضعف' : 'Your weak topics'}
          </p>
          <p className="text-[11px] text-slate-500 mt-1">
            {ar
              ? 'المواضيع اللي حليتها ٣ مرات أو أكتر ورجعت تسأل فيها تاني.'
              : 'Topics you have solved at least three times and came back to again.'}
          </p>
        </div>
        <button
          onClick={() => void load()}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold shrink-0"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          {ar ? 'تحديث' : 'Refresh'}
        </button>
      </div>

      {rows.length === 0 && (
        <p className="text-sm text-slate-500 mt-3">
          {progress.labelled < progress.total || labelling
            ? ar
              ? 'بنجهّز التقرير من مسائلك... هيفضل يتحدّث لوحده.'
              : 'Reading through your solved problems. This fills in on its own.'
            : ar
              ? 'مفيش موضوع متكرر لحد دلوقتي. كمّل حل وهتلاقي التقرير هنا.'
              : 'No repeated topic yet. Keep solving and this fills in.'}
        </p>
      )}

      {rows.length > 0 && (
        <ul className="mt-3 space-y-2">
          {rows.map((r) => (
            <li
              key={r.topic}
              className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-800 px-3 py-2"
            >
              <div className="min-w-0">
                <div className="text-sm font-semibold truncate">{r.topic}</div>
                <div className="text-[11px] text-slate-500">
                  {ar
                    ? `${r.solves} مسألة، ${r.reasks} منهم رجعت تسأل فيها`
                    : `${r.solves} solved, ${r.reasks} of them asked again`}{' '}
                  · {when(r.last_at, ar)}
                </div>
              </div>
              <button
                onClick={() => onPractice(r.topic)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-bold shrink-0"
              >
                {ar ? 'تدرّب' : 'Practice'}
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}

      {progress.labelled < progress.total && (
        <p className="text-[10px] text-slate-400 mt-2">
          {ar
            ? `اتقرأ ${progress.labelled} من ${progress.total} مسألة لحد دلوقتي.`
            : `${progress.labelled} of ${progress.total} problems read so far.`}
        </p>
      )}
    </div>
  );
}
