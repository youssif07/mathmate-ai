import { useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronUp, XCircle } from 'lucide-react';
import { MathText } from './lib/mathText';
import { FigureBox } from './lib/FigureBox';

type Step = { text: string; math?: string };
type Solution = { intro?: string; steps?: Step[]; closing?: string; closingMath?: string };

/**
 * One marked question with its answer hidden behind a tap. Shared by the exam page's result screen
 * and the past-papers list so a student reads the same review in both places. Nothing here is shown
 * until the student taps: the correct option and the worked steps stay collapsed.
 */
export default function ReviewCard({
  n,
  question,
  options,
  topic,
  topicAr,
  correct,
  picked,
  correctIndex,
  correctOption,
  solution,
  solutionSource,
  figure,
  ar,
}: {
  n: number;
  question?: string;
  options?: string[];
  topic?: string;
  topicAr?: string;
  correct?: boolean | null;
  picked?: number | null;
  correctIndex?: number;
  correctOption?: string;
  solution?: Solution | null;
  solutionSource?: string;
  figure?: string | null;
  ar: boolean;
}) {
  const [open, setOpen] = useState(false);
  const t = (en: string, arText: string) => (ar ? arText : en);
  const letters = ar ? ['أ', 'ب', 'ج', 'د'] : ['A', 'B', 'C', 'D'];
  const opts = options || [];
  const steps = Array.isArray(solution?.steps) ? solution!.steps! : [];
  const marked = typeof correctIndex === 'number' ? correctIndex : -1;
  const got = typeof picked === 'number' && picked >= 0 ? picked : -1;
  const card = 'rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4';

  return (
    <div className={card}>
      <div className="flex items-center gap-2 mb-1 flex-wrap">
        {correct === true ? (
          <CheckCircle2 className="w-4 h-4 text-emerald-600" />
        ) : correct === false ? (
          <XCircle className="w-4 h-4 text-rose-600" />
        ) : null}
        <span className="text-sm font-semibold">
          {t('Question', 'سؤال')} {n}
        </span>
        {(topic || topicAr) && (
          <span className="text-xs rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-slate-600 dark:text-slate-300">
            {ar && topicAr ? topicAr : topic}
          </span>
        )}
      </div>
      {question && (
        <p className="text-sm text-slate-700 dark:text-slate-200 mb-1">
          <MathText text={question} />
        </p>
      )}
      <FigureBox path={figure} ar={ar} />
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={'review-' + n}
        className="mt-3 w-full min-h-11 inline-flex items-center justify-center gap-2 rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50 dark:bg-indigo-950/40 px-4 py-3 text-sm font-semibold text-indigo-700 dark:text-indigo-300"
      >
        {open ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        {open ? t('Hide the answer and why', 'اقفل الإجابة والشرح') : t('Show the answer and why', 'اعرض الإجابة والشرح')}
      </button>
      {open && (
        <div id={'review-' + n} className="mt-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 px-3 py-3 space-y-2">
          <p className="text-sm text-slate-700 dark:text-slate-200">
            <span className="font-semibold">{t('Your answer', 'إجابتك')}: </span>
            {got >= 0 ? (
              <>
                ({letters[got]}) <MathText text={opts[got] ?? ''} />
              </>
            ) : (
              t('left blank', 'سايبها فاضية')
            )}
          </p>
          <p className="text-sm font-semibold text-emerald-700 dark:text-emerald-400">
            {t('Correct answer', 'الإجابة الصح')}: {marked >= 0 ? `(${letters[marked]}) ` : ''}
            <MathText text={correctOption || opts[marked] || ''} />
          </p>
          {steps.length > 0 ? (
            <div className="pt-1 space-y-2 text-sm text-slate-700 dark:text-slate-200">
              {solution?.intro && (
                <p>
                  <MathText text={solution.intro} />
                </p>
              )}
              <ol className="list-decimal ps-5 space-y-2">
                {steps.map((step, i) => (
                  <li key={i}>
                    <MathText text={step.text} />
                    {step.math ? (
                      <div className="mt-1">
                        <MathText text={step.math} />
                      </div>
                    ) : null}
                  </li>
                ))}
              </ol>
              {solution?.closing && (
                <p className="font-semibold">
                  <MathText text={solution.closing} />
                </p>
              )}
            </div>
          ) : (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {t('No worked solution is stored for this question.', 'مفيش حل مكتوب للسؤال ده.')}
            </p>
          )}
          {solutionSource === 'submitted' && (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {t(
                'This paper was written before solutions were saved with it, so these steps were written once when you submitted.',
                'الامتحان ده اتكتب قبل ما نحفظ الحلول معاه، فالخطوات دي اتكتبت مرة واحدة وقت التسليم.',
              )}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
