import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Clock, Loader2, CheckCircle2, XCircle, ArrowRight, GraduationCap } from 'lucide-react';
import { supabase, invokeSolve, SESSION_EXPIRED_MESSAGE } from './lib/supabase';

type Course = { id: string; code: string; name: string };
type Question = { n: number; question: string; options?: string[] };
type Paper = { attemptId: string; courseId: string; expiresAt: string; questions: Question[]; cost?: number; balance?: number; resumed?: boolean };
type Result = { n: number; correct: boolean; feedback: string; topic: string; topicAr?: string };
type Grade = { score: number; total: number; results: Result[] };

const storeKey = (attemptId: string) => 'mathmate.exam.' + attemptId;

// An exam start is written server-side and can take a few attempts, but it must never leave the
// student on a spinner: after this long the request is abandoned, nothing has been charged, and the
// start button comes back. The server caps its own work below this, so normally its answer lands
// first; a paper that is created after the client gives up is resumable, not lost.
const EXAM_START_TIMEOUT_MS = 65000;
const EXAM_START_TIMEOUT_MARKER = 'exam_start_timeout';

/**
 * Practice exam: five multiple-choice questions written from that course's own professor sheets,
 * thirty minutes, graded on the server by comparing the chosen option. A paper costs five solves,
 * charged when it is created; the balance is the only limit on how often it can be taken. The
 * countdown is drawn from the server's expiry time, never from a local start, so refreshing the
 * page cannot buy extra minutes.
 */
