import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Clock, FileText, Loader2, Upload, XCircle } from 'lucide-react';
import { supabase } from './lib/supabase';

type Course = { id: string; code: string; name: string };
type Row = {
  id: string;
  course_code: string | null;
  file_name: string;
  status: string;
  note: string | null;
  review_note: string | null;
  questions_found: number | null;
  created_at: string;
};

const hex = (buf: ArrayBuffer) =>
  Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

/**
 * A student sends a sheet from his own professor. It is read by the review worker on the router lane
 * and lands in the team's queue; nothing here can publish anything. The course list is only what the
 * page shows: the server checks the course against the student's own university again.
 */
export default function SheetUpload({ lang }: { lang: 'en' | 'ar' }) {
  const ar = lang === 'ar';
  const t = (en: string, arText: string) => (ar ? arText : en);
  const db = supabase as NonNullable<typeof supabase>;
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [courses, setCourses] = useState<Course[]>([]);
  // The student types the course himself: the one he needs is often not in the list yet.
  const [courseText, setCourseText] = useState('');
  // The owner and admins may send a sheet for any university; a student only for his own, and the
  // server checks that again. This state only decides which pickers the form shows.
  const [staff, setStaff] = useState(false);
  const [universities, setUniversities] = useState<{ id: string; name: string }[]>([]);
  const [uniId, setUniId] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  // True while nothing can read a sheet (the reader is off). The page says so instead of
  // letting a file sit in the queue with nothing behind it.
  const [readerOff, setReaderOff] = useState(false);

  const load = useCallback(async () => {
    if (!supabase) return;
    const { data: auth } = await db.auth.getUser();
    const uid = auth?.user?.id;
    if (!uid) return;
    const { data: prof } = await db.from('profiles').select('university_id, role').eq('user_id', uid).maybeSingle();
    const role = String((prof as any)?.role || 'student');
    const isStaff = role === 'owner' || role === 'admin';
    setStaff(isStaff);
    if (isStaff) {
      const { data: unis } = await db.from('universities').select('id, name').order('name');
      setUniversities((unis as { id: string; name: string }[]) || []);
    } else {
      const uni = (prof as any)?.university_id;
      if (uni) {
        setUniId(uni);
        const { data } = await db.from('courses').select('id, code, name').eq('university_id', uni).order('code');
        setCourses((data as Course[]) || []);
      }
    }
    // Only an explicit true means reading is on. A failed or empty answer shows the notice:
    // a student is better told to wait than told a file will be read when we cannot confirm it.
    const { data: ready } = await db.rpc('app_upload_reader');
    setReaderOff(ready !== true);
    const { data: mine } = await db.rpc('my_uploads');
    setRows((mine as Row[]) || []);
  }, [db]);

  // Staff pick the university first, then the course inside it.
  const pickUniversity = async (id: string) => {
    setUniId(id);
    setCourseText('');
    setCourses([]);
    if (!id || !supabase) return;
    const { data } = await db.from('courses').select('id, code, name').eq('university_id', id).order('code');
    setCourses((data as Course[]) || []);
  };

  useEffect(() => {
    void load();
  }, [load]);

  const send = async () => {
    if (!supabase || busy) return;
    setErr('');
    setMsg('');
    const file = fileRef.current?.files?.[0];
    if (!file) {
      setErr(t('Choose a PDF first.', 'اختار ملف PDF الأول.'));
      return;
    }
    const typed = courseText.trim();
    if (typed.length < 2) {
      setErr(t('Type the course name this sheet belongs to.', 'اكتب اسم المقرر اللي الملف بتاعه.'));
      return;
    }
    if (file.type && file.type !== 'application/pdf') {
      setErr(t('Only a PDF can be uploaded.', 'ملفات PDF بس.'));
      return;
    }
    setBusy(true);
    try {
      const buf = await file.arrayBuffer();
      const digest = hex(await crypto.subtle.digest('SHA-256', buf));
      const { data: auth } = await db.auth.getUser();
      const uid = auth?.user?.id || 'anon';
      const path = `uploads/${uid}/${digest.slice(0, 24)}-${Date.now()}.pdf`;
      const up = await db.storage.from('course-files').upload(path, file, {
        contentType: 'application/pdf',
        upsert: false,
      });
      if (up.error) throw new Error(up.error.message);
      // A name already in the list is sent as its id so it maps exactly; anything else goes
      // through as typed text and waits for the team to add the course.
      const hit = courses.find(
        (c) =>
          c.code.trim().toLowerCase() === typed.toLowerCase() ||
          c.name.trim().toLowerCase() === typed.toLowerCase(),
      );
      const { data, error } = await db.rpc('upload_submit', {
        p_course: hit ? hit.id : typed,
        p_path: path,
        p_name: file.name,
        p_bytes: file.size,
        p_sha: digest,
      });
      if (error) {
        await db.storage.from('course-files').remove([path]);
        throw new Error(error.message);
      }
      const res = data as any;
      if (res?.duplicate) {
        // A refused duplicate leaves nothing behind: no pending row, no stray file in the bucket.
        await db.storage.from('course-files').remove([path]);
        setMsg(res.message || t('That file is already in the system.', 'الملف ده موجود بالفعل.'));
      } else if (res?.course_pending) {
        setMsg(
          t(
            'Sent. This course is not in the list yet, so the team adds it first, then reads your file and checks it.',
            'اتبعت. المقرر ده مش في القايمة لسه، فالفريق هيضيفه الأول وبعدها هيقرا ملفك ويراجعه.',
          ),
        );
      } else {
        setMsg(
          readerOff
            ? t(
                'Saved. Reading is off right now, so it stays in the queue and is read as soon as reading is back.',
                'اتحفظ. القراءة مش شغالة دلوقتي، فهيفضل مستني وهيتقري أول ما القراءة ترجع.',
              )
            : t(
                'Sent. The team reads it before it can be used, and you will see its state here.',
                'اتبعت. الفريق بيراجعه قبل ما يتستخدم، وهتشوف حالته هنا.',
              ),
        );
      }
      if (fileRef.current) fileRef.current.value = '';
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const card = 'rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4';
  const chip: Record<string, { label: [string, string]; cls: string }> = {
    pending: { label: ['Waiting its turn', 'مستني دوره'], cls: 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300' },
    reading: { label: ['Being read', 'بيتقري'], cls: 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300' },
    review: { label: ['With the team', 'مع الفريق'], cls: 'bg-indigo-100 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300' },
    published: { label: ['Published', 'اتنشر'], cls: 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300' },
    rejected: { label: ['Not accepted', 'مترفض'], cls: 'bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300' },
    failed: { label: ['Could not be read', 'مقدرناش نقراه'], cls: 'bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300' },
  };

  return (
    <div className="space-y-4">
      <div className={card}>
        <h2 className="text-base font-bold flex items-center gap-2">
          <Upload className="w-4 h-4 text-indigo-600" />
          {t('Send a sheet from your professor', 'ابعت شيت من دكتورك')}
        </h2>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
          {t(
            'A PDF only. The team reads it first, so it cannot reach an exam before it is checked.',
            'ملف PDF بس. الفريق بيراجعه الأول، فمش بيوصل لأي امتحان قبل ما يتأكد.',
          )}
        </p>
        {readerOff && (
          <p className="mt-2 rounded-xl bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-sm text-amber-900 dark:text-amber-200">
            {t(
              'Uploads are not working right now, try again in a little while. You can still send the file: it is kept and read as soon as reading is back.',
              'الرفع مش شغال دلوقتي، جرّب تاني بعد شوية. تقدر تبعت الملف برضه: هيتحفظ وهيتقري أول ما القراءة ترجع.',
            )}
          </p>
        )}
        <div className="mt-3 space-y-3">
          {staff && (
            <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300">
              {t('University', 'الجامعة')}
              <select
                value={uniId}
                onChange={(e) => void pickUniversity(e.target.value)}
                className="mt-1 w-full min-h-11 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
              >
                <option value="">{t('Pick a university', 'اختار جامعة')}</option>
                {universities.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300">
            {t('Course', 'المقرر')}
            <input
              type="text"
              value={courseText}
              onChange={(e) => setCourseText(e.target.value)}
              list="sheet-course-options"
              maxLength={80}
              placeholder={t('Type the course name, e.g. MAT 200', 'اكتب اسم المقرر، مثال MAT 200')}
              className="mt-1 w-full min-h-11 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
            />
            <datalist id="sheet-course-options">
              {courses.map((c) => (
                <option key={c.id} value={c.code}>
                  {c.code} — {c.name}
                </option>
              ))}
            </datalist>
            <span className="mt-1 block text-[11px] font-normal text-slate-500 dark:text-slate-400">
              {t(
                'Not in the list? Type it anyway, the team adds it before your file is used.',
                'مش في القايمة؟ اكتبه عادي، الفريق هيضيفه قبل ما ملفك يتستخدم.',
              )}
            </span>
          </label>
          <input
            ref={fileRef}
            type="file"
            accept="application/pdf,.pdf"
            className="block w-full text-sm text-slate-600 dark:text-slate-300 file:mr-3 file:rounded-lg file:border-0 file:bg-indigo-600 file:px-4 file:py-2.5 file:text-sm file:font-semibold file:text-white"
          />
          <button
            type="button"
            onClick={() => void send()}
            disabled={busy}
            className="w-full min-h-11 inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-3 text-sm font-semibold text-white disabled:opacity-60"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
            {busy ? t('Sending…', 'بيتبعت…') : t('Send it for review', 'ابعته للمراجعة')}
          </button>
          {msg && (
            <p className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2 text-sm text-emerald-800 dark:text-emerald-200">{msg}</p>
          )}
          {err && (
            <p className="rounded-xl bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-sm text-rose-800 dark:text-rose-200">{err}</p>
          )}
        </div>
      </div>

      {rows.length > 0 && (
        <div className={card}>
          <h3 className="text-sm font-bold flex items-center gap-2">
            <FileText className="w-4 h-4 text-slate-500" />
            {t('Your uploads', 'ملفاتك')}
          </h3>
          <div className="mt-3 space-y-2">
            {rows.map((r) => {
              const c = chip[r.status] || chip.pending;
              return (
                <div key={r.id} className="rounded-xl border border-slate-200 dark:border-slate-800 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-sm font-semibold break-all">{r.file_name}</span>
                    <span className={'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold ' + c.cls}>
                      {r.status === 'published' ? (
                        <CheckCircle2 className="w-3 h-3" />
                      ) : r.status === 'rejected' || r.status === 'failed' ? (
                        <XCircle className="w-3 h-3" />
                      ) : (
                        <Clock className="w-3 h-3" />
                      )}
                      {t(c.label[0], c.label[1])}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    {r.course_code || ''}
                    {r.questions_found ? ' · ' + r.questions_found + ' ' + t('questions', 'سؤال') : ''}
                    {r.note ? ' · ' + r.note : ''}
                  </p>
                  {r.review_note && (
                    <p className="mt-1 text-xs text-rose-700 dark:text-rose-300">
                      {t('Team note', 'ملاحظة الفريق')}: {r.review_note}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
