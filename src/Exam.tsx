import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Clock, Loader2, CheckCircle2, XCircle, ArrowRight, GraduationCap, ChevronDown, ChevronUp } from 'lucide-react';
import { MathText } from './lib/mathText';
import { supabase, invokeSolve, SESSION_EXPIRED_MESSAGE } from './lib/supabase';
import PracticePassCard from './PracticePassCard';
import { FigureBox } from './lib/FigureBox';

type Course = { id: string; code: string; name: string; universityId?: string | null };
type Question = { n: number; question: string; options?: string[]; figure?: string | null };
type Paper = { attemptId: string; courseId: string; expiresAt: string; questions: Question[]; cost?: number; balance?: number; resumed?: boolean };
type Step = { text: string; math?: string };
type Solution = { intro?: string; steps?: Step[]; closing?: string; closingMath?: string };
// After submission the server also returns what was picked, the option that was marked, and the
// worked solution that produced it. Before submission the paper carries none of this.
type Result = {
  n: number;
  correct: boolean;
  feedback: string;
  topic: string;
  topicAr?: string;
  picked?: number;
  correctIndex?: number;
  correctOption?: string;
  solution?: Solution | null;
  solutionSource?: string;
};
type Grade = { score: number; total: number; results: Result[] };

type Source = 'courses' | 'history' | 'custom';
type Level = 'easy' | 'medium' | 'hard' | 'mixed';


const LEVELS: { key: Level; en: string; ar: string }[] = [
  { key: 'easy', en: 'Easy', ar: 'سهل' },
  { key: 'medium', en: 'Medium', ar: 'متوسط' },
  { key: 'hard', en: 'Hard', ar: 'صعب' },
  { key: 'mixed', en: 'Mixed', ar: 'منوّع' },
];

// The input box is a convenience; the server clamps the same way and owns the real cap.
const clampCount = (raw: string, max: number) => {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(max, n);
};

const storeKey = (attemptId: string) => 'mathmate.exam.' + attemptId;

// An exam start is written server-side and can take a few attempts, but it must never leave the
// student on a spinner: after this long the request is abandoned, nothing has been charged, and the
// start button comes back. The server caps its own work below this, so normally its answer lands
// first; a paper that is created after the client gives up is resumable, not lost.
const EXAM_START_TIMEOUT_MS = 150000;
const EXAM_START_TIMEOUT_MARKER = 'exam_start_timeout';

/**
 * Practice exam: the student picks where the questions come from (their own university's courses, the
 * questions they already solved, or a description they type), how many questions, and one of four
 * difficulty levels. The paper is graded on the server by comparing the chosen option. A paper costs
 * one solve per question, charged when it is created; the balance is the only limit on how often it
 * can be taken. The countdown is drawn from the server's expiry time, never from a local start, so
 * refreshing the page cannot buy extra minutes.
 */