export default function Exam({ lang }: { lang: 'en' | 'ar' }) {
  const ar = lang === 'ar';
  const db = supabase as NonNullable<typeof supabase>;
  const t = (en: string, arText: string) => (ar ? arText : en);

  const [courses, setCourses] = useState<Course[]>([]);
  const [courseId, setCourseId] = useState('');
  const [paper, setPaper] = useState<Paper | null>(null);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [grade, setGrade] = useState<Grade | null>(null);
  const [phase, setPhase] = useState<'pick' | 'writing' | 'taking' | 'grading' | 'done'>('pick');
  const [error, setError] = useState('');
  // The server answers in English. These are the sentences a student can actually hit, said in Arabic.
  const arError = (message: string) => {
    if (/need \d+ more solve/i.test(message)) return 'رصيدك مش كفاية لامتحان. الامتحان بيكلّف ٥ حلول، ورصيدك بيتجدد كل يوم.';
    if (/no indexed sheets/i.test(message)) return 'الكورس ده لسه مفيش شيتات مفهرسة له، فمش ممكن نعمل منه امتحان.';
    if (/could not be written/i.test(message)) return 'مقدرناش نجهّز الأسئلة دلوقتي. جرّب تاني بعد شوية.';
    if (/session expired|sign in/i.test(message)) return 'انتهت جلستك. سجّل الدخول تاني.';
    if (/not ready to grade|did not come back|did not come/i.test(message)) return 'التصحيح مجاش. إجاباتك محفوظة، جرّب تسلّم تاني.';
    if (/pick a course/i.test(message)) return 'اختار الكورس الأول.';
    return message;
  };
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(Date.now());
  const submitting = useRef(false);

  useEffect(() => {
    if (!supabase) return;
    (async () => {
      const { data } = await db.from('courses').select('id, code, name').order('code', { ascending: true });
      const list = ((data || []) as Course[]) ?? [];
      setCourses(list);
      setCourseId((prev) => prev || list[0]?.id || '');
    })();
  }, [db]);

  // One tick a second while a paper is open; the number shown is always server expiry minus now.
  useEffect(() => {
    if (phase !== 'taking') return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [phase]);

  const remaining = paper ? Math.max(0, Math.floor((Date.parse(paper.expiresAt) - now) / 1000)) : 0;
  const clock = useMemo(() => {
    const m = Math.floor(remaining / 60);
    const s = remaining % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }, [remaining]);

  const saveAnswers = useCallback((attemptId: string, next: Record<number, string>) => {
    try {
      window.localStorage.setItem(storeKey(attemptId), JSON.stringify(next));
    } catch (_e) {
      // a full storage quota only costs the restore after a refresh, never the exam itself
    }
  }, []);

  const start = async () => {
    setError('');
    setNotice('');
    setGrade(null);
    setPhase('writing');
    try {
      const pending = invokeSolve({ mode: 'exam_paper', courseId, lang: ar ? 'ar' : 'en' });
      let startTimer: number | undefined;
      const capped = new Promise<never>((_, reject) => {
        startTimer = window.setTimeout(() => reject(new Error(EXAM_START_TIMEOUT_MARKER)), EXAM_START_TIMEOUT_MS);
      });
      let body: any;
      try {
        body = await Promise.race([pending, capped]);
      } finally {
        window.clearTimeout(startTimer);
      }
      // A refusal ("you already had an exam in this course today") comes back as a normal answer
      // with an error sentence in it, not as a failed request, so it has to be read here.
      if (body && body.error) throw new Error(String(body.error));
      const p = body as Paper;
      if (!p || !p.attemptId || !Array.isArray(p.questions)) throw new Error(t('The exam did not come back. Try again.', 'الامتحان مجاش. جرّب تاني.'));
      setPaper(p);
      let restored: Record<number, string> = {};
      try {
        restored = JSON.parse(window.localStorage.getItem(storeKey(p.attemptId)) || '{}');
      } catch (_e) {
        restored = {};
      }
      setAnswers(restored);
      setNow(Date.now());
      setPhase('taking');
      if (p.resumed) setNotice(t('You had a paper running, so we put you back in it.', 'كان عندك امتحان شغال، رجّعناك له.'));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(
        message === EXAM_START_TIMEOUT_MARKER
          ? t(
              'The exam took too long to start, so we stopped waiting. Nothing was charged. Tap Start the exam again.',
              'الامتحان اتأخر في البداية فوقفنا الانتظار. محصلش أي خصم. دوس ابدأ الامتحان تاني.',
            )
          : message === SESSION_EXPIRED_MESSAGE
            ? t('Your session expired. Sign in again.', 'انتهت جلستك. سجّل الدخول تاني.')
            : ar ? arError(message) : message,
      );
      setPhase('pick');
    }
  };

  const submit = useCallback(async () => {
    if (!paper || submitting.current) return;
    submitting.current = true;
    setPhase('grading');
    setError('');
    try {
      // A multiple-choice answer is the index of the chosen option; a paper from before the switch
      // still sends its typed answer.
      const list = paper.questions.map((q) => {
        const picked = answers[q.n];
        const mcq = Array.isArray(q.options) && q.options.length > 0;
        return mcq
          ? { n: q.n, choice: picked === undefined || picked === '' ? -1 : Number(picked) }
          : { n: q.n, answer: (picked || '').trim() };
      });
      const { error: subErr } = await db.rpc('exam_submit', { p_id: paper.attemptId, p_answers: list });
      if (subErr) throw new Error(subErr.message);
      const body = await invokeSolve({ mode: 'exam_grade', attemptId: paper.attemptId, lang: ar ? 'ar' : 'en' });
      if (body && body.error) throw new Error(String(body.error));
      setGrade(body as Grade);
      setPhase('done');
      try {
        window.localStorage.removeItem(storeKey(paper.attemptId));
      } catch (_e) {
        // nothing to clean
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(ar ? arError(message) : message);
      setPhase('taking');
    } finally {
      submitting.current = false;
    }
  }, [answers, db, paper, t]);

  // Running out of time submits what is written instead of throwing the paper away.
  useEffect(() => {
    if (phase === 'taking' && paper && remaining === 0) void submit();
  }, [phase, paper, remaining, submit]);

  const card = 'rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-6';
  const label = 'block text-sm font-semibold mb-2';
  const input =
    'w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500';

  return (
    <div className="space-y-4 max-w-3xl">
      <div className={card}>
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-600 text-white flex items-center justify-center">
            <GraduationCap className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-lg font-bold">{t('Practice Exam', 'امتحان تدريبي')}</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {t(
                '5 multiple-choice questions from your professor sheets, 30 minutes, graded on the spot. A paper costs 5 solves from your balance, and you can take as many as your balance allows.',
                '٥ أسئلة اختيار من متعدد من شيتات الدكتور، ٣٠ دقيقة، وتصحيح فوري. الامتحان بيكلّف ٥ حلول من رصيدك، وتقدر تمتحن قد ما رصيدك يسمح.',
              )}
            </p>
          </div>
        </div>
      </div>

      {phase === 'pick' && (
        <div className={card}>
          <label className={label} htmlFor="exam-course">
            {t('Which course?', 'أنهي كورس؟')}
          </label>
          <select
            id="exam-course"
            className={input}
            value={courseId}
            onChange={(e) => setCourseId(e.target.value)}
          >
            {courses.map((c) => (
              <option key={c.id} value={c.id}>
                {c.code} — {c.name}
              </option>
            ))}
          </select>
          <button
            onClick={() => void start()}
            disabled={!courseId}
            className="mt-4 w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
          >
            {t('Start the exam', 'ابدأ الامتحان')}
            <ArrowRight className="w-4 h-4 rtl:rotate-180" />
          </button>
        </div>
      )}

      {phase === 'writing' && (
        <div className={card + ' flex items-center gap-3 text-sm text-slate-600 dark:text-slate-300'}>
          <Loader2 className="w-4 h-4 animate-spin" />
          {t('Writing the paper from your course sheets…', 'بنجهّز الأسئلة من شيتات الكورس…')}
        </div>
      )}

      {notice && phase === 'taking' && (
        <div className="rounded-xl bg-amber-50 dark:bg-amber-950/40 px-4 py-3 text-sm text-amber-800 dark:text-amber-200">
          {notice}
        </div>
      )}

      {(phase === 'taking' || phase === 'grading') && paper && (
        <div className="space-y-4">
          <div className={card + ' flex items-center justify-between sticky top-2 z-10'}>
            <div className="text-sm font-semibold">
              {t('Time left', 'الوقت الباقي')}
              <span className={'ms-2 tabular-nums ' + (remaining < 300 ? 'text-rose-600' : 'text-indigo-600 dark:text-indigo-400')}>
                {clock}
              </span>
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1">
              <Clock className="w-3.5 h-3.5" />
              {t('Auto-submits at zero', 'بيتسلّم لوحده عند الصفر')}
            </div>
          </div>

          {paper.questions.map((q) => (
            <div key={q.n} className={card}>
              <p className="text-sm font-semibold mb-1">
                {t('Question', 'سؤال')} {q.n}
              </p>
              <p className="text-sm whitespace-pre-wrap mb-3 text-slate-700 dark:text-slate-200">{q.question}</p>
              {Array.isArray(q.options) && q.options.length > 0 ? (
                <div className="space-y-2">
                  {q.options.map((opt, i) => {
                    const chosen = answers[q.n] === String(i);
                    return (
                      <button
                        key={i}
                        type="button"
                        disabled={phase === 'grading'}
                        onClick={() => {
                          const next = { ...answers, [q.n]: String(i) };
                          setAnswers(next);
                          saveAnswers(paper.attemptId, next);
                        }}
                        className={
                          'w-full flex items-start gap-2 rounded-xl border px-3 py-2 text-start text-sm ' +
                          (chosen
                            ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-900 dark:text-indigo-100'
                            : 'border-slate-300 dark:border-slate-700')
                        }
                      >
                        <span className="font-semibold">{['A', 'B', 'C', 'D'][i]}</span>
                        <span className="whitespace-pre-wrap">{opt}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <textarea
                  rows={3}
                  className={input}
                  placeholder={t('Type your answer here', 'اكتب إجابتك هنا')}
                  value={answers[q.n] || ''}
                  disabled={phase === 'grading'}
                  onChange={(e) => {
                    const next = { ...answers, [q.n]: e.target.value };
                    setAnswers(next);
                    saveAnswers(paper.attemptId, next);
                  }}
                />
              )}
            </div>
          ))}

          <button
            onClick={() => void submit()}
            disabled={phase === 'grading'}
            className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 py-3 text-sm font-semibold text-white disabled:opacity-60"
          >
            {phase === 'grading' ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                {t('Grading your answers…', 'بنصحّح إجاباتك…')}
              </>
            ) : (
              t('Submit the exam', 'سلّم الامتحان')
            )}
          </button>
        </div>
      )}

      {phase === 'done' && grade && (
        <div className="space-y-4">
          <div className={card}>
            <p className="text-sm text-slate-500 dark:text-slate-400">{t('Your score', 'نتيجتك')}</p>
            {/* In Arabic the page reads right to left, which flips "1 / 10" into "10 / 1": the score keeps its own direction. */}
            <p className="text-3xl font-bold mt-1" dir="ltr">
              <span dir="ltr">
                {grade.score} / {grade.total}
              </span>
            </p>
            <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
              {t(
                'Saved in your account. The topics you missed feed your weak-topics report.',
                'محفوظة في حسابك. المواضيع اللي غلطت فيها بتدخل تقرير نقاط الضعف.',
              )}
            </p>
          </div>
          {grade.results.map((r) => (
            <div key={r.n} className={card}>
              <div className="flex items-center gap-2 mb-1">
                {r.correct ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                ) : (
                  <XCircle className="w-4 h-4 text-rose-600" />
                )}
                <span className="text-sm font-semibold">
                  {t('Question', 'سؤال')} {r.n}
                </span>
                <span className="text-xs rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-slate-600 dark:text-slate-300">
                  {ar && r.topicAr ? r.topicAr : r.topic}
                </span>
              </div>
              <p className="text-sm text-slate-700 dark:text-slate-200">{r.feedback}</p>
            </div>
          ))}
          <button
            onClick={() => {
              setPhase('pick');
              setPaper(null);
              setGrade(null);
              setAnswers({});
            }}
            className="w-full rounded-xl border border-slate-300 dark:border-slate-700 px-5 py-3 text-sm font-semibold"
          >
            {t('Back to the exam page', 'رجوع لصفحة الامتحان')}
          </button>
        </div>
      )}

      {error && (
        <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 px-4 py-3 text-sm text-rose-800 dark:text-rose-200">
          {error}
        </div>
      )}
    </div>
  );
}
