import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, XCircle } from 'lucide-react';
import { supabase } from './lib/supabase';

type Row = {
  id: string;
  student: string;
  university: string;
  course_code: string;
  file_name: string;
  byte_size: number | null;
  status: string;
  quality: any;
  duplicate_reason: string | null;
  questions_found: number | null;
  review_note: string | null;
  created_at: string;
  extracted_chars: number;
};

/**
 * The team's side of student uploads: what is waiting, what the reader found in it, and the only two
 * ways it can end - published into that course's sheets, or rejected with a note the student reads.
 * Nothing a student sends is usable as an exam source until it is published from here.
 */
export default function UploadReview({ lang }: { lang: 'en' | 'ar' }) {
  const ar = lang === 'ar';
  const t = (en: string, arText: string) => (ar ? arText : en);
  const db = supabase as NonNullable<typeof supabase>;

  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [note, setNote] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');
  // Uploads whose course the student typed and which is not a real course yet. Nothing can be
  // published for one of these until the course is added here.
  const [pendingCourse, setPendingCourse] = useState<Record<string, boolean>>({});
  const [courseForm, setCourseForm] = useState<Record<string, { code: string; name: string }>>({});

  const load = useCallback(async () => {
    if (!supabase) return;
    const { data, error } = await db.rpc('staff_uploads');
    if (error) setErr(error.message);
    else setRows((data as Row[]) || []);
    const { data: pending } = await db.rpc('staff_pending_courses');
    const map: Record<string, boolean> = {};
    for (const id of (pending as string[]) || []) map[id] = true;
    setPendingCourse(map);
    setLoading(false);
  }, [db]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (row: Row, publish: boolean) => {
    setBusy(row.id);
    setErr('');
    setMsg('');
    const { error } = publish
      ? await db.rpc('upload_publish', { p_id: row.id })
      : await db.rpc('upload_reject', { p_id: row.id, p_note: (note[row.id] || '').trim() || null });
    if (error) setErr(error.message);
    else {
      setMsg(
        publish
          ? t(`${row.file_name} is published for ${row.course_code}.`, `${row.file_name} اتنشر لمقرر ${row.course_code}.`)
          : t(`${row.file_name} was rejected and the student sees your note.`, `${row.file_name} اترفض، والطالب هيشوف ملاحظتك.`),
      );
      await load();
    }
    setBusy('');
  };

  const approveCourse = async (row: Row) => {
    const form = courseForm[row.id] || { code: row.course_code || '', name: row.course_code || '' };
    setBusy(row.id);
    setErr('');
    setMsg('');
    const { data, error } = await db.rpc('owner_approve_course', {
      p_id: row.id,
      p_code: form.code.trim(),
      p_name: form.name.trim(),
    });
    if (error) setErr(error.message);
    else {
      setMsg(
        t(
          `Course ${String(data)} added. ${row.file_name} can be published for it now.`,
          `المقرر ${String(data)} اتضاف. تقدر تنشر ${row.file_name} عليه دلوقتي.`,
        ),
      );
      await load();
    }
    setBusy('');
  };

  const card = 'rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4';
  const smallBtn = 'inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold disabled:opacity-50';

  return (
    <div className="space-y-4">
      <div className={card}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h1 className="text-lg font-bold">{t('Sheet uploads', 'ملفات مرفوعة')}</h1>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
              {t(
                'A student sheet becomes an exam source only when you publish it here. Rejecting sends your note to the student.',
                'ملف الطالب بيبقى مصدر امتحان بس لما تنشره من هنا. الرفض بيوصل ملاحظتك للطالب.',
              )}
            </p>
          </div>
          <button type="button" onClick={() => void load()} className={smallBtn + ' border border-slate-300 dark:border-slate-700'}>
            <RefreshCw className="w-3.5 h-3.5" />
            {t('Refresh', 'تحديث')}
          </button>
        </div>
      </div>

      {msg && <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 px-4 py-3 text-sm text-emerald-800 dark:text-emerald-200">{msg}</div>}
      {err && <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 px-4 py-3 text-sm text-rose-800 dark:text-rose-200">{err}</div>}
      {loading && (
        <div className="flex items-center gap-2 text-sm text-slate-500 px-1">
          <Loader2 className="w-4 h-4 animate-spin" />
          {t('Loading…', 'بيحمّل…')}
        </div>
      )}
      {!loading && rows.length === 0 && (
        <div className={card}>
          <p className="text-sm text-slate-700 dark:text-slate-200">
            {t('Nothing has been uploaded yet.', 'مفيش ملفات مرفوعة لسه.')}
          </p>
        </div>
      )}

      {rows.map((r) => {
        const q = r.quality || {};
        return (
          <div key={r.id} className={card}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-sm font-semibold break-all">{r.file_name}</span>
              <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">{r.status}</span>
            </div>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {r.student}
              {r.university ? ' · ' + r.university : ''}
              {r.course_code ? ' · ' + r.course_code : ''}
            </p>
            {r.extracted_chars > 0 && (
              <p className="mt-2 text-xs text-slate-600 dark:text-slate-300">
                {t('Read', 'اتقري')}: {q.pages_read ?? '?'}/{q.pages_total ?? '?'} {t('pages', 'صفحة')}
                {' · '}
                {q.questions ?? r.questions_found ?? 0} {t('questions', 'سؤال')}
                {' · '}
                {q.questions_with_answer ?? 0} {t('with an answer', 'بإجابة')}
                {q.pages_unreadable ? ` · ${q.pages_unreadable} ${t('unreadable', 'مش مقروءة')}` : ''}
              </p>
            )}
            {r.duplicate_reason && (
              <p className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 px-2 py-1 text-xs text-amber-800 dark:text-amber-300">
                <AlertTriangle className="w-3.5 h-3.5" />
                {r.duplicate_reason}
              </p>
            )}
            {r.review_note && (
              <p className="mt-2 text-xs text-rose-700 dark:text-rose-300">
                {t('Note sent', 'الملاحظة المرسلة')}: {r.review_note}
              </p>
            )}
            {pendingCourse[r.id] && (
              <div className="mt-3 space-y-2 rounded-xl bg-amber-50 dark:bg-amber-950/40 px-3 py-2.5">
                <p className="text-xs text-amber-900 dark:text-amber-200">
                  {t(
                    'The student typed this course and it is not added yet. Add it here, then publish the file.',
                    'الطالب كتب المقرر ده وهو مش مضاف. ضيفه هنا وبعدها انشر الملف.',
                  )}
                </p>
                <div className="flex gap-2 flex-wrap">
                  <input
                    value={(courseForm[r.id]?.code ?? r.course_code ?? '')}
                    onChange={(e) =>
                      setCourseForm((p) => ({
                        ...p,
                        [r.id]: {
                          code: e.target.value,
                          name: p[r.id]?.name ?? (r.course_code || ''),
                        },
                      }))
                    }
                    placeholder={t('Course code, e.g. MAT 200', 'كود المقرر، مثال MAT 200')}
                    className="flex-1 min-w-[8rem] min-h-11 rounded-xl border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                  />
                  <input
                    value={(courseForm[r.id]?.name ?? r.course_code ?? '')}
                    onChange={(e) =>
                      setCourseForm((p) => ({
                        ...p,
                        [r.id]: {
                          code: p[r.id]?.code ?? (r.course_code || ''),
                          name: e.target.value,
                        },
                      }))
                    }
                    placeholder={t('Course name', 'اسم المقرر')}
                    className="flex-1 min-w-[8rem] min-h-11 rounded-xl border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                  />
                  <button
                    type="button"
                    disabled={busy === r.id}
                    onClick={() => void approveCourse(r)}
                    className={smallBtn + ' bg-amber-600 text-white'}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {t('Add course', 'ضيف المقرر')}
                  </button>
                </div>
              </div>
            )}
            {(r.status === 'review' || r.status === 'pending' || r.status === 'failed') && (
              <div className="mt-3 space-y-2">
                <input
                  value={note[r.id] || ''}
                  onChange={(e) => setNote((p) => ({ ...p, [r.id]: e.target.value }))}
                  placeholder={t('Note to the student (optional)', 'ملاحظة للطالب (اختياري)')}
                  className="w-full min-h-11 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                />
                <div className="flex gap-2 flex-wrap">
                  {r.status === 'review' && !pendingCourse[r.id] && (
                    <button
                      type="button"
                      disabled={busy === r.id}
                      onClick={() => void act(r, true)}
                      className={smallBtn + ' bg-emerald-600 text-white'}
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {t('Publish', 'انشر')}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy === r.id}
                    onClick={() => void act(r, false)}
                    className={smallBtn + ' border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300'}
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    {t('Reject', 'ارفض')}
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