export default function Exam({ lang, onSignIn }: { lang: 'en' | 'ar'; onSignIn?: () => void }) {
  const ar = lang === 'ar';
  const db = supabase as NonNullable<typeof supabase>;
  const t = (en: string, arText: string) => (ar ? arText : en);

  const [courses, setCourses] = useState<Course[]>([]);
  const [courseId, setCourseId] = useState('');
  const [source, setSource] = useState<Source>('courses');
  const [countInput, setCountInput] = useState('5');
  const [level, setLevel] = useState<Level>('mixed');
  const [customText, setCustomText] = useState('');
  const [historyCount, setHistoryCount] = useState<number | null>(null);
  // Whether anybody is signed in. A visitor on the free trial can open this page, and none of the
  // questions it asks the server are theirs to ask.
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [myUniName, setMyUniName] = useState('');
  // Set when the student has asked for their university and nobody has approved them yet. Without it
  // the page told a student who had just picked a university to go and pick one.
  const [pendingUni, setPendingUni] = useState('');
  const [paper, setPaper] = useState<Paper | null>(null);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [grade, setGrade] = useState<Grade | null>(null);
  // One reveal per question, closed until the student taps it, and closed again on a new paper.
  const [revealed, setRevealed] = useState<Record<number, boolean>>({});
  const [phase, setPhase] = useState<'pick' | 'writing' | 'taking' | 'grading' | 'done' | 'voided'>('pick');
  // A paper is one long request, so the spinner sits still for a minute or two when the site is busy. After fifteen seconds
  // the page says so, rather than looking dead while it waits.
  const [slowWrite, setSlowWrite] = useState(false);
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
  const [passLive, setPassLive] = useState(false);
  const submitting = useRef(false);
  // The exam lock. Owner, admin and professor accounts keep their exam when they open other tabs.
  const [role, setRole] = useState('');
  const [voided, setVoided] = useState<{ kind: string; at: string } | null>(null);
  const [fsNeeded, setFsNeeded] = useState(false);
  const [fsUnsupported, setFsUnsupported] = useState(false);
  const voiding = useRef(false);
  const exempt = ['owner', 'admin', 'professor'].includes(role);
  // The rules open first, and only the button inside them starts the attempt.
  const [rulesOpen, setRulesOpen] = useState(false);
  const [rulesAr, setRulesAr] = useState(ar);

  useEffect(() => {
    if (phase !== 'writing') {
      setSlowWrite(false);
      return;
    }
    const id = window.setTimeout(() => setSlowWrite(true), 15000);
    return () => window.clearTimeout(id);
  }, [phase]);

  useEffect(() => {
    if (!supabase) {
      setSignedIn(false);
      return;
    }
    (async () => {
      // Ask the session first, and make no request at all without one: a trial visitor has no profile,
      // no courses and no history, so asking would only earn a refusal from the database.
      const { data: sessData } = await supabase.auth.getSession();
      const hasSession = Boolean(sessData?.session);
      setSignedIn(hasSession);
      if (!hasSession) return;
      const [courseRes, meRes] = await Promise.all([
        db.from('courses').select('id, code, name, university_id').order('code', { ascending: true }),
        db.from('profiles').select('role, university_id').maybeSingle(),
      ]);
      const me = (meRes.data || null) as { role?: string; university_id?: string | null } | null;
      const myRole = String(me?.role || '').toLowerCase();
      setRole(myRole);
      const staff = ['owner', 'admin', 'professor'].includes(myRole);
      const myUni = me?.university_id || null;
      const all = ((courseRes.data || []) as any[]).map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        universityId: r.university_id ?? null,
      }));
      // A student is offered the courses of their own university and nobody else's; staff see every
      // course, because they build the content for all of them.
      const list = staff ? all : all.filter((c) => myUni && c.universityId === myUni);
      setCourses(list);
      setCourseId((prev) => (list.some((c) => c.id === prev) ? prev : list[0]?.id || ''));
      if (myUni) {
        const u = await db.rpc('my_university');
        if (!u.error) setMyUniName(String(((u.data || []) as any[])[0]?.name || ''));
      } else if (!staff) {
        const a = await db.rpc('my_access_request');
        const req = ((a.data || []) as any[])[0];
        setPendingUni(req && String(req.status) === 'pending' ? String(req.university_name || '') : '');
      }
      // How many questions this student has actually solved, so the history source can say what it can
      // honestly offer instead of building an empty exam.
      const h = await db.from('solve_history').select('id', { count: 'exact', head: true });
      if (!h.error) setHistoryCount(h.count ?? 0);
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

  const historyReady = historyCount !== null && historyCount > 0;
  // A source that cannot honestly produce a paper is offered greyed out with the reason, never as an
  // empty exam.
  const sourceOptions: {
    key: Source;
    en: string;
    ar: string;
    hintEn: string;
    hintAr: string;
    disabled: boolean;
  }[] = [
    {
      key: 'courses',
      en: 'My university courses',
      ar: 'كورسات جامعتي',
      hintEn: courses.length
        ? 'Questions from your own professor sheets'
        : pendingUni
          ? `Your ${pendingUni} access request is waiting for approval`
          : myUniName
            ? 'Your university has no indexed sheets yet'
            : 'Set your university to see its courses',
      hintAr: courses.length
        ? 'أسئلة من شيتات الدكتور بتاعتك'
        : pendingUni
          ? `طلبك لجامعة ${pendingUni} مستني موافقة المشرف`
          : myUniName
            ? 'جامعتك لسه مفيش لها شيتات مفهرسة'
            : 'حدّد جامعتك عشان تشوف كورساتها',
      disabled: courses.length === 0,
    },
    {
      key: 'history',
      en: 'My solved questions',
      ar: 'أسئلتي اللي حلّيتها',
      hintEn:
        signedIn === false
          ? 'Sign in to build a paper from your solved questions'
          : historyCount === null
            ? 'Checking your history…'
            : historyCount > 0
              ? `Built from the ${historyCount} question${historyCount === 1 ? '' : 's'} you already solved`
              : 'You have not solved any question yet, so there is nothing to build from',
      hintAr:
        signedIn === false
          ? 'سجّل الدخول عشان تبني امتحان من أسئلتك اللي حلّيتها'
          : historyCount === null
            ? 'بنتشيّك على تاريخك…'
            : historyCount > 0
              ? `من ${historyCount} سؤال حليتهم قبل كده`
              : 'لسه محلّتش أي سؤال، فمفيش حاجة نبني منها',
      disabled: !historyReady,
    },
    {
      key: 'custom',
      en: 'Describe the exam',
      ar: 'اوصف الامتحان',
      hintEn: 'Type what you want to be examined on',
      hintAr: 'اكتب عايز تمتحن في إيه',
      disabled: false,
    },
  ];
  const activeSource: Source =
    sourceOptions.find((o) => o.key === source && !o.disabled)?.key ||
    sourceOptions.find((o) => !o.disabled)?.key ||
    'custom';
  const maxCount = activeSource === 'history' && historyCount !== null ? Math.min(20, Math.max(1, historyCount)) : 20;
  const count = clampCount(countInput, maxCount);
  const examMinutes = Math.min(120, Math.max(30, count * 5));
  const customReady = customText.trim().length >= 10;
  const canStart = activeSource === 'courses' ? Boolean(courseId) : activeSource === 'custom' ? customReady : true;

  // The lock ends the attempt on the server the moment the page sees the student leave, so closing the
  // tab on the way out still leaves a voided attempt behind instead of an open one.
  const voidNow = useCallback(
    async (kind: string) => {
      if (!paper || voiding.current) return;
      voiding.current = true;
      try {
        const { data, error } = await db.rpc('exam_void', { p_id: paper.attemptId, p_kind: kind });
        if (error) throw new Error(error.message);
        if (String(data) === 'exempt') return;
        setVoided({ kind, at: new Date().toISOString() });
        setPhase('voided');
        try {
          if (document.fullscreenElement) await document.exitFullscreen();
        } catch (_e) {
          // the page may already be gone
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [db, paper],
  );

  const enterFullscreen = useCallback(async () => {
    const el = document.documentElement as HTMLElement & { requestFullscreen?: () => Promise<void> };
    if (typeof el.requestFullscreen !== 'function') {
      setFsUnsupported(true);
      return;
    }
    try {
      await el.requestFullscreen();
      setFsNeeded(false);
    } catch (_e) {
      setFsNeeded(true);
    }
  }, []);

  const lockLive = phase === 'taking' && !!paper && !exempt;
  useEffect(() => {
    if (!lockLive) return;
    const onVisibility = () => {
      if (document.hidden) void voidNow('tab_hidden');
    };
    const onBlur = () => {
      void voidNow('window_blur');
    };
    const onFullscreen = () => {
      if (!document.fullscreenElement) void voidNow('fullscreen_exit');
    };
    const onPageHide = () => {
      void voidNow('page_leave');
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    document.addEventListener('fullscreenchange', onFullscreen);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('fullscreenchange', onFullscreen);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [lockLive, voidNow]);

  const start = async () => {
    setError('');
    setNotice('');
    setGrade(null);
    setVoided(null);
    setPhase('writing');
    // Ask for the whole screen while the click is still a fresh gesture; the lock needs it.
    if (!exempt) await enterFullscreen();
    try {
      const reqBody: any = { mode: 'exam_paper', lang: ar ? 'ar' : 'en', source: activeSource, count, difficulty: level };
      if (activeSource === 'courses') reqBody.courseId = courseId;
      if (activeSource === 'custom') reqBody.prompt = customText.trim();
      const pending = invokeSolve(reqBody);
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
        if (document.fullscreenElement) await document.exitFullscreen();
      } catch (_e) {
        // nothing to lift
      }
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
    // Two columns from a desktop up: the paper on the left, practice time on the right. On a phone
    // the pass card comes first, because that is the thing a student may need to act on.
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-start">
      <aside className="min-w-0 lg:col-start-2 lg:row-start-1">
        <PracticePassCard
          lang={lang}
          courses={courses.map((c) => ({ id: c.id, code: c.code, name: c.name }))}
          onActiveChange={setPassLive}
          onSignIn={onSignIn}
        />
      </aside>
      <div className="min-w-0 space-y-4 lg:col-start-1 lg:row-start-1">
      <div className={card}>
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-600 text-white flex items-center justify-center">
            <GraduationCap className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-lg font-bold">{t('Practice Exam', 'امتحان تدريبي')}</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {t(
                'Multiple-choice questions from your own professor sheets, your solved questions, or a description you type. Graded on the spot, and a paper costs one solve per question.',
                'أسئلة اختيار من متعدد من شيتات الدكتور، أو من أسئلة حلّيتها، أو من وصف بتكتبه. التصحيح فوري، والامتحان بيكلّف حل واحد لكل سؤال.',
              )}
            </p>
            {passLive && (
              <p className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 mt-1">
                {t('Your practice pass is running, so the papers you start now cost no solves.', 'تصريح التدريب شغال، فالامتحانات اللي تبدأها دلوقتي مش بتكلّف حلول.')}
              </p>
            )}
          </div>
        </div>
      </div>

      {phase === 'pick' && (
        <div className={card + ' space-y-5'}>
          <div>
            <span className={label}>{t('Where should the questions come from?', 'الأسئلة تجي منين؟')}</span>
            <div className="grid gap-2">
              {sourceOptions.map((opt) => {
                const on = activeSource === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    disabled={opt.disabled}
                    onClick={() => setSource(opt.key)}
                    className={
                      'w-full rounded-xl border px-3 py-2.5 text-start transition ' +
                      (on
                        ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40 ring-1 ring-indigo-500'
                        : 'border-slate-300 dark:border-slate-700 hover:border-slate-400') +
                      (opt.disabled ? ' opacity-50 cursor-not-allowed' : '')
                    }
                  >
                    <span className="block text-sm font-semibold">{t(opt.en, opt.ar)}</span>
                    <span className="block text-xs text-slate-500 dark:text-slate-400">{t(opt.hintEn, opt.hintAr)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {activeSource === 'courses' && (
            <div>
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
            </div>
          )}

          {activeSource === 'custom' && (
            <div>
              <label className={label} htmlFor="exam-prompt">
                {t('What should the exam be about?', 'الامتحان يبقى في إيه؟')}
              </label>
              <textarea
                id="exam-prompt"
                rows={3}
                className={input}
                placeholder={t(
                  'For example: second-order differential equations, at the level of a midterm',
                  'مثال: معادلات تفاضلية من الرتبة التانية، في مستوى الميدتيرم',
                )}
                value={customText}
                onChange={(e) => setCustomText(e.target.value)}
                maxLength={600}
              />
            </div>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={label} htmlFor="exam-count">
                {t('How many questions?', 'كام سؤال؟')}
              </label>
              <input
                id="exam-count"
                type="number"
                inputMode="numeric"
                min={1}
                max={maxCount}
                step={1}
                className={input}
                value={countInput}
                onChange={(e) => setCountInput(e.target.value)}
                onBlur={() => setCountInput(String(count))}
              />
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {activeSource === 'history' && historyCount !== null && historyCount < 20
                  ? t(
                      `1 to ${maxCount}, because that is how many questions you have solved.`,
                      `من ١ لـ ${maxCount}، على قد اللي حلّيته.`,
                    )
                  : t('1 to 20 questions. Each question costs one solve.', 'من ١ لـ ٢٠ سؤال. كل سؤال بيكلّف حل واحد.')}
              </p>
            </div>
            <div>
              <span className={label}>{t('Difficulty', 'الصعوبة')}</span>
              <div className="grid grid-cols-2 gap-2">
                {LEVELS.map((lv) => (
                  <button
                    key={lv.key}
                    type="button"
                    onClick={() => setLevel(lv.key)}
                    className={
                      'rounded-xl border px-3 py-2 text-sm font-semibold transition ' +
                      (level === lv.key
                        ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40 ring-1 ring-indigo-500'
                        : 'border-slate-300 dark:border-slate-700 hover:border-slate-400')
                    }
                  >
                    {t(lv.en, lv.ar)}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <p className="rounded-xl bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
            {exempt
              ? t(
                  'Exam lock: your account is exempt, so opening other tabs does not end the paper.',
                  'قفل الامتحان: حسابك مستثنى، ففتح تابات تانية مش بيقفل الامتحان.',
                )
              : t(
                  'Exam lock: the paper takes the whole screen. If you switch tabs, switch windows or leave fullscreen, the attempt ends at once, scores 0, and that zero stays on your record.',
                  'قفل الامتحان: الامتحان بياخد الشاشة كلها. لو غيّرت التاب، أو غيّرت النافذة، أو خرجت من ملء الشاشة، المحاولة بتتقفل فورًا وبتتحسب صفر، والصفر بيفضل في سجلك.',
                )}
          </p>
          <div className="flex flex-col gap-3 border-t border-slate-200 dark:border-slate-800 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {passLive
                ? t(
                    `${count} question${count === 1 ? '' : 's'} · about ${examMinutes} minutes · covered by your practice pass`,
                    `${count} سؤال · حوالي ${examMinutes} دقيقة · مغطى بتصريح التدريب`,
                  )
                : t(
                    `${count} question${count === 1 ? '' : 's'} · about ${examMinutes} minutes · ${count} solve${count === 1 ? '' : 's'} from your balance`,
                    `${count} سؤال · حوالي ${examMinutes} دقيقة · ${count} حل من رصيدك`,
                  )}
            </p>
            {signedIn === false ? (
              <div className="text-xs text-slate-500 dark:text-slate-400 sm:text-right">
                <p>
                  {t(
                    'A paper needs an account. The free trial covers the solver, not exams.',
                    'الامتحان محتاج حساب. التجربة المجانية للسولفر مش للامتحانات.',
                  )}
                </p>
                {onSignIn && (
                  <button
                    onClick={onSignIn}
                    className="mt-2 w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white"
                  >
                    {t('Sign in or create an account', 'سجّل الدخول أو اعمل حساب')}
                    <ArrowRight className="w-4 h-4 rtl:rotate-180" />
                  </button>
                )}
              </div>
            ) : (
              <button
                onClick={() => setRulesOpen(true)}
                disabled={!canStart}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
              >
                {t('Start the exam', 'ابدأ الامتحان')}
                <ArrowRight className="w-4 h-4 rtl:rotate-180" />
              </button>
            )}
          </div>
        </div>
      )}

      {phase === 'writing' && (
        <div className={card + ' flex items-center gap-3 text-sm text-slate-600 dark:text-slate-300'}>
          <Loader2 className="w-4 h-4 animate-spin" />
          <div>
            <div>{t('Writing the paper from your course sheets…', 'بنجهّز الأسئلة من شيتات الكورس…')}</div>
            {slowWrite && (
              <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t(
                  'Still writing. A paper can take a couple of minutes when the site is busy.',
                  'لسه بنكتب. الامتحان ممكن ياخد دقيقتين لو الموقع زحمه.',
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {notice && phase === 'taking' && (
        <div className="rounded-xl bg-amber-50 dark:bg-amber-950/40 px-4 py-3 text-sm text-amber-800 dark:text-amber-200">
          {notice}
        </div>
      )}

      {phase === 'taking' && paper && fsNeeded && !exempt && !fsUnsupported && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/70 p-6">
          <div className="w-full max-w-sm space-y-3 rounded-2xl bg-white p-5 text-sm dark:bg-slate-900">
            <p className="font-semibold">{t('The exam needs the whole screen', 'الامتحان محتاج الشاشة كلها')}</p>
            <p className="text-slate-500 dark:text-slate-400">
              {t(
                'Tap below to go fullscreen and carry on. The clock is already running, and leaving fullscreen again ends the attempt.',
                'دوس تحت عشان تدخل ملء الشاشة وتكمل. الوقت بيعدّي، والخروج من ملء الشاشة تاني بيقفل المحاولة.',
              )}
            </p>
            <button
              onClick={() => void enterFullscreen()}
              className="w-full rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white"
            >
              {t('Go fullscreen', 'ملء الشاشة')}
            </button>
          </div>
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
              <div className="text-sm whitespace-pre-wrap mb-3 text-slate-700 dark:text-slate-200"><MathText text={q.question} /></div>
              <FigureBox path={q.figure} ar={ar} />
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
                        <span className="whitespace-pre-wrap"><MathText text={opt} /></span>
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

      {phase === 'voided' && (
        <div className="space-y-4">
          <div className={card}>
            <p className="text-sm text-slate-500 dark:text-slate-400">{t('This attempt was ended', 'المحاولة دي اتقفلت')}</p>
            <p className="mt-1 text-3xl font-bold" dir="ltr">
              0 / {paper?.questions.length ?? 0}
            </p>
            <p className="mt-2 text-sm font-semibold text-rose-600 dark:text-rose-400">
              {voided?.kind === 'tab_hidden'
                ? t('You left the exam tab.', 'سيبت تاب الامتحان.')
                : voided?.kind === 'window_blur'
                  ? t('Another window took focus.', 'نافذة تانية خدت التركيز.')
                  : voided?.kind === 'fullscreen_exit'
                    ? t('You left fullscreen.', 'خرجت من ملء الشاشة.')
                    : voided?.kind === 'page_leave'
                      ? t('You left the exam page.', 'سيبت صفحة الامتحان.')
                      : voided?.kind === 'restarted'
                        ? t('A new attempt was started while this one was open.', 'بدأت محاولة جديدة والمحاولة دي كانت مفتوحة.')
                        : t('The exam lock ended it.', 'قفل الامتحان قفلها.')}
            </p>
            <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
              {t(
                'The zero is saved on this attempt and stays in your record. Starting again makes a new attempt; it does not remove this one.',
                'الصفر محفوظ على المحاولة دي وبيفضل في سجلك. لو بدأت من جديد بتتعمل محاولة جديدة، والمحاولة دي بتفضل زي ما هي.',
              )}
            </p>
          </div>
          <button
            onClick={() => {
              setPhase('pick');
              setPaper(null);
              setVoided(null);
              setAnswers({});
              setRevealed({});
              setFsNeeded(false);
            }}
            className="w-full rounded-xl border border-slate-300 dark:border-slate-700 px-5 py-3 text-sm font-semibold"
          >
            {t('Back to the exam page', 'رجوع لصفحة الامتحان')}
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
          {grade.results.map((r) => {
            const letters = ar ? ['أ', 'ب', 'ج', 'د'] : ['A', 'B', 'C', 'D'];
            const q = paper?.questions.find((x) => x.n === r.n);
            const opts = q?.options || [];
            const picked = typeof r.picked === 'number' ? r.picked : -1;
            const marked = typeof r.correctIndex === 'number' ? r.correctIndex : -1;
            const steps = Array.isArray(r.solution?.steps) ? r.solution!.steps! : [];
            const open = Boolean(revealed[r.n]);
            return (
              <div key={r.n} className={card}>
                <div className="flex items-center gap-2 mb-1 flex-wrap">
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
                <FigureBox path={q?.figure} ar={ar} />
                <button
                  type="button"
                  onClick={() => setRevealed((prev) => ({ ...prev, [r.n]: !prev[r.n] }))}
                  aria-expanded={open}
                  aria-controls={'review-' + r.n}
                  className="mt-3 w-full min-h-11 inline-flex items-center justify-center gap-2 rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50 dark:bg-indigo-950/40 px-4 py-3 text-sm font-semibold text-indigo-700 dark:text-indigo-300"
                >
                  {open ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                  {open
                    ? t('Hide the answer and why', 'اقفل الإجابة والشرح')
                    : t('Show the answer and why', 'اعرض الإجابة والشرح')}
                </button>
                {open && (
                  <div id={'review-' + r.n} className="mt-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 px-3 py-3 space-y-2">
                    <p className="text-sm text-slate-700 dark:text-slate-200">
                      <span className="font-semibold">{t('Your answer', 'إجابتك')}: </span>
                      {picked >= 0 && picked <= 3 ? (
                        <>
                          ({letters[picked]}) <MathText text={opts[picked] ?? ''} />
                        </>
                      ) : (
                        t('left blank', 'سايبها فاضية')
                      )}
                    </p>
                    <p className="text-sm font-semibold text-emerald-700 dark:text-emerald-400">
                      {t('Correct answer', 'الإجابة الصح')}:{' '}
                      {marked >= 0 ? `(${letters[marked]}) ` : ''}
                      <MathText text={r.correctOption || opts[marked] || ''} />
                    </p>
                    {steps.length > 0 ? (
                      <div className="pt-1 space-y-2 text-sm text-slate-700 dark:text-slate-200">
                        {r.solution?.intro && (
                          <p>
                            <MathText text={r.solution.intro} />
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
                        {r.solution?.closing && (
                          <p className="font-semibold">
                            <MathText text={r.solution.closing} />
                          </p>
                        )}
                      </div>
                    ) : (
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {t(
                          'No worked solution is stored for this question.',
                          'مفيش حل مكتوب للسؤال ده.',
                        )}
                      </p>
                    )}
                    {r.solutionSource === 'submitted' && (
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
          })}
          <button
            onClick={() => {
              setPhase('pick');
              setPaper(null);
              setGrade(null);
              setAnswers({});
              setRevealed({});
            }}
            className="w-full rounded-xl border border-slate-300 dark:border-slate-700 px-5 py-3 text-sm font-semibold"
          >
            {t('Back to the exam page', 'رجوع لصفحة الامتحان')}
          </button>
        </div>
      )}

      {rulesOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/70 p-4">
          <div
            className="w-full max-w-md space-y-3 rounded-2xl bg-white p-5 text-sm shadow-2xl dark:bg-slate-900"
            dir={rulesAr ? 'rtl' : 'ltr'}
          >
            <div className="flex items-start justify-between gap-2">
              <h3 className="text-base font-bold">{rulesAr ? 'قبل ما تبدأ' : 'Before you start'}</h3>
              <button
                type="button"
                onClick={() => setRulesAr((v) => !v)}
                className="rounded-lg border border-slate-300 px-2 py-1 text-xs font-semibold dark:border-slate-700"
              >
                {rulesAr ? 'English' : 'العربية'}
              </button>
            </div>
            <p className="text-slate-600 dark:text-slate-300">
              {rulesAr
                ? 'الامتحان بياخد الشاشة كلها. أي حاجة من دي بتقفل المحاولة فورًا وبتتحسب صفر:'
                : 'This exam takes the whole screen. Any of these ends the attempt at once and scores it 0:'}
            </p>
            <ul className="list-disc space-y-1 ps-5 text-slate-600 dark:text-slate-300">
              <li>{rulesAr ? 'تغيير التاب أو تصغير النافذة' : 'Switching tabs or minimizing the window'}</li>
              <li>{rulesAr ? 'فتح نافذة أو تطبيق تاني قدامه' : 'Opening another window or app in front of it'}</li>
              <li>{rulesAr ? 'الخروج من ملء الشاشة' : 'Leaving fullscreen'}</li>
              <li>{rulesAr ? 'قفل شاشة الموبايل أو مكالمة جاية' : 'Locking the phone screen or taking a call'}</li>
              <li>{rulesAr ? 'الخروج من الصفحة أو عمل تحديث' : 'Leaving the page or reloading it'}</li>
            </ul>
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
              {rulesAr
                ? 'الصفر بيتسجل على المحاولة دي وبيفضل في سجلك. تقدر تبدأ محاولة جديدة، بس المحاولة دي بتفضل صفر.'
                : 'The zero is saved on this attempt and stays on your record. You can start a new attempt, but this one keeps the zero.'}
            </p>
            {exempt && (
              <p className="rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200">
                {rulesAr ? 'حسابك مستثنى من قفل الامتحان.' : 'Your account is exempt from the exam lock.'}
              </p>
            )}
            <div className="flex flex-col gap-2 pt-1 sm:flex-row-reverse">
              <button
                type="button"
                onClick={() => {
                  setRulesOpen(false);
                  void start();
                }}
                disabled={!canStart}
                className="w-full rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
              >
                {rulesAr ? 'ابدأ الامتحان' : 'Start exam'}
              </button>
              <button
                type="button"
                onClick={() => setRulesOpen(false)}
                className="w-full rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold dark:border-slate-700"
              >
                {rulesAr ? 'رجوع' : 'Cancel'}
              </button>
            </div>
          </div>
        </div>
      )}

        {error && (
          <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 px-4 py-3 text-sm text-rose-800 dark:text-rose-200">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}
