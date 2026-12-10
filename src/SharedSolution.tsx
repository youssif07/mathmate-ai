import React, { useEffect, useState } from 'react';
import { supabase } from './lib/supabase';
import { SolutionBody } from './History';
import { MathText } from './lib/mathText';

/**
 * The page a shared link opens. It works with no account: it reads one solution by its
 * random token, through a server function that returns nothing else, then offers a way in.
 */
export default function SharedSolution({ token }: { token: string }) {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<any>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    let alive = true;
    if (!supabase) {
      setLoading(false);
      setMissing(true);
      return;
    }
    supabase.rpc('shared_solution', { p_token: token }).then(({ data: row, error }) => {
      if (!alive) return;
      setLoading(false);
      if (error || !row) setMissing(true);
      else setData(row);
    });
    return () => {
      alive = false;
    };
  }, [token]);

  const home = `${window.location.origin}${window.location.pathname}`;

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <header className="border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="max-w-3xl mx-auto px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="w-8 h-8 rounded-lg bg-indigo-600 text-white font-bold flex items-center justify-center">∑</span>
            <div>
              <p className="text-sm font-semibold leading-tight">MathMate AI</p>
              <p className="text-[11px] text-slate-500 leading-tight">Professor-Style Math Tutor</p>
            </div>
          </div>
          <a href={home} className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700">
            Solve your own problem
          </a>
        </div>
      </header>

      <main className="max-w-3xl mx-auto px-4 py-6 space-y-4">
        {loading && <p className="text-sm text-slate-500">Loading the shared solution...</p>}

        {!loading && missing && (
          <div className="p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
            <p className="text-sm font-semibold">This link does not point to a solution.</p>
            <p className="text-sm text-slate-500 mt-1">It may have been removed by the student who shared it.</p>
            <a href={home} className="inline-block mt-3 px-4 py-2 rounded-xl bg-indigo-600 text-white text-sm font-semibold">
              Open MathMate AI
            </a>
          </div>
        )}

        {!loading && data && (
          <>
            <div className="p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-indigo-600">Shared solution</p>
              <div className="text-base font-medium mt-1 break-words"><MathText text={data.question} /></div>
              <p className="text-[11px] text-slate-500 mt-1">
                {new Date(data.created_at).toLocaleDateString()} · {data.course_id ? String(data.course_id).toUpperCase() : 'Open Math'}
              </p>
            </div>

            <div className="p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              <SolutionBody solution={data.solution} lang="en" />
            </div>

            <div className="p-5 rounded-2xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/60 dark:bg-indigo-950/30 text-center">
              <p className="text-sm font-semibold">Want your own step-by-step solution?</p>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-1">
                MathMate AI solves in your professor's method and notation. Signing up is free.
              </p>
              <a href={home} className="inline-block mt-3 px-4 py-2 rounded-xl bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700">
                Solve your own problem
              </a>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
