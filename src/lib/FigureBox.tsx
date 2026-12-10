import { useEffect, useState } from 'react';
import { supabase } from './supabase';

/**
 * The drawing a question depends on, when its sheet had one.
 *
 * The figure is a private file in the course bucket, so it is shown through a short-lived signed URL
 * and never through a public link. It is capped so a tall drawing can never push the question text off
 * the screen, and it holds its own space while it loads so the card does not jump. A question with no
 * figure still gets a quiet placeholder, so a missing drawing is visible rather than silent.
 */
export function FigureBox({ path, ar }: { path?: string | null; ar: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setUrl(null);
    setFailed(false);
    if (!path) return;
    if (!supabase) {
      setFailed(true);
      return;
    }
    supabase.storage
      .from('course-files')
      .createSignedUrl(path, 900)
      .then(({ data, error }) => {
        if (!live) return;
        if (error || !data?.signedUrl) setFailed(true);
        else setUrl(data.signedUrl);
      });
    return () => {
      live = false;
    };
  }, [path]);
  if (!path) {
    return (
      <div className="mb-3 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 px-3 py-2 text-xs text-slate-500 dark:text-slate-400">
        {ar ? 'السؤال ده مش معتمد على شكل.' : 'No figure for this question.'}
      </div>
    );
  }
  return (
    <div className="mb-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-2 py-2">
      {url ? (
        <img
          src={url}
          alt={ar ? 'شكل السؤال' : 'Figure for this question'}
          className="block mx-auto max-h-56 w-auto max-w-full object-contain"
        />
      ) : (
        <div className="h-24 flex items-center justify-center text-xs text-slate-500 dark:text-slate-400">
          {failed
            ? ar
              ? 'الشكل مش راضي يتحمّل.'
              : 'The figure could not be loaded.'
            : ar
              ? 'بيتحمّل الشكل…'
              : 'Loading the figure…'}
        </div>
      )}
    </div>
  );
}

export default FigureBox;
