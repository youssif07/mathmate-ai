import React, { useState } from 'react';
import { supabase } from './lib/supabase';
import { MathText } from './lib/mathText';
import { Share2, Copy, Check, ChevronDown, ChevronUp, ExternalLink } from 'lucide-react';

export type SolutionResult = {
  given: string;
  required: string;
  relevantFormula: string;
  stepByStep: string[];
  finalAnswer: string;
  additionalExplanation: string;
  matchedExamples: { title: string; snippet: string }[];
};

export type HistoryItem = {
  id: string;
  courseId: string;
  question: string;
  solution: SolutionResult;
  timestamp: string;
};

type Lang = 'en' | 'ar';

/** The six sections of a solution, used by the solver, the history page and the public share page. */
export function SolutionBody({ solution, lang }: { solution: SolutionResult; lang: Lang }) {
  if (!solution) return null;
  const ar = lang === 'ar';
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
          <h4 className="text-xs font-bold uppercase text-indigo-600 mb-1.5">{ar ? '١. المعطى' : '1. Given'}</h4>
          <div className="text-sm"><MathText text={solution.given} /></div>
        </div>
        <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
          <h4 className="text-xs font-bold uppercase text-indigo-600 mb-1.5">{ar ? '٢. المطلوب' : '2. Required'}</h4>
          <div className="text-sm"><MathText text={solution.required} /></div>
        </div>
      </div>

      <div className="p-4 rounded-xl bg-indigo-50/60 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-900">
        <h4 className="text-xs font-bold uppercase text-indigo-700 dark:text-indigo-300 mb-1.5">
          {ar ? '٣. الصيغة المستخدمة وأسلوب الأستاذ' : '3. Relevant Formula & Professor Convention'}
        </h4>
        <div className="text-sm"><MathText text={solution.relevantFormula} /></div>
      </div>

      <div>
        <h4 className="text-xs font-bold uppercase text-indigo-600 mb-3">{ar ? '٤. الحل خطوة بخطوة' : '4. Step-by-Step Solution'}</h4>
        <ol className="space-y-3">
          {(solution.stepByStep || []).map((step, i) => (
            <li key={i} className="flex items-start gap-3 p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-sm">
              <span className="w-6 h-6 rounded-full bg-indigo-600 text-white text-xs font-bold flex items-center justify-center shrink-0 mt-0.5">{i + 1}</span>
              <div className="flex-1 overflow-x-auto"><MathText text={step} /></div>
            </li>
          ))}
        </ol>
      </div>

      <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border-2 border-emerald-500/60">
        <h4 className="text-xs font-bold uppercase text-emerald-700 dark:text-emerald-300 mb-1">{ar ? '٥. الإجابة النهائية' : '5. Final Answer'}</h4>
        <div className="text-base font-semibold"><MathText text={solution.finalAnswer} /></div>
      </div>

      {solution.additionalExplanation && (
        <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-sm text-slate-600 dark:text-slate-300">
          <h4 className="text-xs font-bold uppercase text-slate-500 mb-1">{ar ? '٦. شرح إضافي' : '6. Additional Explanation'}</h4>
          <MathText text={solution.additionalExplanation} />
        </div>
      )}
    </div>
  );
}

