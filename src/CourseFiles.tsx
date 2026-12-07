import { useEffect, useState } from 'react';
import { Download, FileText } from 'lucide-react';
import { supabase } from './lib/supabase';

type SheetRow = {
  id: string;
  course_id: string;
  title: string;
  file_name: string | null;
  file_path: string | null;
  mime_type: string | null;
  byte_size: number | null;
  has_text: boolean;
};

const kb = (bytes: number) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`);

// The files for one course, as the student sees them. The server decides who may list and who may
// download: sheets_documents() refuses anyone without Sheets access, and the bucket policy refuses
// them a signed link too, so this component only renders what the server already allowed.
export default function CourseFiles({ courseId, onCount, lang = 'en' }: { courseId: string; onCount?: (n: number) => void; lang?: string }) {
  const ar = lang === 'ar';
  const t = (en: string, arText: string) => (ar ? arText : en);
  const [rows, setRows] = useState<SheetRow[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'denied' | 'empty'>('loading');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const run = async () => {
      if (!supabase) {
        if (alive) setState('denied');
        if (onCount) onCount(0);
        return;
      }
      const { data, error } = await supabase.rpc('sheets_documents', { p_course: courseId });
      if (!alive) return;
      if (error) {
        setState('denied');
        if (onCount) onCount(0);
        return;
      }
      const list = (data || []) as SheetRow[];
      setRows(list);
      setState(list.length ? 'ready' : 'empty');
      if (onCount) onCount(list.length);
    };
    void run();
    return () => {
      alive = false;
    };
  }, [courseId, onCount]);

  const download = async (row: SheetRow) => {
    if (!supabase) return;
    setErr(null);
    setBusy(row.id);
    const { data, error } = await supabase.storage
      .from('course-files')
      .createSignedUrl(row.file_path || '', 120, { download: row.file_name || row.title });
    if (error || !data?.signedUrl) {
      setErr(error?.message || 'The download link could not be made.');
      setBusy(null);
      return;
    }
    window.open(data.signedUrl, '_blank');
    setBusy(null);
  };

  if (state === 'loading') return <p className="text-[11px] text-slate-500 mt-2">{t('Loading files...', 'جارٍ تحميل الملفات...')}</p>;
  if (state === 'denied') return <p className="text-[11px] text-slate-500 mt-2">{t('Sign in to use this feature.', 'سجّل الدخول لاستخدام هذه الميزة.')}</p>;
  if (state === 'empty') return <p className="text-[11px] text-slate-500 mt-2">{t('No files for this course yet.', 'لا توجد ملفات لهذا المقرر بعد.')}</p>;

  return (
    <div className="mt-3 border-t border-slate-200 dark:border-slate-800 pt-2 space-y-1 max-h-56 overflow-y-auto">
      {err && <p className="text-[11px] text-rose-600">{err}</p>}
      {rows.map((r) => (
        <div key={r.id} className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-[11px] text-slate-700 dark:text-slate-300 truncate" title={r.file_name || r.title}>
            <FileText className="w-3 h-3 shrink-0 text-slate-400" />
            <span className="truncate">{r.file_name || r.title}</span>
            {r.byte_size ? <span className="text-slate-400 shrink-0">({kb(Number(r.byte_size))})</span> : null}
          </span>
          <button
            onClick={() => void download(r)}
            disabled={busy === r.id}
            className="shrink-0 px-2 py-1 rounded border border-indigo-300 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 text-[11px] font-semibold flex items-center gap-1 disabled:opacity-50"
          >
            <Download className="w-3 h-3" /> {busy === r.id ? t('Preparing', 'جارٍ التجهيز') : t('Download', 'تحميل')}
          </button>
        </div>
      ))}
    </div>
  );
}
