import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, ChevronRight, GraduationCap, Loader2 } from 'lucide-react';
import { supabase, invokeSolve, SESSION_EXPIRED_MESSAGE } from './lib/supabase';
import ReviewCard from './ReviewCard';

type Row = {
  id: string;
  course_code: string | null;
  score: number | null;
  total: number | null;
  submitted_at: string;
  question_count: number;
};

type Review = {
  attemptId: string;
  score: number | null;
  total: number | null;
  submittedAt: string | null;
  questions: any[];
};

/**
 * Past papers: every exam this student has finished, newest first, each one opening into the same
 * review the exam page shows right after submitting. Only their own papers are ever listed, and only
 * papers that were actually marked: a paper still running is not a past paper.
 */
export default function Papers({ lang }: { lang: 'en' | 'ar' }) {
  const ar = lang === 'ar';
  const t = (en: string, arText: string) => (ar ? arText : en);
  const db = supabase as NonNullable<typeof supabase>;

  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [openId, setOpenId] = useState('');
  const [review, setReview] = useState<Review | null>(null);
  const [opening, setOpening] = useState(false);

  const load = useCallback(async () => {
    if (!supabase) {
      setLoading(false);
      return;
    }
    const { data, error: err } = await db.rpc('my_exam_papers');
    if (err) setError(err.message);
    else setRows((data as Row[]) || []);
    setLoading(false);
  }, [db]);

  useEffect(() => {
    void load();
  }, [load]);

  const open = async (row: Row) => {
    setOpenId(row.id);
    setReview(null);
    setOpening(true);
    setError('');
    try {
      const body = await invokeSolve({ mode: 'exam_review', attemptId: row.id, lang: ar ? 'ar' : 'en' });
      if (body && body.error) throw new Error(String(body.error));
      setReview(body as Review);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(message === SESSION_EXPIRED_MESSAGE ? t('Your session expired. Sign in again.', 'انتهت جلستك. سجّل الدخول تاني.') : message);
    } finally {
      setOpening(false);
    }
  };

  const fmt = (iso: string | null) =>
    iso
      ? new Date(iso).toLocaleString(ar ? 'ar-EG' : undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      : '';

  const card = 'rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4';

  if (openId) {
    const row = rows.find((r) => r.id === openId);
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={() => {
            setOpenId('');
            setReview(null);
            setError('');
          }}
          className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-600 dark:text-slate-300"
        >
          <ArrowLeft className="w-4 h-4" />
          {t('All past papers', 'كل الامتحانات السابقة')}
        </button>

        <div className={card}>
          <p className="text-sm text-slate-500 dark:text-slate-400">{t('Your score', 'نتيجتك')}</p>
          <p className="text-3xl font-bold mt-1" dir="ltr">
            {review ? review.score ?? '-' : row?.score ?? '-'} / {review ? review.total ?? '-' : row?.total ?? '-'}
          </p>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
            {row?.course_code ? row.course_code + ' · ' : ''}
            {fmt(review?.submittedAt || row?.submitted_at || null)}
          </p>
        </div>

        {error && (
          <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 px-4 py-3 text-sm text-rose-800 dark:text-rose-200">{error}</div>
        )}

        {opening && (
          <div className="flex items-center gap-2 text-sm text-slate-500 dark:text-slate-400 px-1">
            <Loader2 className="w-4 h-4 animate-spin" />
            {t('Opening the paper…', 'بنجهّز الامتحان…')}
          </div>
        )}

        {(review?.questions || []).map((q: any) => (
          <ReviewCard
            key={q.n}
            n={q.n}
            question={q.question}
            options={q.options}
            topic={q.topic}
            topicAr={q.topicAr}
            correct={q.correct}
            picked={q.picked}
            correctIndex={q.correctIndex}
            correctOption={q.correctOption}
            solution={q.solution}
            solutionSource={q.solutionSource}
            figure={q.figure}
            ar={ar}
          />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className={card}>
        <h1 className="text-lg font-bold flex items-center gap-2">
          <GraduationCap className="w-5 h-5 text-indigo-600" />
          {t('Past papers', 'امتحانات سابقة')}
        </h1>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
          {t(
            'Every paper you finished, with the answer and the worked steps behind each question. Open one and tap a question to see why.',
            'كل امتحان خلّصته، ومعاه الإجابة والخطوات ورا كل سؤال. افتح امتحان ودوس على السؤال تشوف ليه.',
          )}
        </p>
      </div>

      {error && (
        <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 px-4 py-3 text-sm text-rose-800 dark:text-rose-200">{error}</div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-slate-500 dark:text-slate-400 px-1">
          <Loader2 className="w-4 h-4 animate-spin" />
          {t('Loading your papers…', 'بنجيب امتحاناتك…')}
        </div>
      ) : rows.length === 0 ? (
        <div className={card}>
          <p className="text-sm text-slate-700 dark:text-slate-200">
            {t(
              'No finished paper yet. Once you submit one, it lands here with its full review.',
              'مفيش امتحان خلصته لسه. أول ما تسلّم امتحان هيتحفظ هنا بمراجعته كاملة.',
            )}
          </p>
          <a
            href="#/exam"
            className="mt-3 inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-3 text-sm font-semibold text-white"
          >
            {t('Take a practice exam', 'اعمل امتحان تدريبي')}
            <ChevronRight className="w-4 h-4" />
          </a>
        </div>
      ) : (
        <div className="space-y-3">
          {rows.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => void open(r)}
              className={card + ' w-full text-start flex items-center justify-between gap-3'}
            >
              <span>
                <span className="block text-sm font-semibold">
                  {r.course_code || t('Practice paper', 'امتحان تدريبي')}
                </span>
                <span className="block text-xs text-slate-500 dark:text-slate-400 mt-0.5">{fmt(r.submitted_at)}</span>
              </span>
              <span className="flex items-center gap-2 shrink-0">
                <span className="text-sm font-bold" dir="ltr">
                  {r.score ?? '-'} / {r.total ?? r.question_count}
                </span>
                <ChevronRight className="w-4 h-4 text-slate-400" />
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