/** Makes a public link for one saved solution and offers WhatsApp, copy and open. */
export function ShareBox({ solutionId, question, lang }: { solutionId: string; question: string; lang: Lang }) {
  const ar = lang === 'ar';
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [err, setErr] = useState('');

  const makeLink = async () => {
    if (!supabase) return;
    setBusy(true);
    setErr('');
    const { data, error } = await supabase.rpc('create_solution_share', { p_solution: solutionId });
    setBusy(false);
    if (error || !data) {
      setErr(error?.message || (ar ? 'مش قادر أعمل اللينك.' : 'Could not create the link.'));
      return;
    }
    const base = `${window.location.origin}${window.location.pathname}`;
    setLink(`${base}#/s/${data}`);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setErr(ar ? 'انسخ اللينك من الخانة.' : 'Copy the link from the box.');
    }
  };

  const waHref = link
    ? `https://wa.me/?text=${encodeURIComponent(`${ar ? 'حل المسألة دي بMathMate AI' : 'Solved with MathMate AI'}: ${question.slice(0, 140)}\n${link}`)}`
    : '';

  if (!link) {
    return (
      <div className="no-print">
        <button
          onClick={makeLink}
          disabled={busy || !solutionId}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
        >
          <Share2 className="w-3.5 h-3.5" />
          <span>{busy ? (ar ? 'بيجهز اللينك...' : 'Making the link...') : ar ? 'شير على واتساب' : 'Share to WhatsApp'}</span>
        </button>
        {err && <p className="text-[11px] text-rose-600 mt-1">{err}</p>}
      </div>
    );
  }

  return (
    <div className="no-print p-3 rounded-xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50/60 dark:bg-emerald-950/30 space-y-2">
      <p className="text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
        {ar ? 'أي حد يفتح اللينك ده يشوف الحل من غير ما يعمل حساب:' : 'Anyone who opens this link sees the solution, no account needed:'}
      </p>
      <input
        readOnly
        value={link}
        onFocus={(e) => e.currentTarget.select()}
        className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] font-mono"
      />
      <div className="flex flex-wrap items-center gap-2">
        <a
          href={waHref}
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#25D366] text-white text-xs font-semibold hover:brightness-95"
        >
          <ExternalLink className="w-3.5 h-3.5" />
          {ar ? 'افتح واتساب' : 'Open WhatsApp'}
        </a>
        <button onClick={copy} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium hover:bg-white dark:hover:bg-slate-800">
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
          <span>{copied ? (ar ? 'تم النسخ' : 'Copied') : ar ? 'انسخ اللينك' : 'Copy link'}</span>
        </button>
      </div>
    </div>
  );
}

/** The Solution History page: every saved solve, openable, with its share link. */
export function HistoryList({
  items,
  lang,
  courseLabel,
  onOpen,
}: {
  items: HistoryItem[];
  lang: Lang;
  courseLabel: (id: string) => string;
  onOpen: (item: HistoryItem) => void;
}) {
  const ar = lang === 'ar';
  const [openId, setOpenId] = useState<string | null>(null);

  if (items.length === 0) {
    return (
      <p className="text-sm text-slate-500">
        {ar ? 'لسه مفيش مسائل محفوظة. احل مسألة في الحلّال وهتلاقيها هنا.' : 'Nothing saved yet. Solve a problem in the AI Math Solver and it lands here.'}
      </p>
    );
  }

  return (
    <div className="space-y-3">
      {items.map((item) => {
        const open = openId === item.id;
        return (
          <div key={item.id} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
            <div className="p-3.5 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-medium break-words"><MathText text={item.question} /></div>
                <p className="text-xs text-slate-500 mt-0.5">
                  {item.timestamp}
                  {courseLabel(item.courseId) ? ` · ${courseLabel(item.courseId)}` : ''}
                </p>
              </div>
              <button
                onClick={() => setOpenId(open ? null : item.id)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
              >
                {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                <span>{open ? (ar ? 'اقفل' : 'Close') : ar ? 'اعرض الحل' : 'Open solution'}</span>
              </button>
            </div>
            {open && (
              <div className="px-3.5 pb-4 space-y-4 border-t border-slate-200 dark:border-slate-800 pt-4">
                <SolutionBody solution={item.solution} lang={lang} />
                <div className="flex flex-wrap items-center gap-2">
                  <ShareBox solutionId={item.id} question={item.question} lang={lang} />
                  <button
                    onClick={() => onOpen(item)}
                    className="no-print px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    {ar ? 'افتحه في الحلّال' : 'Open in the solver'}
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
