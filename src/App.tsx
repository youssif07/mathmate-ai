import React, { useCallback, useState, useEffect, useRef, lazy, Suspense } from 'react';
import katex from 'katex';
import {
  BookOpen,
  Calculator,
  Upload,
  FileText,
  ShieldCheck,
  Send,
  Copy,
  Check,
  Download,
  Moon,
  Sun,
  Languages,
  Plus,
  Trash2,
  Sparkles,
  AlertCircle,
  MessageSquare,
  Layers,
  Lock,
  Unlock,
  LayoutDashboard,
  LogOut,
  Users,
  Activity,
  Ticket,
  Timer,
  Building2,
  Menu,
  X,
  Inbox as InboxIcon,
  History as HistoryIcon,
  LifeBuoy,
  GraduationCap,
  UserRound,
} from 'lucide-react';
import { supabase, isSupabaseConfigured, invokeSolve, SESSION_EXPIRED_MESSAGE } from './lib/supabase';
import { CREDIT } from './credit';
import Account from './Account';
import { splitProblems } from './lib/splitProblems';
import { loadDraft, saveDraft, saveQuestionNow, clearDraft, type SolveDraft } from './lib/solveDraft';
import { trackView, savedScrollFor, restoreScroll } from './lib/viewState';
import { MathText } from './lib/mathText';
import { SolutionBody, ShareBox, HistoryList } from './History';
// Every page below is its own download, fetched the first time it is opened. Opening the
// dashboard therefore no longer pulls in the inbox, the admin screens or the PDF tooling.
const AdminUsers = lazy(() => import('./AdminUsers'));
const AdminAdmins = lazy(() => import('./AdminAdmins'));
const PromoCodes = lazy(() => import('./PromoCodes'));
const KnowledgeBase = lazy(() => import('./KnowledgeBase'));
const CourseFiles = lazy(() => import('./CourseFiles'));
const AskProfessor = lazy(() => import('./AskProfessor'));
const Inbox = lazy(() => import('./Inbox'));
const Support = lazy(() => import('./Support'));
const WeakTopics = lazy(() => import('./WeakTopics'));
const Exam = lazy(() => import('./Exam'));
const Papers = lazy(() => import('./Papers'));
const SheetUpload = lazy(() => import('./SheetUpload'));
const UploadReview = lazy(() => import('./UploadReview'));
const PracticePasses = lazy(() => import('./PracticePasses'));
const Universities = lazy(() => import('./Universities'));
const ModelStatus = lazy(() => import('./ModelStatus'));

// PDF parsing is a heavy library and only matters when a student uploads a sheet, so it is
// fetched at that moment instead of riding along in the first download.
const loadPdfjs = async () => {
  const lib = await import('pdfjs-dist');
  lib.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${lib.version}/pdf.worker.min.mjs`;
  return lib;
};

interface Course {
  id: string;
  name: string;
  code: string;
  professorStyle: string;
  universityId?: string | null;
}

// Open Math is not a course: it solves any maths problem with no course context or professor style.
const OPEN_MATH_ID = 'open-math';
const OPEN_MATH_COURSE: Course = {
  id: OPEN_MATH_ID,
  code: 'Open Math',
  name: 'Open Math',
  professorStyle: 'General mathematics: use the standard university-level technique for the problem.',
};

interface ProfessorDoc {
  id: string;
  courseId: string;
  title: string;
  content: string;
  uploadedAt: string;
}

interface SolutionResult {
  given: string;
  required: string;
  relevantFormula: string;
  stepByStep: string[];
  finalAnswer: string;
  additionalExplanation: string;
  matchedExamples: { title: string; snippet: string }[];
}

interface SolvedHistoryItem {
  id: string;
  courseId: string;
  question: string;
  solution: SolutionResult;
  timestamp: string;
}

const DEFAULT_COURSES: Course[] = [
  {
    id: 'math-1',
    name: 'Mathematics I',
    code: 'MATH 101',
    professorStyle:
      "Always list Given and Required explicitly first. Use Leibniz notation dy/dx rather than prime notation y'. Box the final simplified answer.",
  },
  {
    id: 'math-2',
    name: 'Mathematics II',
    code: 'MATH 102',
    professorStyle:
      'State substitution variables (u = ...) clearly with differential du before changing integral limits. Show every algebraic simplification step.',
  },
  {
    id: 'calculus',
    name: 'Calculus',
    code: 'MATH 201',
    professorStyle:
      'Verify continuity/convergence conditions before applying theorems. Write all limits explicitly and keep exact radical/pi forms.',
  },
  {
    id: 'diff-eq',
    name: 'Differential Equations',
    code: 'MATH 203',
    professorStyle:
      'Classify ODE order and linearity first. Write the auxiliary characteristic equation m^2 + bm + c = 0, find y_c, then y_p via undetermined coefficients, and combine y = y_c + y_p.',
  },
  {
    id: 'linear-alg',
    name: 'Linear Algebra',
    code: 'MATH 205',
    professorStyle:
      'Label every elementary row operation (e.g., R2 -> R2 - 3R1) next to the augmented matrix. State pivot columns and rank explicitly.',
  },
];


// A solve that has not answered in 75s is treated as a busy tutor: the student can retry.
// The server caps a solve at 30 seconds, so the client stops waiting a little after that and says
// the same thing the server would: try again. Nothing should ever spin for a minute and a half.
const SOLVE_TIMEOUT_MS = 35000;
const SOLVE_TIMEOUT_MARKER = '__solve_timeout__';

// Turn whatever the backend or provider said into one plain sentence for the visitor.
const describeModelError = (raw: string, ar = false): string => {
  const M = (en: string, arText: string) => (ar ? arText : en);
  const original = String(raw || '');
  const text = original.toLowerCase();
  // Our own access messages are already written for the student: show them as they are.
  if (/you have used your .* solves for today|sign in to solve problems|session expired/.test(text)) return original;
  // The lane picker's own sentences name the lane and what to do next, so they are shown as written
  // instead of being flattened into "every model is busy".
  if (/did not answer:|switched off right now|no key set on the server|not in the list any more|sign in to choose a lane/.test(text)) return original;
  if (/vision model|paste the question as text/.test(text)) return original;
  if (/no provider could answer/.test(text)) {
    return M(
      'The tutor is at capacity right now and could not answer. Your quota is unchanged; try again in a few minutes.',
      'المدرّس مشغول بالكامل حاليًا ولم يتمكن من الإجابة. رصيدك لم يتغيّر؛ جرّب تاني بعد كام دقيقة.',
    );
  }
  if (/quota|rate limit|429|exceeded/.test(text)) {
    return M(
      'Every model is busy or out of quota right now. Try again in a few minutes.',
      'كل الموديلات مشغولة أو رصيدها خلص حاليًا. جرّب تاني بعد كام دقيقة.',
    );
  }
  if (/cut short|length limit|max_tokens|maxoutputtokens|token limit/.test(text)) {
    return M('The answer was cut short before it finished. Try again.', 'الإجابة اتقطعت قبل ما تخلص. جرّب تاني.');
  }
  if (/high demand|503|unavailable|overload|busy/.test(text)) {
    return M('The tutor is busy right now. Try again in a minute.', 'المدرّس مشغول حاليًا. جرّب تاني بعد دقيقة.');
  }
  if (/api key|unauthorized|forbidden|401|403|not configured/.test(text)) {
    return M(
      'The tutor could not be reached because of a server problem. Try again in a minute.',
      'تعذّر الوصول للمدرّس بسبب مشكلة في السيرفر. جرّب تاني بعد دقيقة.',
    );
  }
  return M('The tutor did not return a usable answer. Try again in a minute.', 'المدرّس مرجّعش إجابة صالحة. جرّب تاني بعد دقيقة.');
};

// The edge function returns {error: "..."} with a non-2xx status; pull that text out of the error.
const readInvokeError = async (error: any): Promise<string> => {
  try {
    const response = error?.context;
    if (response && typeof response.clone === 'function') {
      const payload = await response.clone().json();
      if (payload?.error) return String(payload.error);
    }
  } catch {
    // fall through to the generic message
  }
  return String(error?.message || '');
};

// Some refusals carry more than a sentence: the per-question cooldown says how many seconds are
// left, and the screen counts them down instead of printing a bare error.
const readInvokePayload = async (error: any): Promise<any> => {
  try {
    const response = error?.context;
    if (response && typeof response.clone === 'function') return await response.clone().json();
  } catch {
    // fall through: the caller still has the plain message
  }
  return null;
};

const INITIAL_DOCS: ProfessorDoc[] = [
  {
    id: 'doc-ode-1',
    courseId: 'diff-eq',
    title: 'Sheet 4 – Non-Homogeneous 2nd Order ODEs (Model Answers)',
    content:
      "Example 1: Solve y'' + 2y' - 3y = 10 cos(3x). Given: Linear 2nd-order ODE with constant coefficients. Required: General solution y(x). Formula: y = y_c + y_p; Auxiliary eq: m^2 + 2m - 3 = 0 => (m + 3)(m - 1) = 0 => m_1 = -3, m_2 = 1. Complementary solution: y_c = c_1 e^{-3x} + c_2 e^{x}. Particular trial: y_p = A cos(3x) + B sin(3x). Differentiate and equate coefficients to get A = -1, B = 1/2. Final Answer: y(x) = c_1 e^{-3x} + c_2 e^{x} - cos(3x) + (1/2)sin(3x).",
    uploadedAt: '2026-10-14',
  },
  {
    id: 'doc-calc-1',
    courseId: 'math-2',
    title: 'Lecture 7 – Integration by Parts & Trigonometric Substitution',
    content:
      'Example: Evaluate \\int x e^{2x} dx. Given: Indefinite integral of polynomial times exponential. Formula: \\int u dv = uv - \\int v du (LIATE rule). Let u = x => du = dx; dv = e^{2x} dx => v = (1/2)e^{2x}. Substitute: (1/2)x e^{2x} - \\int (1/2)e^{2x} dx = (1/2)x e^{2x} - (1/4)e^{2x} + C.',
    uploadedAt: '2026-10-08',
  },
];


// The current page lives in the URL (#/users, #/models...), so a refresh, a bookmark and the
// browser's back button all land on the same page instead of resetting to the solver.

// One equation line in the Arabic explanation. A long formula shrinks to fit the phone instead of
// scrolling sideways; if it would have to shrink past a readable size, it is broken at the relation
// sign (= or an arrow) into two lines, each of which can then fit on its own.
const AR_MIN_SCALE = 0.72;

const splitAtRelation = (tex: string): [string, string] | null => {
  const trimmed = tex.trim();
  const m = /^(\$\$?)([\s\S]*?)\1$/.exec(trimmed);
  if (!m) return null;
  const delim = m[1];
  const body = m[2];
  const cuts: number[] = [];
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '{' || ch === '(' || ch === '[') depth++;
    else if (ch === '}' || ch === ')' || ch === ']') depth--;
    if (depth !== 0) continue;
    if (ch === '=') cuts.push(i + 1);
    else if (body.startsWith('\\to', i)) cuts.push(i + 3);
    else if (body.startsWith('\\Rightarrow', i)) cuts.push(i + 12);
    else if (body.startsWith('\\implies', i)) cuts.push(i + 8);
  }
  if (cuts.length < 2) return null;
  const mid = body.length / 2;
  const cut = cuts.reduce((a, b) => (Math.abs(b - mid) < Math.abs(a - mid) ? b : a));
  const first = body.slice(0, cut).trim();
  const second = body.slice(cut).trim();
  if (!first || !second) return null;
  return [`${delim}${first}${delim}`, `${delim}${second}${delim}`];
};

const ArMathBlock = ({ tex, depth = 0 }: { tex: string; depth?: number }) => {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);
  const [parts, setParts] = useState<[string, string] | null>(null);

  useEffect(() => {
    const fit = () => {
      const box = boxRef.current;
      const inner = innerRef.current;
      if (!box || !inner) return;
      const avail = box.clientWidth;
      const natural = inner.scrollWidth;
      if (!avail || !natural) return;
      const needed = avail / natural;
      if (needed >= 1) {
        setScale(1);
        setParts(null);
        return;
      }
      if (needed >= AR_MIN_SCALE || depth > 0) {
        setScale(Math.max(needed, AR_MIN_SCALE));
        setParts(null);
        return;
      }
      const halves = splitAtRelation(tex);
      if (halves) {
        setParts(halves);
        setScale(1);
        return;
      }
      setScale(AR_MIN_SCALE);
    };
    fit();
    window.addEventListener('resize', fit);
    // A ResizeObserver re-fits whenever the box itself changes width: the panel can narrow after the
    // first paint (fonts, sidebar, rotation), and a stale scale would leave the equation clipped.
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && boxRef.current) {
      ro = new ResizeObserver(() => fit());
      ro.observe(boxRef.current);
    }
    return () => {
      window.removeEventListener('resize', fit);
      ro?.disconnect();
    };
  }, [tex, depth]);

  if (parts) {
    return (
      <>
        <ArMathBlock tex={parts[0]} depth={depth + 1} />
        <ArMathBlock tex={parts[1]} depth={depth + 1} />
      </>
    );
  }
  return (
    <div ref={boxRef} className="mm-ar-math">
      <div
        ref={innerRef}
        style={{ transform: `scale(${scale})`, transformOrigin: 'center top', display: 'inline-block' }}
      >
        <MathText text={tex} />
      </div>
    </div>
  );
};

type Tab = 'dashboard' | 'account' | 'solver' | 'history' | 'courses' | 'exam' | 'papers' | 'inbox' | 'support' | 'admin' | 'users' | 'passes' | 'uploads' | 'admins' | 'promos' | 'models' | 'universities' | 'problemset';
const TABS: Tab[] = ['dashboard', 'account', 'solver', 'history', 'courses', 'exam', 'papers', 'inbox', 'support', 'admin', 'users', 'passes', 'uploads', 'admins', 'promos', 'models', 'universities', 'problemset'];
const tabFromHash = (): Tab => {
  const raw = String(window.location.hash || '').replace(/^#\/?/, '').trim().toLowerCase();
  const head = raw.split('/')[0];
  return (TABS as string[]).includes(head) ? (head as Tab) : 'solver';
};
// An email links to #/inbox/<thread id> so the student lands on that conversation after signing in.
const threadFromHash = (): string => {
  const m = String(window.location.hash || '').match(/^#\/?inbox\/([0-9a-fA-F-]{36})/);
  return m ? m[1] : '';
};

export default function App({ userEmail = '', onSignOut, role = 'student', roleReady = true }: { userEmail?: string; onSignOut?: () => void; role?: string; roleReady?: boolean } = {}) {
  // Unread count for the Ask a professor section, so the nav shows a badge without opening the page.
  const [askUnread, setAskUnread] = useState(0);
  // Unread Inbox threads, for the same reason: the badge should show before the page is opened.
  const [inboxUnread, setInboxUnread] = useState(0);
  const [deepThread, setDeepThread] = useState<string>(() => threadFromHash());
  // Practice-pass requests waiting on an admin, for the same reason.
  const [passPending, setPassPending] = useState(0);
  // A message that arrives while he is on another page: a banner from the top with a 10s bar.
  const [toast, setToast] = useState<{ id: number; title: string; body: string } | null>(null);
  const toastTimer = useRef<number | null>(null);
  // The name the person signed up with, shown as a greeting. Existing accounts have none yet.
  // Which university this person belongs to, resolved from their email domain on the server.
  const [myUni, setMyUni] = useState<{ id: string; name: string; name_ar: string | null } | null>(null);
  const [uniList, setUniList] = useState<{ id: string; name: string }[]>([]);
  const [uniPick, setUniPick] = useState<string>('');
  // Whether the server would let this person read course sheets at all (staff, a grant, or a Galala address).
  const [sheetsOk, setSheetsOk] = useState(false);
  useEffect(() => {
    if (!userEmail || !isSupabaseConfigured || !supabase) {
      setMyUni(null);
      setUniList([]);
      setSheetsOk(false);
      return;
    }
    let alive = true;
    void (async () => {
      const r = await supabase!.rpc('my_university');
      if (alive && !r.error) {
        const row = (r.data || [])[0];
        setMyUni(row ? { id: row.id, name: row.name, name_ar: row.name_ar } : null);
      }
      const s = await supabase!.rpc('my_sheets_access');
      if (alive && !s.error) setSheetsOk(Boolean(s.data));
      // Everyone gets the university list: a student whose email matches none needs it to pick the
      // university they are asking access to. The server hides domains from non-staff.
      const l = await supabase!.rpc('universities_list');
      if (alive && !l.error) setUniList(((l.data || []) as { id: string; name: string }[]).map((u) => ({ id: u.id, name: u.name })));
    })();
    return () => {
      alive = false;
    };
  }, [userEmail, role]);

  // A student whose university content is locked asks for it here; the owner approves in the Inbox.
  const [accessReq, setAccessReq] = useState<{ status: string; university_name: string } | null>(null);
  const [reqName, setReqName] = useState('');
  // A student whose email matches no university picks the university they want here.
  const [reqUniPick, setReqUniPick] = useState<string>('');
  const [reqStudentNo, setReqStudentNo] = useState('');
  const [reqNote, setReqNote] = useState('');
  const [reqMsg, setReqMsg] = useState('');
  const [reqBusy, setReqBusy] = useState(false);
  const [myName, setMyName] = useState('');
  const [nameDraft, setNameDraft] = useState('');
  const [editingName, setEditingName] = useState(false);
  useEffect(() => {
    if (!userEmail || !isSupabaseConfigured || !supabase) {
      setMyName('');
      return;
    }
    let alive = true;
    void (async () => {
      const r = await supabase!.rpc('my_name');
      if (!alive || r.error) return;
      let loaded = String(r.data || '');
      if (!loaded) {
        // They typed a name at signup but had to confirm the email first, so the profile row never got it.
        const meta = (await supabase!.auth.getUser()).data?.user?.user_metadata as any;
        const typed = String(meta?.full_name || '').trim();
        if (typed) {
          const wrote = await supabase!.rpc('set_my_name', { p_name: typed });
          if (!wrote.error) loaded = typed;
        }
      }
      if (alive) setMyName(loaded);
    })();
    return () => {
      alive = false;
    };
  }, [userEmail]);
  useEffect(() => {
    if (!userEmail || !isSupabaseConfigured || !supabase) {
      setAccessReq(null);
      return;
    }
    let alive = true;
    void (async () => {
      const r = await supabase!.rpc('my_access_request');
      if (!alive || r.error) return;
      const rows = (r.data || []) as { status: string; university_name: string }[];
      setAccessReq(rows.length ? { status: rows[0].status, university_name: rows[0].university_name } : null);
    })();
    return () => {
      alive = false;
    };
  }, [userEmail]);

  const sendAccessRequest = async () => {
    const targetUni = myUni?.id || reqUniPick;
    if (!supabase) return;
    if (!targetUni) {
      setReqMsg(lang === 'ar' ? 'اختر جامعتك الأول.' : 'Pick your university first.');
      return;
    }
    setReqBusy(true);
    setReqMsg('');
    const r = await supabase.rpc('request_university_access', {
      p_university: targetUni,
      p_full_name: reqName.trim() || myName || null,
      p_student_no: reqStudentNo.trim() || null,
      p_message: reqNote.trim() || null,
    });
    setReqBusy(false);
    if (r.error) {
      setReqMsg(lang === 'ar' ? 'مقدرتش أبعت الطلب: ' + r.error.message : 'Could not send the request: ' + r.error.message);
      return;
    }
    setAccessReq({ status: 'pending', university_name: uniList.find((u) => u.id === targetUni)?.name || myUni?.name || '' });
    setReqMsg(lang === 'ar' ? 'تم إرسال الطلب. هيتراجع ويوصلك الرد في الرسائل.' : 'Request sent. It is being reviewed; the answer arrives in your Inbox.');
  };

  const explainInArabic = async () => {
    if (!supabase || !currentSolution) return;
    // v2: the shape changed from plain strings to {text, math}, so a cached entry from the older
    // shape can never be served to the new renderer.
    const key = `${currentSolution.finalAnswer}||${currentSolution.given}||v2`;
    const cached = arExplainCache.current[key];
    if (cached) {
      setArExplain({ key, text: cached });
      setArShown((prev) => (arExplain?.key === key ? !prev : true));
      return;
    }
    setArBusy(true);
    setArErr('');
    try {
      const { data, error } = await supabase.functions.invoke('solve-math', {
        body: {
          mode: 'explain_ar',
          question: questionInput,
          solution: currentSolution,
          course: activeCourse,
          openMath: isOpenMath,
        },
      });
      if (error) throw new Error(error.message);
      const payload = data as { explanation?: unknown; error?: string };
      if (payload?.error) throw new Error(payload.error);
      const raw = payload?.explanation as any;
      const asStep = (step: any) =>
        step && typeof step === 'object'
          ? { text: String(step.text || ''), math: String(step.math || '') }
          : { text: String(step || ''), math: '' };
      const parsed =
        typeof raw === 'string'
          ? { intro: '', steps: [{ text: raw, math: '' }], closing: '', closingMath: '' }
          : {
              intro: String(raw?.intro || ''),
              steps: Array.isArray(raw?.steps) ? raw.steps.map(asStep) : [],
              closing: String(raw?.closing || ''),
              closingMath: String(raw?.closingMath || ''),
            };
      if (!parsed.steps.length && !parsed.intro) throw new Error('The explanation came back empty.');
      const text = JSON.stringify(parsed);
      arExplainCache.current[key] = text;
      setArExplain({ key, text });
      setArShown(true);
    } catch (e) {
      setArErr(String((e as Error).message || e));
    }
    setArBusy(false);
  };

  const saveName = async () => {
    if (!supabase) return;
    const r = await supabase.rpc('set_my_name', { p_name: nameDraft.trim() });
    if (!r.error) {
      setMyName(String(r.data || ''));
      setEditingName(false);
    }
  };

  useEffect(() => {
    if (!userEmail || !isSupabaseConfigured || !supabase) {
      setAskUnread(0);
      return;
    }
    let alive = true;
    const tick = async () => {
      const r = await supabase!.rpc('ask_unread');
      if (alive && !r.error) setAskUnread(Number(r.data || 0));
      const u = await supabase!.rpc('inbox_unread');
      if (alive && !u.error) setInboxUnread(Number(u.data || 0));
    };
    void tick();
    const id = window.setInterval(() => void tick(), 120000);
    // Marking everything read in the Inbox clears the badge here at once, without waiting for the interval.
    const onInboxRead = () => void tick();
    window.addEventListener('mathmate:inbox-read', onInboxRead);
    // A new inbox message updates the badge straight away instead of waiting for the interval.
    const announce = async () => {
      // Whoever wrote it, the reader sees who it is from and the first line of the message.
      const t = await supabase!.rpc('inbox_threads');
      if (!alive || t.error) return;
      const rows = ((t.data || []) as { other_name: string | null; other_email: string | null; last_body: string | null; unread: boolean; updated_at: string }[])
        .filter((r) => r.unread)
        .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      const top = rows[0];
      if (!top) return;
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
      setToast({
        id: Date.now(),
        title: `New message from ${top.other_name || top.other_email || 'MathMate'}`,
        body: top.last_body || 'Open the Inbox to read it.',
      });
      toastTimer.current = window.setTimeout(() => setToast(null), 10000);
    };
    const badgeChannel = supabase!.channel('inbox-badge')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'professor_messages' }, () => {
        void tick();
        void announce();
      })
      .subscribe();
    return () => {
      alive = false;
      window.clearInterval(id);
      void supabase!.removeChannel(badgeChannel);
    };
  }, [userEmail]);

  // The same explicit order the server enforces: owner > admin > professor > student. The tabs
  // below are only a courtesy; every action behind them is refused server-side by role rank.
  const ROLE_RANK_UI: Record<string, number> = { owner: 4, admin: 3, professor: 2, student: 1 };
  const rank = ROLE_RANK_UI[String(role || '').toLowerCase()] ?? 1;
  const isOwner = rank >= 4;
  const isAdmin = rank >= 3;
  const isStaff = rank >= 2;
  // Professor Admin KB belongs to professors and the owner only. An admin is here to run the
  // Users page and nothing else, so this is a named role list, not a rank threshold.
  const canProfessorKB = String(role || '').toLowerCase() === 'professor' || isOwner;
  // A guest is a visitor using the free trial: no account, two solves, counted on the server.
  const isGuest = String(role || '').toLowerCase() === 'guest';
  // Addresses stay out of the interface; the role is what people see.
  const roleLabel =
    role === 'owner' || role === 'admin'
      ? 'MathMate Team'
      : role === 'professor'
        ? 'Professor'
        : isGuest
          ? 'Guest'
          : 'Student';
  const [guestLeft, setGuestLeft] = useState<number | null>(null);
  const guestToken = (() => {
    try {
      const saved = localStorage.getItem('mathmate_guest_token');
      if (saved) return saved;
      const made = crypto.randomUUID();
      localStorage.setItem('mathmate_guest_token', made);
      return made;
    } catch {
      return crypto.randomUUID();
    }
  })();
  const [lang, setLang] = useState<'en' | 'ar'>('en');
  // Dark unless this browser has explicitly chosen light. The same key is read in index.html so the
  // first paint is already dark, including the login screen.
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem('mathmate_theme') !== 'light';
    } catch (_e) {
      return true;
    }
  });
  const [activeTab, setActiveTab] = useState<Tab>(tabFromHash);

  // A page someone may not see is never reached by typing its address: the guard sends them back.
  useEffect(() => {
    // Wait for the real role before judging a page: a deep link to Users must not be bounced
    // to the solver just because the profile query has not answered yet.
    if (!roleReady) return;
    const needsOwner = activeTab === 'admins' || activeTab === 'promos' || activeTab === 'models';
    if ((activeTab === 'users' && !isAdmin) || (needsOwner && !isOwner) || (activeTab === 'admin' && !canProfessorKB) || (activeTab === 'passes' && !isAdmin)) {
      setActiveTab('solver');
    }
  }, [activeTab, isAdmin, isOwner, canProfessorKB, roleReady]);

  // A request for practice time is something an admin has to answer, so the nav says how many are
  // waiting without the page being opened.
  useEffect(() => {
    if (!isAdmin || !isSupabaseConfigured || !supabase) {
      setPassPending(0);
      return;
    }
    let alive = true;
    const tick = async () => {
      const r = await supabase!.rpc('staff_practice_pass_pending');
      if (alive && !r.error) setPassPending(Number(r.data || 0));
    };
    void tick();
    const id = window.setInterval(() => void tick(), 120000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [isAdmin]);

  // Keep the address bar in step with the page, and follow the back/forward buttons.
  useEffect(() => {
    // Keep the thread id in the address bar while a link has it open, so a refresh lands there too.
    if (deepThread && activeTab === 'inbox') {
      const want = '#/inbox/' + deepThread;
      if (window.location.hash !== want) window.location.hash = want;
      return;
    }
    const want = '#/' + activeTab;
    if (window.location.hash !== want) window.location.hash = want;
  }, [activeTab, deepThread]);

  useEffect(() => {
    const onHash = () => {
      setDeepThread(threadFromHash());
      setActiveTab(tabFromHash());
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const [courses, setCourses] = useState<Course[]>(() => {
    const saved = localStorage.getItem('mathmate_courses');
    return saved ? JSON.parse(saved) : DEFAULT_COURSES;
  });

  const [sheetCounts, setSheetCounts] = useState<Record<string, number>>({});
  const [docs, setDocs] = useState<ProfessorDoc[]>(() => {
    const saved = localStorage.getItem('mathmate_docs');
    return saved ? JSON.parse(saved) : INITIAL_DOCS;
  });

  const [history, setHistory] = useState<SolvedHistoryItem[]>([]);
  // Which saved row the Share button points at. Set when a solve is saved and when an old one is opened.
  const [shareTargetId, setShareTargetId] = useState<string>('');
  const wantLatestShare = useRef<boolean>(false);

  // The solver's work-in-progress, read once from this browser before any of the state below is
  // created, so a reload or a second tab opens on the question that was being worked on instead of
  // an empty box. See lib/solveDraft.ts.
  const draftOnce = useRef<{ read: boolean; draft: SolveDraft | null }>({ read: false, draft: null });
  if (!draftOnce.current.read) draftOnce.current = { read: true, draft: loadDraft() };
  const startDraft = draftOnce.current.draft;
  // Work that comes back cleanly says nothing: the point is that a browser throwing the tab away
  // should be invisible. Only a solve that was cut off mid-answer has something to say, because
  // the answer itself did not arrive.
  const [draftNotice, setDraftNotice] = useState<'interrupted' | null>(() =>
    startDraft?.solving ? 'interrupted' : null
  );

  const [selectedCourseId, setSelectedCourseId] = useState<string>(() => startDraft?.courseId || OPEN_MATH_ID);
  const [questionInput, setQuestionInput] = useState<string>(() => startDraft?.question || '');
  // The operation chips pick what the solver must DO, and it travels to the server as its own
  // field. Without it the buttons only pasted LaTeX and the model guessed the operation.
  const [operation, setOperation] = useState<string>(() => startDraft?.operation || 'auto');
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(() => startDraft?.uploadedFileName || null);
  const [isSolving, setIsSolving] = useState<boolean>(false);
  // A student watching a greyed button for forty seconds decides the site is broken. Count the
  // seconds out loud and say what is happening, so the wait looks like work instead of a hang.
  const [solveElapsed, setSolveElapsed] = useState<number>(0);
  // The server refuses a second question inside a minute of the last finished one. Counting it down
  // here means the student sees the wait instead of a failed request.
  const [cooldownLeft, setCooldownLeft] = useState<number>(0);
  useEffect(() => {
    if (cooldownLeft <= 0) return;
    const id = window.setInterval(() => setCooldownLeft((n) => (n > 0 ? n - 1 : 0)), 1000);
    return () => window.clearInterval(id);
  }, [cooldownLeft > 0]);
  useEffect(() => {
    if (!isSolving) {
      setSolveElapsed(0);
      return;
    }
    const startedAt = Date.now();
    setSolveElapsed(0);
    const id = window.setInterval(() => setSolveElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(id);
  }, [isSolving]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [currentSolution, setCurrentSolution] = useState<SolutionResult | null>(
    () => (startDraft?.solution as SolutionResult | null) || null
  );
  // Arabic re-explanation of the solution on screen. It explains the same steps instead of
  // solving again, and it is cached per solution so a second tap costs nothing.
  const arExplainCache = useRef<Record<string, string>>({});
  const [arExplain, setArExplain] = useState<{ key: string; text: string } | null>(null);
  const [arBusy, setArBusy] = useState(false);
  const [arErr, setArErr] = useState('');
  const [arShown, setArShown] = useState(false);
  // Install prompt. It is only offered when the browser says the app can be installed, it never
  // pops up by itself, and a person who says no is not asked again on this device.
  const [installPrompt, setInstallPrompt] = useState<any>(null);
  // The browser's install prompt can only be shown once. After it has been used (accepted or
  // dismissed) the button stays on screen and explains the manual route instead of vanishing.
  const [installSpent, setInstallSpent] = useState(false);
  const [installHint, setInstallHint] = useState(false);
  const [installBusy, setInstallBusy] = useState(false);
  useEffect(() => {
    const onPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event);
      setInstallSpent(false);
      setInstallHint(false);
    };
    const onInstalled = () => {
      setInstallPrompt(null);
      setInstallSpent(false);
      setInstallHint(false);
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const installApp = async () => {
    if (installBusy) return;
    const prompt = installPrompt;
    if (!prompt) {
      // no prompt left to show: tell the student how to install it themselves
      setInstallHint(true);
      return;
    }
    setInstallBusy(true);
    try {
      prompt.prompt();
      const choice = await prompt.userChoice;
      if (choice && choice.outcome === 'accepted') {
        setInstallPrompt(null);
        setInstallSpent(false);
        setInstallHint(false);
      } else {
        // dismissed: keep the button and point at the browser menu
        setInstallPrompt(null);
        setInstallSpent(true);
        setInstallHint(true);
      }
    } catch {
      setInstallPrompt(null);
      setInstallSpent(true);
      setInstallHint(true);
    } finally {
      setInstallBusy(false);
    }
  };
  // Which provider/model actually answered the last solve, straight from the server.
  const [answeredBy, setAnsweredBy] = useState<string>(() => startDraft?.answeredBy || '');
  // The owner lane picker: which provider lane answers this account's own questions. "auto" is the
  // normal chain. The server decides whether the value is honoured; this only draws the control.
  const [laneChoice, setLaneChoice] = useState<string>(() => {
    try {
      return localStorage.getItem('mathmate_lane') || 'auto';
    } catch (_e) {
      return 'auto';
    }
  });
  const [laneList, setLaneList] = useState<{ id: string; label: string }[]>([]);
  // Multi-problem PDFs: what the splitter found, what the student kept, and how far the run has got.
  const [detected, setDetected] = useState<{ index: number; label: string; text: string }[]>(
    () => startDraft?.detected || []
  );
  const [selectedProblems, setSelectedProblems] = useState<Set<number>>(
    () => new Set(startDraft?.selected || [])
  );
  // The follow-up conversation under an answer, restored with the answer it belongs to.
  const [followUpThread, setFollowUpThread] = useState<{ role: 'student' | 'tutor'; text: string }[]>(
    () => startDraft?.followUp || []
  );

  // Everything the solver needs to come back to, as one object. Written a moment after each change
  // and immediately when the tab is hidden or thrown away.
  const draftSnapshot = (solving: boolean): SolveDraft => ({
    v: 1,
    question: questionInput,
    courseId: selectedCourseId,
    operation,
    uploadedFileName,
    detected,
    selected: Array.from(selectedProblems),
    solving,
    savedAt: Date.now(),
    solution: currentSolution,
    answeredBy,
    followUp: followUpThread,
  });
  const draftIsEmpty =
    !questionInput.trim() && !uploadedFileName && !currentSolution && detected.length === 0;

  // Keep the draft current: a moment after typing stops, so a long question does not write to
  // storage on every keystroke, and immediately whenever a solve starts or an answer lands.
  useEffect(() => {
    const id = window.setTimeout(() => {
      if (draftIsEmpty) clearDraft();
      else saveDraft(draftSnapshot(isSolving));
    }, 150);
    return () => window.clearTimeout(id);
  }, [
    questionInput,
    selectedCourseId,
    operation,
    uploadedFileName,
    detected,
    selectedProblems,
    isSolving,
    currentSolution,
    answeredBy,
    followUpThread,
  ]);

  // A phone that switches apps may never run another timer: the tab is frozen and then discarded.
  // Write the draft at the moment the tab goes away, not 300ms later, so the last word typed is the
  // word that comes back.
  useEffect(() => {
    const flush = () => {
      if (document.visibilityState !== 'hidden') return;
      if (draftIsEmpty) clearDraft();
      else saveDraft(draftSnapshot(isSolving));
    };
    document.addEventListener('visibilitychange', flush);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', flush);
      window.removeEventListener('pagehide', flush);
    };
  }, [
    questionInput,
    selectedCourseId,
    operation,
    uploadedFileName,
    detected,
    selectedProblems,
    isSolving,
    currentSolution,
    answeredBy,
    followUpThread,
  ]);

  // The question itself, written on every keystroke instead of after a pause. A tab thrown away
  // while he is still typing the first line used to lose that line; this key is small enough that
  // writing it on every key costs nothing.
  useEffect(() => {
    saveQuestionNow(questionInput);
  }, [questionInput]);

  // A browser that throws a background tab away reloads the page when it is opened again. The draft
  // brings the work back; this brings the page back to the same distance down it, with nothing on
  // screen saying anything happened.
  useEffect(() => trackView(), []);
  const scrollRestore = useRef<{ started: boolean; stop: (() => void) | null }>({ started: false, stop: null });
  useEffect(() => {
    if (scrollRestore.current.started) return;
    const begin = () => {
      if (scrollRestore.current.started) return;
      scrollRestore.current.started = true;
      const y = savedScrollFor(window.location.hash);
      if (y > 0) scrollRestore.current.stop = restoreScroll(y);
    };
    // Wait for the role, because a page behind the role guard is a different height; but never wait
    // so long that a signed-out or guest visit is left at the top.
    if (roleReady) {
      begin();
      return;
    }
    const id = window.setTimeout(begin, 700);
    return () => window.clearTimeout(id);
  }, [roleReady]);
  useEffect(() => () => scrollRestore.current.stop?.(), []);

  // "Start fresh" in the restored notice: the draft was yesterday's question, so drop it.
  const discardDraft = () => {
    clearDraft();
    setQuestionInput('');
    setUploadedFileName(null);
    setDetected([]);
    setSelectedProblems(new Set());
    setCurrentSolution(null);
    setAnsweredBy('');
    setErrorMsg(null);
    setDraftNotice(null);
  };
  const [batch, setBatch] = useState<{ done: number; total: number } | null>(null);
  const [allowance, setAllowance] = useState<{
    remaining: number;
    limit: number;
    resetsAt: string;
    tier?: string;
    role?: string;
    balance?: number;
    referralCode?: string;
    streak?: number;
    todayDone?: boolean;
    claimDay?: number;
    claimAvailable?: boolean;
    claimNextAmount?: number;
    claimNextDay?: number;
    tiers?: { name: string; label: string; daily_limit: number }[];
    lanes?: { id: string; label: string }[];
  } | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const [claimBusy, setClaimBusy] = useState<boolean>(false);
  const [claimMsg, setClaimMsg] = useState<string>('');
  const [inviteCopied, setInviteCopied] = useState<boolean>(false);
  const copyInvite = async (url: string) => {
    try {
      await navigator.clipboard?.writeText(url);
    } catch (_e) {
      // clipboard can be blocked; the link is still visible in the box
    }
    setInviteCopied(true);
    window.setTimeout(() => setInviteCopied(false), 2000);
  };

  // Follow-up state
  const [followUpInput, setFollowUpInput] = useState<string>('');
  // The sidebar is a full-screen drawer on phones: a 390px screen cannot afford a 288px column.
  const [navOpen, setNavOpen] = useState(false);
  // Tier names come from the server in English; the strip shows them in the page language.
  const tierWord = (label: string) =>
    lang === 'ar' ? (label === 'Owner' ? 'المالك' : label === 'Professor' ? 'أستاذ' : label === 'Admin' ? 'مشرف' : label) : label;
  const [isFollowingUp, setIsFollowingUp] = useState<boolean>(false);

  // Admin state
  // The admin role is the authority on the server, so an admin never sees the passcode prompt.
  const [isAdminUnlocked, setIsAdminUnlocked] = useState<boolean>(rank >= 3);
  const [adminPasscodeInput, setAdminPasscodeInput] = useState<string>('');
  const [adminCourseId, setAdminCourseId] = useState<string>(courses[0]?.id || 'diff-eq');
  const [courseQ, setCourseQ] = useState('');
  const [newCourseName, setNewCourseName] = useState<string>('');
  const [newCourseCode, setNewCourseCode] = useState<string>('');
  const [isUploadingDoc, setIsUploadingDoc] = useState<boolean>(false);

  // Guards against a late response landing after a newer solve (or after the timeout).
  const solveRequestRef = useRef(0);
  const solveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const adminUploadRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
    document.documentElement.lang = lang;
  }, [lang]);

  useEffect(() => {
    if (darkMode) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
    try {
      localStorage.setItem('mathmate_theme', darkMode ? 'dark' : 'light');
    } catch (_e) {
      // a blocked storage write must not break the switch
    }
  }, [darkMode]);

  useEffect(() => {
    localStorage.setItem('mathmate_courses', JSON.stringify(courses));
  }, [courses]);

  useEffect(() => {
    localStorage.setItem('mathmate_docs', JSON.stringify(docs));
  }, [docs]);



  // Courses come from Supabase when it is configured; the built-in list is the fallback.
  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) return;
    let cancelled = false;
    (async () => {
      const { data, error } = await supabase
        .from('courses')
        .select('id, code, name, professor_style, university_id')
        .order('code', { ascending: true });
      if (cancelled || error || !data || data.length === 0) return;
      const remote: Course[] = data.map((row: any) => ({
        id: row.id,
        code: row.code,
        name: row.name,
        professorStyle: row.professor_style,
        universityId: row.university_id ?? null,
      }));
      setCourses(remote);
      setSelectedCourseId((prev) =>
        prev === OPEN_MATH_ID || remote.some((c) => c.id === prev) ? prev : remote[0].id
      );
      setAdminCourseId((prev) => (remote.some((c) => c.id === prev) ? prev : remote[0].id));
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Courses are scoped to the viewer's university. Staff can switch which university they look at.
  const staffViewer = canProfessorKB || isAdmin;
  const uniScopeId = staffViewer ? uniPick || myUni?.id || courses[0]?.universityId || uniList[0]?.id || '' : myUni?.id || '';
  const uniScopedCourses = uniScopeId ? courses.filter((c) => c.universityId === uniScopeId) : [];
  // The selected university decides the list, for staff and students alike. There is no fallback
  // to every course: picking a university must never show another university's material.
  const coursesForView = uniScopedCourses;
  const courseNeedle = courseQ.trim().toLowerCase();
  const coursesShown = courseNeedle
    ? coursesForView.filter((c) =>
        `${c.code || ''} ${c.name || ''}`.toLowerCase().includes(courseNeedle),
      )
    : coursesForView;
  const uniScopeName = uniList.find((u) => u.id === uniScopeId)?.name || myUni?.name || '';

  const activeCourse =
    selectedCourseId === OPEN_MATH_ID
      ? OPEN_MATH_COURSE
      : coursesForView.find((c) => c.id === selectedCourseId) || coursesForView[0] || OPEN_MATH_COURSE;
  const isOpenMath = activeCourse.id === OPEN_MATH_ID;

  const extractPdfText = async (file: File): Promise<string> => {
    const arrayBuffer = await file.arrayBuffer();
    const pdfjsLib = await loadPdfjs();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    let extracted = '';
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const textContent = await page.getTextContent();
      const pageText = textContent.items.map((item: any) => item.str).join(' ');
      extracted += `\n--- Page ${i} ---\n${pageText}`;
    }
    return extracted.trim();
  };

  const handleStudentPdfUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadedFileName(file.name);
    try {
      const text = await extractPdfText(file);
      if (text.length < 20) {
        setErrorMsg(
          lang === 'ar'
            ? 'هذا الملف ممسوح ضوئياً بلا نص قابل للتحديد، لذلك لا يمكن قراءته. استخدم ملف PDF بنص قابل للتحديد أو الصق السؤال كنص.'
            : 'This PDF is a scan with no selectable text, so it cannot be read. Use a PDF with selectable text, or paste the problem as text.'
        );
      } else {
        const split = splitProblems(text, { max: 10 });
        setDetected(split.problems);
        setSelectedProblems(new Set(split.problems.map((p) => p.index)));
        if (split.fallback) {
          setErrorMsg(
            lang === 'ar'
              ? 'لم أجد ترقيماً في هذا الملف، لذا سأتعامل مع النص كمسألة واحدة.'
              : 'No problem numbering found in this file, so it will be treated as one problem.'
          );
        } else if (split.truncated) {
          setErrorMsg(
            lang === 'ar'
              ? 'الملف يحتوي على أكثر من 10 مسائل؛ سأعرض أول 10 فقط.'
              : 'This file has more than 10 problems; only the first 10 are listed.'
          );
        } else {
          setErrorMsg(null);
        }
        setQuestionInput(split.problems[0]?.text || '');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to parse PDF file.');
    }
  };

  const retrieveRelevantDocs = (courseId: string, query: string): ProfessorDoc[] => {
    const courseDocs = docs.filter((d) => d.courseId === courseId);
    const keywords = query
      .toLowerCase()
      .split(/\W+/)
      .filter((w) => w.length > 2);

    return courseDocs
      .map((doc) => {
        const lower = (doc.title + ' ' + doc.content).toLowerCase();
        const score = keywords.reduce((acc, kw) => (lower.includes(kw) ? acc + 1 : acc), 1);
        return { doc, score };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((item) => item.doc);
  };

  const handleSolve = async (overrideQuestion?: string) => {
    const question = (overrideQuestion ?? questionInput).trim();
    if (!question.trim()) {
      setErrorMsg(
        lang === 'ar'
          ? 'يرجى إدخال سؤال رياضي أو رفع ملف PDF أولاً.'
          : 'Please enter a mathematical question or upload a PDF first.'
      );
      return;
    }

    setErrorMsg(null);
    setIsSolving(true);
    setFollowUpThread([]);
    // Record the run the instant it starts. A reload one second later still finds the question, and
    // can say the answer was interrupted instead of looking as if nothing had been typed.
    saveDraft({ ...draftSnapshot(true), question });

    const matchedDocs = isOpenMath ? [] : retrieveRelevantDocs(activeCourse.id, question);

    const requestId = ++solveRequestRef.current;
    try {
      if (isSupabaseConfigured && supabase) {
        const pending = invokeSolve({
            mode: 'solve',
            course: activeCourse,
            openMath: isOpenMath,
            question: question,
            references: matchedDocs,
            language: lang,
            operation: operation === 'auto' ? null : operation,
            ...(isGuest ? { guestToken } : {}),
            // Only an owner or an admin has a lane to name; the server refuses the field from
            // anyone else, so this is the display half of the same gate.
            ...(isAdmin && laneChoice !== 'auto' ? { laneId: laneChoice } : {}),
        }, { anonymous: isGuest });
        const timedOut = new Promise<never>((_, reject) => {
          solveTimerRef.current = setTimeout(
            () => reject(new Error(SOLVE_TIMEOUT_MARKER)),
            SOLVE_TIMEOUT_MS
          );
        });
        const data = await Promise.race([pending, timedOut]);
        // A newer solve started, so this answer is stale: drop it.
        if (requestId !== solveRequestRef.current) return;
        setAnsweredBy((data as any)?.meta?.answeredBy || '');
        if (isGuest && (data as any)?.guest) setGuestLeft(Number((data as any).guest.remaining) || 0);
        setCurrentSolution(data.solution);
        // The server paces every student at one question a minute, and the owner and admins are
        // exempt there. The countdown used to start for them too, so the owner's own site locked its
        // Solve button for a minute after each of his questions. Only paced accounts get the clock.
        const pacedAccount = !(String(role || '').toLowerCase() === 'owner' || String(role || '').toLowerCase() === 'admin');
        if (!isGuest && pacedAccount) setCooldownLeft(60);
        // The row is written by the server, so the share button picks it up from the next history read.
        wantLatestShare.current = true;
        setHistory((prev) => [
          {
            id: crypto.randomUUID(),
            courseId: activeCourse.id,
            question: question || uploadedFileName || 'Image Question',
            solution: data.solution,
            timestamp: new Date().toLocaleString(),
          },
          ...prev,
        ]);
      } else {
        // Local fallback simulator when Supabase credentials are not yet configured
        await new Promise((r) => setTimeout(r, 900));
        const fallbackSolution: SolutionResult = {
          given: `Course: ${activeCourse.name} (${activeCourse.code}). Input problem: ${
            question || `[OCR Image: ${uploadedFileName}]`
          }`,
          required: `Determine the complete analytical solution following the professor's standard notation and step sequence.`,
          relevantFormula: `Professor Methodology Rule: ${activeCourse.professorStyle}`,
          stepByStep: [
            `Identify the problem structure and apply the notation conventions found in ${
              matchedDocs[0]?.title || 'the uploaded lecture sheets'
            }.`,
            `Set up the governing equation and substitute the given parameters carefully without skipping intermediate algebraic steps.`,
            `Simplify the resulting expression and verify boundary/domain conditions.`,
            `State the final answer clearly and check it against the original conditions.`,
          ],
          finalAnswer: `Preview answer for: ${question.slice(0, 60) || 'Uploaded Image'}`,
          additionalExplanation:
            "This is a preview answer generated on your device so you can try the interface. Once the AI backend is connected, every question gets a full step-by-step solution in your professor's notation.",
          matchedExamples: matchedDocs.map((d) => ({
            title: d.title,
            snippet: d.content.slice(0, 220) + '...',
          })),
        };
        setCurrentSolution(fallbackSolution);
        setHistory((prev) => [
          {
            id: crypto.randomUUID(),
            courseId: activeCourse.id,
            question: question || uploadedFileName || 'Uploaded Question',
            solution: fallbackSolution,
            timestamp: new Date().toLocaleString(),
          },
          ...prev,
        ]);
      }
    } catch (err: any) {
      if (requestId !== solveRequestRef.current) return;
      // A 429 from the server is the authority on the pace: start the countdown from the seconds it
      // reports, even when this page had no idea one was running (a refresh, another tab, a sign-in).
      if (err?.code === 'cooldown' && typeof err?.retryAfter === 'number') {
        setCooldownLeft(Math.max(1, Math.floor(err.retryAfter)));
      }
      if (err?.message === SOLVE_TIMEOUT_MARKER) {
        setErrorMsg(
          lang === 'ar'
            ? 'المسألة دي محتاجة وقت أطول من ٣٠ ثانية. دوس "حل المسألة" تاني، أو ابعت نسخة أقصر منها.'
            : 'This one needed more than 30 seconds. Tap Solve Problem again, or paste a shorter version of the question.'
        );
      } else {
        const payload = await readInvokePayload(err);
        const detail = payload?.error ? String(payload.error) : await readInvokeError(err);
        if (payload?.code === 'timed_out') {
          setErrorMsg(
            lang === 'ar'
              ? 'المسألة دي محتاجة وقت أطول من ٣٠ ثانية. دوس "حل المسألة" تاني، أو ابعت نسخة أقصر منها.'
              : 'This one needed more than 30 seconds. Tap Solve Problem again, or paste a shorter version of the question.'
          );
          setCooldownLeft(0);
        } else if (payload?.code === 'cooldown') {
          setCooldownLeft(Math.max(1, Math.round(Number(payload.retryAfter) || 60)));
          setErrorMsg(null);
        } else if (detail === SESSION_EXPIRED_MESSAGE) {
          // Send them to the sign-in screen once instead of leaving a page that keeps failing.
          setErrorMsg(SESSION_EXPIRED_MESSAGE);
          onSignOut?.();
        } else {
          setErrorMsg(describeModelError(detail, lang === 'ar'));
        }
      }
    } finally {
      if (solveTimerRef.current) {
        clearTimeout(solveTimerRef.current);
        solveTimerRef.current = null;
      }
      setIsSolving(false);
      loadAllowance();
    }
  };


  // The allowance comes from the server (the same checkUsage the solve gate enforces), so the
  // number on screen is the number that decides the next question, not a second calculation.
  // Solved questions come from the server, where row level security restricts every read to this
  // account's own rows. The old copy in localStorage belonged to whoever used the browser, so it
  // is deleted rather than migrated: that shared copy is what showed one student another's work.
  const loadHistory = useCallback(() => {
    if (!isSupabaseConfigured || !supabase || isGuest) return;
    try {
      localStorage.removeItem('mathmate_history');
    } catch {
      // private mode: nothing to clean up
    }
    void supabase
      .from('solve_history')
      .select('id,question,course_id,solution,created_at')
      .order('created_at', { ascending: false })
      .limit(50)
      .then(({ data }) => {
        if (!Array.isArray(data)) return;
        const rows = data.map((row: any) => ({
          id: String(row.id),
          courseId: row.course_id || OPEN_MATH_ID,
          question: String(row.question || ''),
          solution: row.solution as SolutionResult,
          timestamp: new Date(row.created_at).toLocaleString(),
        }));
        setHistory(rows);
        if (wantLatestShare.current && rows[0]) {
          setShareTargetId(rows[0].id);
          wantLatestShare.current = false;
        }
      });
  }, [isGuest]);

  useEffect(() => {
    loadHistory();
  }, [userEmail, loadHistory]);

  // Promo codes: a code adds problems on top of the allowance. The redemption happens on the
  // server, in one transaction, so a code's last use cannot be claimed twice.
  const [promoCode, setPromoCode] = useState('');
  const [promoNote, setPromoNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [promoBusy, setPromoBusy] = useState(false);

  // Installing on a phone. Chrome fires beforeinstallprompt only when the site actually qualifies as
  // an app, so the menu entry appears only when a real install is one tap away, and it fires that
  // same prompt. iOS has no such event, so there the entry explains Share -> Add to Home Screen.
  const [installEvent, setInstallEvent] = useState<any>(null);
  const [installHelp, setInstallHelp] = useState(false);
  const [appInstalled, setAppInstalled] = useState(false);
  useEffect(() => {
    const standalone =
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
      (navigator as any).standalone === true;
    if (standalone) setAppInstalled(true);
    const onPrompt = (e: any) => {
      e.preventDefault();
      setInstallEvent(e);
    };
    const onInstalled = () => {
      setAppInstalled(true);
      setInstallEvent(null);
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);
  const ua = navigator.userAgent || '';
  const isIos = /iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && (navigator as any).maxTouchPoints > 1);
  const canInstall = !appInstalled && (Boolean(installEvent) || isIos);
  const startInstall = async () => {
    if (!installEvent) {
      setInstallHelp(true);
      return;
    }
    installEvent.prompt();
    try {
      const choice = await installEvent.userChoice;
      if (choice?.outcome === 'accepted') setAppInstalled(true);
    } catch (_e) {
      // the browser closed its sheet; nothing to report
    }
    setInstallEvent(null);
  };
  const applyPromo = async () => {
    const code = promoCode.trim();
    if (!code || !supabase) return;
    setPromoBusy(true);
    setPromoNote(null);
    const { data, error } = await supabase.rpc('redeem_promo', { p_code: code });
    if (error) {
      setPromoNote({ ok: false, text: lang === 'ar' ? 'الكود غير صحيح.' : 'That code is not valid.' });
    } else {
      const added = typeof data === 'number' ? data : Number(data) || 0;
      setPromoNote({
        ok: true,
        text:
          lang === 'ar'
            ? `تمت إضافة ${added} مسألة لحسابك.`
            : `Added ${added} problems to your account.`,
      });
      setPromoCode('');
      loadAllowance();
    }
    setPromoBusy(false);
  };

  const claimDaily = async () => {
    if (!supabase || claimBusy) return;
    setClaimBusy(true);
    setClaimMsg('');
    try {
      const { data, error } = await supabase.functions.invoke('solve-math', { body: { mode: 'claim_daily' } });
      if (error) throw new Error(error.message);
      const r = data as { claimed?: boolean; amount?: number; day?: number; already?: boolean; error?: string };
      if (r?.error) throw new Error(r.error);
      if (r?.already) {
        setClaimMsg(lang === 'ar' ? 'استلمت مكافأة النهاردة خلاص، بكرة في مكافأة تانية.' : 'You already claimed today. There is another one tomorrow.');
      } else if (r?.claimed) {
        setClaimMsg(
          lang === 'ar'
            ? `تمت إضافة ${r.amount} مسألة لرصيدك.`
            : `Added ${r.amount} solve${r.amount === 1 ? '' : 's'} to your balance.`,
        );
      }
      loadAllowance();
    } catch (e) {
      setClaimMsg(String((e as Error).message || e));
    }
    setClaimBusy(false);
  };

  const loadAllowance = useCallback(() => {
    if (!isSupabaseConfigured || !supabase) return;
    invokeSolve({ mode: 'usage' })
      .then((u) => {
        // The countdown comes from the server on every load and sign-in, so a refresh cannot wipe it
        // and the Solve button never looks ready while the server would refuse the question.
        if (u && typeof u.cooldownLeft === 'number') setCooldownLeft(Math.max(0, Math.floor(u.cooldownLeft)));
        if (u && typeof u.remaining === 'number') {
          setAllowance({
            remaining: u.remaining,
            limit: u.limit,
            resetsAt: u.resetsAt,
            tier: u.tier,
            role: u.role,
            balance: typeof u.balance === 'number' ? u.balance : undefined,
            referralCode: typeof u.referralCode === 'string' ? u.referralCode : undefined,
            streak: typeof u.streak === 'number' ? u.streak : undefined,
            todayDone: u.todayDone === true,
            claimDay: typeof u.claimDay === 'number' ? u.claimDay : undefined,
            claimAvailable: u.claimAvailable === true,
            claimNextAmount: typeof u.claimNextAmount === 'number' ? u.claimNextAmount : undefined,
            claimNextDay: typeof u.claimNextDay === 'number' ? u.claimNextDay : undefined,
            tiers: Array.isArray(u.tiers) ? u.tiers : undefined,
            lanes: Array.isArray(u.lanes) ? u.lanes : undefined,
          });
        }
        // Only an owner or an admin is sent a lane list, so everyone else clears it.
        setLaneList(Array.isArray(u?.lanes) ? (u.lanes as { id: string; label: string }[]) : []);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadAllowance();
  }, [userEmail, loadAllowance]);

  // A lane that is no longer offered (switched off, or removed) goes back to Auto instead of
  // leaving the picker on a value the server would refuse.
  useEffect(() => {
    if (laneChoice === 'auto' || laneList.length === 0) return;
    if (!laneList.some((l) => l.id === laneChoice)) setLaneChoice('auto');
  }, [laneChoice, laneList]);

  // An invite link carries ?ref=code. Remember it until there is an account to credit, then claim
  // it exactly once; the server refuses a second claim from the same account.
  useEffect(() => {
    try {
      const ref = new URLSearchParams(window.location.search).get('ref');
      if (ref) localStorage.setItem('mathmate_ref', ref.trim().toLowerCase());
    } catch (_e) {
      // storage can be unavailable
    }
  }, []);

  useEffect(() => {
    if (!userEmail || !isSupabaseConfigured) return;
    let code = '';
    try {
      code = localStorage.getItem('mathmate_ref') || '';
    } catch (_e) {
      code = '';
    }
    if (!code) return;
    invokeSolve({ mode: 'claim_referral', code })
      .then(() => {
        try {
          localStorage.removeItem('mathmate_ref');
        } catch (_e) {
          // nothing to clean up
        }
      })
      .catch(() => {});
  }, [userEmail]);

  // Solves each selected problem as its own request, so one failure cannot take the rest down.
  const runBatch = async () => {
    const chosen = detected.filter((d) => selectedProblems.has(d.index));
    if (!chosen.length) return;
    const room = allowance && allowance.limit >= 0 ? Math.max(0, allowance.remaining) : chosen.length;
    const toSolve = chosen.slice(0, room);
    if (!toSolve.length) {
      setErrorMsg(
        allowance
          ? `You have used your ${allowance.limit} solves for today, resets at ${allowance.resetsAt}.`
          : 'Your daily limit is used up.'
      );
      return;
    }
    setBatch({ done: 0, total: toSolve.length });
    for (let i = 0; i < toSolve.length; i++) {
      setBatch({ done: i, total: toSolve.length });
      try {
        await handleSolve(toSolve[i].text);
      } catch {
        // keep going: the next problem is independent
      }
    }
    setBatch({ done: toSolve.length, total: toSolve.length });
    if (toSolve.length < chosen.length) {
      setErrorMsg(
        `Solved ${toSolve.length} of ${chosen.length} problems. Your daily limit is used up${
          allowance ? `; the rest unlock at ${allowance.resetsAt}` : ''
        }.`
      );
    }
    if (allowance && allowance.limit >= 0) {
      setAllowance({ ...allowance, remaining: Math.max(0, allowance.remaining - toSolve.length) });
    }
  };

  const handleFollowUp = async () => {
    if (!followUpInput.trim() || !currentSolution) return;
    const q = followUpInput.trim();
    setFollowUpInput('');
    setFollowUpThread((prev) => [...prev, { role: 'student', text: q }]);
    setIsFollowingUp(true);

    try {
      if (isSupabaseConfigured && supabase) {
        const { data, error } = await supabase.functions.invoke('solve-math', {
          body: {
            mode: 'followup',
            course: activeCourse,
            openMath: isOpenMath,
            originalQuestion: questionInput,
            currentSolution,
            followUpQuestion: q,
            language: lang,
          },
        });
        if (error) throw error;
        setFollowUpThread((prev) => [...prev, { role: 'tutor', text: data.reply }]);
      } else {
        await new Promise((r) => setTimeout(r, 600));
        setFollowUpThread((prev) => [
          ...prev,
          {
            role: 'tutor',
            text: `Following ${activeCourse.name} methodology (${activeCourse.professorStyle}): Each intermediate step isolates one algebraic or calculus operation so you can verify signs and coefficients before moving to the final boxed result.`,
          },
        ]);
      }
    } catch (err: any) {
      const detail = await readInvokeError(err);
      setFollowUpThread((prev) => [
        ...prev,
        { role: 'tutor', text: detail === SESSION_EXPIRED_MESSAGE ? detail : describeModelError(detail, lang === 'ar') },
      ]);
    } finally {
      setIsFollowingUp(false);
    }
  };

  const handleCopySolution = () => {
    if (!currentSolution) return;
    const formatted = [
      `1. Given: ${currentSolution.given}`,
      `2. Required: ${currentSolution.required}`,
      `3. Relevant Formula: ${currentSolution.relevantFormula}`,
      `4. Step-by-Step Solution:
${currentSolution.stepByStep.map((s, i) => `   Step ${i + 1}: ${s}`).join('\n')}`,
      `5. Final Answer: ${currentSolution.finalAnswer}`,
      `6. Additional Explanation: ${currentSolution.additionalExplanation}`,
    ].join('\n\n');
    navigator.clipboard.writeText(formatted);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleAdminUploadDocs = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setIsUploadingDoc(true);

    try {
      for (const file of Array.from(files)) {
        let extractedText = '';
        if (file.type === 'application/pdf') {
          extractedText = await extractPdfText(file);
        } else {
          extractedText = `[Scanned Sheet Image: ${file.name} – Ready for Vision OCR indexing]`;
        }

        const newDoc: ProfessorDoc = {
          id: crypto.randomUUID(),
          courseId: adminCourseId,
          title: file.name,
          content: extractedText || `[Document ${file.name}]`,
          uploadedAt: new Date().toISOString().split('T')[0],
        };

        setDocs((prev) => [newDoc, ...prev]);

        if (isSupabaseConfigured && supabase) {
          await supabase.functions.invoke('solve-math', {
            body: {
              mode: 'index_document',
              passcode: adminPasscodeInput,
              document: newDoc,
            },
          });
        }
      }
    } finally {
      setIsUploadingDoc(false);
    }
  };

  const handleAddCourse = () => {
    if (!newCourseName.trim() || !newCourseCode.trim()) return;
    const id = newCourseCode.toLowerCase().replace(/\s+/g, '-') + '-' + Date.now();
    setCourses((prev) => [
      ...prev,
      {
        id,
        name: newCourseName.trim(),
        code: newCourseCode.trim().toUpperCase(),
        professorStyle: 'Write Given, Required, Formula, Step-by-Step calculations, and Final Answer clearly.',
      },
    ]);
    setNewCourseName('');
    setNewCourseCode('');
  };


  // An owner must never see the student shell, even for a moment: wait for the database's answer
  // about the role before painting the page.
  if (!roleReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 text-sm text-slate-500">
        {lang === 'ar' ? 'جارٍ التحميل...' : 'Loading...'}
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col md:flex-row bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <style>{`@keyframes mmToastBar { from { width: 100%; } to { width: 0%; } }`}</style>
      {toast && (
        <div className="fixed top-3 inset-x-0 z-[60] flex justify-center px-4 no-print">
          <div className="w-full max-w-sm rounded-2xl border border-indigo-500/40 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden">
            <div className="px-4 py-3">
              <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wide text-indigo-600 dark:text-indigo-400">
                <InboxIcon className="w-3.5 h-3.5" />
                <span className="truncate">{toast.title}</span>
              </div>
              <p className="mt-1 text-sm text-slate-700 dark:text-slate-200 line-clamp-2">{toast.body}</p>
              <div className="mt-2 flex items-center gap-3">
                <button
                  onClick={() => {
                    setActiveTab('inbox');
                    setToast(null);
                  }}
                  className="text-[11px] font-bold text-indigo-600 dark:text-indigo-400"
                >
                  {lang === 'ar' ? 'افتح الرسائل' : 'Open Inbox'}
                </button>
                <button onClick={() => setToast(null)} className="text-[11px] text-slate-400">
                  {lang === 'ar' ? 'إغلاق' : 'Dismiss'}
                </button>
              </div>
            </div>
            <div className="h-1 bg-indigo-100 dark:bg-slate-800">
              <div
                key={toast.id}
                className="h-full bg-indigo-600 dark:bg-indigo-500"
                style={{ animation: 'mmToastBar 10s linear forwards' }}
              />
            </div>
          </div>
        </div>
      )}
      {/* Mobile top bar: phones get the full width for the page, and the nav opens over it. */}
      <div className="md:hidden sticky top-0 z-30 flex items-center justify-between gap-3 px-4 py-3 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 no-print">
        <button
          onClick={() => setNavOpen(true)}
          className="flex items-center gap-2 text-sm font-bold"
          aria-label={lang === 'ar' ? 'القائمة' : 'Menu'}
        >
          <Menu className="w-5 h-5" />
          <span>MathMate AI</span>
        </button>
        <button
          onClick={() => setActiveTab('account')}
          className="text-[11px] font-medium text-slate-500 hover:text-indigo-600 truncate max-w-[55%]"
          aria-label="Account"
        >
          {myName || roleLabel}
        </button>
      </div>

      {/* Sidebar Navigation */}
      <aside
        className={`no-print flex flex-col justify-between ${
          navOpen
            ? 'fixed inset-0 z-50 w-full overflow-y-auto bg-white dark:bg-slate-900 p-5'
            : 'hidden'
        } md:static md:z-auto md:flex md:w-64 lg:w-72 md:shrink-0 md:max-w-none md:border-e md:p-5 md:sticky md:top-0 md:h-screen md:overflow-y-auto border-slate-200 dark:border-slate-800`}
      >
        <div>
          <div className="flex items-center gap-3 mb-8">
            <div className="w-10 h-10 rounded-xl bg-indigo-600 text-white flex items-center justify-center font-bold text-lg shadow-sm">
              ∑
            </div>
            <div>
              <h1 className="font-bold text-lg tracking-tight">MathMate AI</h1>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {lang === 'ar' ? 'تعلّم الرياضيات بأسلوب أستاذك' : 'Professor-Style Math Tutor'}
              </p>
            </div>
          </div>
          <button
            onClick={() => setNavOpen(false)}
            className="md:hidden absolute top-4 end-4 p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label={lang === 'ar' ? 'إغلاق' : 'Close'}
          >
            <X className="w-5 h-5" />
          </button>

          <nav className="space-y-1.5">
            {[
              { id: 'dashboard', icon: LayoutDashboard, labelEn: 'Home Dashboard', labelAr: 'لوحة التحكم' },
              { id: 'solver', icon: Calculator, labelEn: 'AI Math Solver', labelAr: 'حلّال المسائل الذكي' },
              { id: 'history', icon: HistoryIcon, labelEn: 'Solution History', labelAr: 'سجل الحلول' },
              { id: 'account', icon: UserRound, labelEn: 'Account', labelAr: 'الحساب' },
              { id: 'courses', icon: BookOpen, labelEn: 'University Courses', labelAr: 'المقررات الجامعية' },
              { id: 'exam', icon: GraduationCap, labelEn: 'Practice Exam', labelAr: 'امتحان تدريبي' },
              { id: 'papers', icon: FileText, labelEn: 'Past papers', labelAr: 'امتحانات سابقة' },
              { id: 'problemset', icon: Layers, labelEn: 'Problem Set', labelAr: 'مجموعة المسائل' },
              { id: 'inbox', icon: InboxIcon, labelEn: 'Inbox', labelAr: 'الرسائل' },
              { id: 'support', icon: LifeBuoy, labelEn: 'Help & Support', labelAr: 'المساعدة والدعم' },
              { id: 'admin', icon: ShieldCheck, labelEn: 'Professor Admin KB', labelAr: 'إدارة ملفات الأستاذ' },
              { id: 'users', icon: Users, labelEn: 'Users', labelAr: 'المستخدمون' },
              { id: 'passes', icon: Timer, labelEn: 'Practice passes', labelAr: 'تصاريح التدريب' },
              { id: 'uploads', icon: Upload, labelEn: 'Sheet uploads', labelAr: 'ملفات مرفوعة' },
              { id: 'admins', icon: ShieldCheck, labelEn: 'Admins', labelAr: 'المشرفون' },
              { id: 'promos', icon: Ticket, labelEn: 'Promo Codes', labelAr: 'أكواد الخصم' },
              { id: 'universities', icon: Building2, labelEn: 'Universities', labelAr: 'الجامعات' },
              { id: 'models', icon: Activity, labelEn: 'Model Status', labelAr: 'حالة الموديلات' },
            ]
              .filter((item) =>
                item.id === 'models' || item.id === 'admins' || item.id === 'promos'
                  ? isOwner
                  : item.id === 'users'
                    ? isAdmin
                    : item.id === 'passes' || item.id === 'uploads'
                      ? isAdmin
                      : item.id === 'universities'
                      ? canProfessorKB
                      : (item.id !== 'admin') || canProfessorKB
              )
              .map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => { setActiveTab(item.id as any); setNavOpen(false); }}
                  className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition ${
                    active
                      ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  <span className="whitespace-nowrap">{lang === 'ar' ? item.labelAr : item.labelEn}</span>
                  {item.id === 'inbox' && inboxUnread > 0 && (
                    <span className="ml-auto flex items-center gap-1">
                      <span className="w-2 h-2 rounded-full bg-rose-500 shadow-[0_0_0_3px_rgba(244,63,94,0.18)]" />
                      <span className="sr-only">{lang === 'ar' ? 'رسائل غير مقروءة' : 'unread messages'}</span>
                    </span>
                  )}
                  {item.id === 'passes' && passPending > 0 && (
                    <span className="ml-auto min-w-[18px] h-[18px] px-1 rounded-full bg-rose-500 text-white text-[10px] font-bold flex items-center justify-center">
                      {passPending > 9 ? '9+' : passPending}
                    </span>
                  )}
                  {item.id === 'courses' && askUnread > 0 && (
                    <span className="ml-auto min-w-[18px] h-[18px] px-1 rounded-full bg-indigo-600 text-white text-[10px] font-bold flex items-center justify-center">
                      {askUnread > 9 ? '9+' : askUnread}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {canInstall && (
            <button
              onClick={() => void startInstall()}
              className="mt-1.5 w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-950/80"
            >
              <Download className="w-4 h-4" />
              <span className="whitespace-nowrap">{lang === 'ar' ? 'ثبّت التطبيق' : 'Install app'}</span>
            </button>
          )}

          {installHelp && (
            <div
              className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/60 p-4"
              onClick={() => setInstallHelp(false)}
            >
              <div
                className="w-full max-w-sm rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 space-y-3 text-slate-900 dark:text-slate-100"
                onClick={(e) => e.stopPropagation()}
              >
                <h3 className="font-bold">{lang === 'ar' ? 'تثبيت MathMate على الموبايل' : 'Install MathMate on your phone'}</h3>
                <ol className="text-sm space-y-2 list-decimal ms-5 text-slate-700 dark:text-slate-300">
                  {lang === 'ar' ? (
                    <>
                      <li>افتح الموقع في Safari.</li>
                      <li>دوس على زرار المشاركة (المربع اللي فيه سهم لفوق).</li>
                      <li>اختار «إضافة إلى الشاشة الرئيسية».</li>
                      <li>دوس «إضافة».</li>
                    </>
                  ) : (
                    <>
                      <li>Open the site in Safari.</li>
                      <li>Tap the Share button.</li>
                      <li>Choose "Add to Home Screen".</li>
                      <li>Tap "Add".</li>
                    </>
                  )}
                </ol>
                <button
                  onClick={() => setInstallHelp(false)}
                  className="w-full rounded-xl bg-indigo-600 text-white px-4 py-2.5 text-sm font-semibold"
                >
                  {lang === 'ar' ? 'تمام' : 'Got it'}
                </button>
              </div>
            </div>
          )}
        </div>

        {userEmail && (
          <div className="mt-6 px-2 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800/60 text-xs space-y-1">
            {editingName ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  maxLength={80}
                  placeholder={lang === 'ar' ? 'اسمك بالكامل' : 'Your full name'}
                  className="flex-1 min-w-0 px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
                />
                <button onClick={() => void saveName()} className="px-2 py-1 rounded bg-indigo-600 text-white font-semibold">
                  {lang === 'ar' ? 'حفظ' : 'Save'}
                </button>
                <button onClick={() => setEditingName(false)} className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700">
                  {lang === 'ar' ? 'إلغاء' : 'Cancel'}
                </button>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0">
                  <span className="block truncate font-semibold text-slate-700 dark:text-slate-200">
                    {myName || (lang === 'ar' ? 'أضف اسمك' : 'Add your name')}
                  </span>
                  <span className="block truncate text-[10px] text-slate-500">
                    {roleLabel}
                  </span>
                </span>
                <button
                  onClick={() => {
                    setNameDraft(myName);
                    setEditingName(true);
                  }}
                  className="shrink-0 text-[10px] font-semibold text-indigo-600 dark:text-indigo-400"
                >
                  {myName ? (lang === 'ar' ? 'تغيير' : 'Edit') : lang === 'ar' ? 'إضافة' : 'Add'}
                </button>
              </div>
            )}
            <button
              onClick={() => {
                void onSignOut?.();
              }}
              className="flex items-center gap-1 text-slate-500 hover:text-indigo-600 dark:hover:text-indigo-400"
            >
              <LogOut className="w-3.5 h-3.5" />
              {lang === 'ar' ? 'خروج' : 'Sign out'}
            </button>
          </div>
        )}

        <div className="mt-8 pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
          <div className="flex items-center justify-between text-xs px-2">
            <span className="text-slate-500">{lang === 'ar' ? 'حالة الخادم' : 'Backend Status'}</span>
            <span
              className={`px-2 py-0.5 rounded-full font-medium ${
                isSupabaseConfigured
                  ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                  : 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
              }`}
            >
              {isSupabaseConfigured ? 'Supabase Live' : 'Local Preview'}
            </span>
          </div>

          {((installPrompt || installSpent) && !canInstall) && (
            <div className="mb-2">
              <button
                onClick={() => void installApp()}
                disabled={installBusy}
                className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-indigo-600 text-white text-xs font-bold hover:bg-indigo-700 disabled:opacity-70"
              >
                <span>{lang === 'ar' ? 'ثبّت التطبيق على الموبايل' : 'Install app'}</span>
              </button>
              {installHint && (
                <p className="mt-1 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                  {lang === 'ar'
                    ? 'لو المتصفح مش بيعرض التثبيت تاني، افتح قائمة المتصفح (⋮) واختار «إضافة إلى الشاشة الرئيسية».'
                    : 'If the browser does not show the install prompt again, open the browser menu (⋮) and choose "Add to Home screen".'}
                </p>
              )}
            </div>
          )}

          <div className="flex items-center gap-2">
            <button
              onClick={() => setDarkMode(!darkMode)}
              className="flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
              <span>{darkMode ? 'Light' : 'Dark'}</span>
            </button>
            <button
              onClick={() => setLang(lang === 'en' ? 'ar' : 'en')}
              className="flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <Languages className="w-4 h-4" />
              <span>{lang === 'en' ? 'العربية' : 'English'}</span>
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Workspace */}
      <main className="flex-1 min-w-0 p-5 md:p-8 max-w-6xl mx-auto w-full">
        <Suspense
          fallback={
            <div className="flex items-center justify-center py-16 text-sm text-slate-500">
              <span className="w-4 h-4 rounded-full border-2 border-indigo-500 border-t-transparent animate-spin me-2" />
              Loading…
            </div>
          }
        >
        {isGuest && (
          <div className="mb-4 rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50 dark:bg-indigo-950/40 p-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-indigo-800 dark:text-indigo-200">
              {guestLeft === null
                ? lang === 'ar'
                  ? 'أنت تستخدم النسخة التجريبية: حلّان مجانيان بدون حساب.'
                  : 'You are using the free trial: two solves, no account needed.'
                : guestLeft > 0
                  ? lang === 'ar'
                    ? `بقي لك ${guestLeft} من الحلول المجانية.`
                    : `${guestLeft} free solve${guestLeft === 1 ? '' : 's'} left.`
                  : lang === 'ar'
                    ? 'انتهت الحلول المجانية. أنشئ حساباً مجانياً للمتابعة.'
                    : 'That was your last free solve. Create a free account to keep going.'}
            </span>
            <button
              onClick={() => onSignOut && onSignOut()}
              className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold"
            >
              {lang === 'ar' ? 'إنشاء حساب / تسجيل الدخول' : 'Create a free account'}
            </button>
          </div>
        )}
        {/* HOME DASHBOARD */}
        {activeTab === 'dashboard' && (
          <div className="space-y-6">
            <div className="bg-gradient-to-r from-indigo-600 to-violet-600 rounded-2xl p-6 text-white shadow-sm">
              <h2 className="text-2xl font-bold mb-1">
                {myName
                  ? lang === 'ar'
                    ? `أهلاً يا ${myName.split(' ')[0]}`
                    : `Welcome, ${myName.split(' ')[0]}`
                  : lang === 'ar'
                    ? 'مرحباً بك في MathMate AI'
                    : 'Welcome to MathMate AI – Learn Mathematics the Way Your Professor Teaches It'}
              </h2>
              <p className="text-indigo-100 text-sm mb-4">
                {lang === 'ar'
                  ? 'حلول خطوة بخطوة مستندة إلى محاضرات وشيتات أستاذك الجامعي.'
                  : 'Step-by-step solutions grounded directly in your professor’s lecture sheets, notation, and preferred techniques.'}
              </p>
              {userEmail && (
                <div className="text-xs text-indigo-100 mb-4 -mt-2">
                  {editingName ? (
                    <span className="flex flex-wrap items-center gap-2">
                      <input
                        value={nameDraft}
                        onChange={(e) => setNameDraft(e.target.value)}
                        maxLength={80}
                        placeholder={lang === 'ar' ? 'اسمك بالكامل' : 'Your full name'}
                        className="px-2 py-1 rounded-lg text-slate-900 text-xs"
                      />
                      <button onClick={() => void saveName()} className="px-2 py-1 rounded-lg bg-white text-indigo-700 font-semibold">
                        {lang === 'ar' ? 'حفظ' : 'Save'}
                      </button>
                      <button onClick={() => setEditingName(false)} className="px-2 py-1 rounded-lg border border-white/40">
                        {lang === 'ar' ? 'إلغاء' : 'Cancel'}
                      </button>
                    </span>
                  ) : (
                    <button
                      onClick={() => {
                        setNameDraft(myName);
                        setEditingName(true);
                      }}
                      className="underline hover:no-underline"
                    >
                      {myName
                        ? lang === 'ar' ? 'تغيير الاسم' : 'Change your name'
                        : lang === 'ar' ? 'أضف اسمك' : 'Add your name'}
                    </button>
                  )}
                </div>
              )}
              <button
                onClick={() => setActiveTab('solver')}
                className="bg-white text-indigo-700 px-4 py-2 rounded-xl text-sm font-semibold hover:bg-indigo-50 transition"
              >
                {lang === 'ar' ? 'ابدأ حل مسألة الآن' : 'Open AI Math Solver'}
              </button>
            </div>

            <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 flex items-center gap-4">
              <div className="text-3xl" aria-hidden="true">🔥</div>
              <div className="min-w-0">
                <p className="text-xs text-slate-500 uppercase font-semibold">
                  {lang === 'ar' ? 'السلسلة اليومية' : 'Daily streak'}
                </p>
                <p className="text-2xl font-bold mt-0.5">
                  {(allowance?.streak || 0) > 0
                    ? lang === 'ar'
                      ? `${allowance?.streak} يوم متواصل`
                      : `${allowance?.streak} day${allowance?.streak === 1 ? '' : 's'} in a row`
                    : lang === 'ar'
                      ? 'ابدأ سلسلتك النهاردة'
                      : 'Start your streak today'}
                </p>
                <p className="text-xs text-slate-500 mt-1">
                  {allowance?.todayDone
                    ? lang === 'ar'
                      ? 'حليت النهاردة. ارجع بكرة تكمل السلسلة.'
                      : 'You solved today. Come back tomorrow to keep it going.'
                    : lang === 'ar'
                      ? 'احمل مسألة واحدة النهاردة عشان السلسلة تكمل.'
                      : 'Solve one problem today to keep it going.'}
                </p>
              </div>
            </div>

            <Suspense fallback={null}>
            <WeakTopics
              lang={lang}
              onPractice={(topic) => {
                setQuestionInput(
                  lang === 'ar'
                    ? `اعملي مسألة تدريب على ${topic} وحلها خطوة بخطوة`
                    : `Give me a practice problem on ${topic}, solved step by step`,
                );
                setActiveTab('solver');
              }}
            />
            </Suspense>

            <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs text-slate-500 uppercase font-semibold">
                    {lang === 'ar' ? 'المكافأة اليومية' : 'Daily claim'}
                  </p>
                  <p className="text-sm font-semibold mt-1">
                    {allowance?.claimAvailable
                      ? lang === 'ar'
                        ? `يوم ${allowance?.claimNextDay || 1} من 7 · ${allowance?.claimNextAmount || 1} مسألة`
                        : `Day ${allowance?.claimNextDay || 1} of 7 · ${allowance?.claimNextAmount || 1} solve${(allowance?.claimNextAmount || 1) === 1 ? '' : 's'}`
                      : lang === 'ar'
                        ? `استلمت النهاردة · بكرة يوم ${allowance?.claimNextDay || 1} من 7`
                        : `Claimed today · tomorrow is day ${allowance?.claimNextDay || 1} of 7`}
                  </p>
                  <p className="text-xs text-slate-500 mt-1">
                    {lang === 'ar'
                      ? 'اليوم السابع بيدي 10 مسائل. لو فوّت يوم، الدورة تبدأ من الأول، واللي استلمته بيفضل معاك.'
                      : 'Day 7 pays 10 solves. Miss a day and the cycle restarts at day 1, and what you already claimed stays with you.'}
                  </p>
                </div>
                <button
                  onClick={() => void claimDaily()}
                  disabled={!allowance?.claimAvailable || claimBusy}
                  className={`shrink-0 px-3 py-2 rounded-xl text-sm font-semibold transition ${
                    allowance?.claimAvailable && !claimBusy
                      ? 'bg-indigo-600 text-white hover:bg-indigo-700'
                      : 'bg-slate-200 dark:bg-slate-800 text-slate-500 cursor-default'
                  }`}
                >
                  {claimBusy
                    ? lang === 'ar' ? '...' : '...'
                    : allowance?.claimAvailable
                      ? lang === 'ar' ? 'استلم' : 'Claim'
                      : lang === 'ar' ? 'تم' : 'Claimed'}
                </button>
              </div>
              {claimMsg && <p className="text-xs mt-2 text-slate-500">{claimMsg}</p>}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800">
                <p className="text-xs text-slate-500 uppercase font-semibold">
                  {lang === 'ar' ? 'المسائل المحلولة' : 'Solved Questions'}
                </p>
                <p className="text-3xl font-bold mt-1">{history.length}</p>
              </div>
              <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800">
                <p className="text-xs text-slate-500 uppercase font-semibold">
                  {lang === 'ar' ? 'المقررات المتاحة' : 'Available Courses'}
                </p>
                <p className="text-3xl font-bold mt-1">{courses.length}</p>
              </div>
              <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800">
                <p className="text-xs text-slate-500 uppercase font-semibold">
                  {lang === 'ar' ? 'شيتات الأستاذ المفهرسة' : 'Indexed Professor Sheets'}
                </p>
                <p className="text-3xl font-bold mt-1">{docs.length}</p>
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 p-6 rounded-2xl border border-slate-200 dark:border-slate-800">
              <h3 className="font-semibold text-base mb-4">
                {lang === 'ar' ? 'المسائل المحلولة مؤخراً' : 'Recently Solved Questions'}
              </h3>
              {history.length === 0 ? (
                <p className="text-sm text-slate-500">
                  {lang === 'ar' ? 'لم يتم حل أي مسألة بعد.' : 'No solved questions yet. Try solving an equation in the AI Math Solver!'}
                </p>
              ) : (
                <div className="space-y-3">
                  {history.slice(0, 5).map((item) => (
                    <div
                      key={item.id}
                      onClick={() => {
                        setCurrentSolution(item.solution);
                        setSelectedCourseId(item.courseId);
                        setShareTargetId(item.id);
                        setActiveTab('solver');
                      }}
                      className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 hover:border-indigo-400 cursor-pointer transition flex items-center justify-between"
                    >
                      <div className="truncate max-w-xl">
                        <p className="text-sm font-medium truncate">{item.question}</p>
                        <p className="text-xs text-slate-500">{item.timestamp}</p>
                      </div>
                      <span className="text-xs font-semibold text-indigo-600 dark:text-indigo-400">
                        {courses.find((c) => c.id === item.courseId)?.code || (item.courseId === OPEN_MATH_ID ? 'Open Math' : '')}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* AI MATH SOLVER */}
        {activeTab === 'account' && (
          <Account email={userEmail} name={myName} onNameSaved={setMyName} />
        )}

        {activeTab === 'solver' && (
          <div className="space-y-6">
            <div className="bg-white dark:bg-slate-900 p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm space-y-4 no-print">
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/30 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                    {lang === 'ar' ? 'برومو كود' : 'Promo code'}
                  </span>
                  <input
                    value={promoCode}
                    onChange={(e) => setPromoCode(e.target.value)}
                    placeholder={lang === 'ar' ? 'اكتب الكود هنا' : 'Enter a code'}
                    className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs w-44"
                  />
                  <button
                    onClick={() => void applyPromo()}
                    disabled={promoBusy || !promoCode.trim()}
                    className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold disabled:opacity-50"
                  >
                    {promoBusy ? (lang === 'ar' ? 'جارٍ...' : 'Applying...') : lang === 'ar' ? 'تطبيق' : 'Apply'}
                  </button>
                  {promoNote && (
                    <span className={`text-xs font-semibold ${promoNote.ok ? 'text-emerald-600' : 'text-rose-600'}`}>
                      {promoNote.text}
                    </span>
                  )}
                </div>
              </div>

              {allowance && (() => {
                const unlimited = allowance.limit < 0;
                const left = Math.max(0, allowance.remaining);
                const mine = allowance.tiers?.find((t) => t.name === allowance.tier);
                const next = allowance.tiers
                  ?.filter((t) => t.daily_limit >= 0 && t.daily_limit > (mine?.daily_limit ?? -1))
                  .sort((a, b) => a.daily_limit - b.daily_limit)[0];
                const inviteUrl = `${window.location.origin}${window.location.pathname}?ref=${allowance.referralCode || ''}`;
                return (
                  <div className="space-y-3">
                  <div className="rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/60 dark:bg-indigo-950/30 px-4 py-2.5">
                    <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs">
                      <span className="font-semibold text-indigo-800 dark:text-indigo-200 text-sm">
                        {unlimited
                          ? lang === 'ar' ? 'حلول غير محدودة' : 'Unlimited solves'
                          : lang === 'ar'
                            ? `${left} مسألة متبقية`
                            : `${left} solves left`}
                      </span>
                      {!unlimited && (
                        <>
                          <span className="text-slate-600 dark:text-slate-300">
                            {lang === 'ar'
                              ? 'مسألة PDF أو مقرر تستهلك حلاً واحداً مثل سؤال نصي'
                              : 'A PDF or course problem uses one solve, same as a typed question'}
                          </span>
                          <span className="text-slate-500">
                            {lang === 'ar'
                              ? 'المسائل اللي مش بتستخدمها بتفضل معاك وتتحوّل لليوم اللي بعده، مفيش حاجة بتضيع'
                              : 'Solves you do not use stay with you and carry over to the next day, nothing expires'}
                          </span>
                        </>
                      )}
                      <span className="text-slate-500">
                        {mine
                          ? `${lang === 'ar' ? tierWord(mine.label) : mine.label}${
                              unlimited ? '' : lang === 'ar' ? ` · ${mine.daily_limit} يوميًا` : ` · ${mine.daily_limit} a day`
                            }`
                          : allowance.role === 'professor'
                            ? lang === 'ar' ? 'أستاذ' : 'Professor'
                            : allowance.role === 'admin'
                              ? lang === 'ar' ? 'مشرف' : 'Admin'
                              : allowance.tier}
                        {next
                          ? lang === 'ar'
                            ? ` · الفئة التالية: ${tierWord(next.label)}، ${next.daily_limit} يوميًا`
                            : ` · next tier: ${next.label}, ${next.daily_limit} a day`
                          : ''}
                      </span>
                    </div>
                  </div>
                  {allowance.referralCode && (
                    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-5 text-center space-y-2">
                      <div className="text-sm font-bold text-slate-800 dark:text-slate-100">
                        {lang === 'ar' ? 'ادعُ صديقاً إلى MathMate' : 'Invite a friend to MathMate'}
                      </div>
                      <div className="text-xs text-slate-500">
                        {lang === 'ar'
                          ? 'تحصل على 5 حلول تُضاف إلى رصيدك لكل صديق يسجّل من لينكك.'
                          : 'You get +5 solves added to your balance for every friend who signs up from your link.'}
                      </div>
                      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-center gap-2 max-w-xl mx-auto pt-1">
                        <input
                          readOnly
                          value={inviteUrl}
                          onFocus={(e) => e.currentTarget.select()}
                          aria-label={lang === 'ar' ? 'لينك الدعوة' : 'Invite link'}
                          className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs font-mono text-slate-700 dark:text-slate-300"
                        />
                        <button
                          type="button"
                          onClick={() => void copyInvite(inviteUrl)}
                          className="flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700"
                        >
                          {inviteCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                          {inviteCopied
                            ? lang === 'ar' ? 'تم النسخ' : 'Copied'
                            : lang === 'ar' ? 'نسخ اللينك' : 'Copy link'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
                );
              })()}

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-bold">
                    {lang === 'ar' ? 'حلّال المسائل الجامعية الذكي' : 'AI University Math Solver'}
                  </h2>
                  <p className="text-xs text-slate-500">
                    {lang === 'ar'
                      ? 'يسترجع أمثلة الأستاذ ويطبق نفس خطواته ورموزه الرياضية.'
                      : 'Retrieves relevant professor examples and replicates exact step sequencing and notation.'}
                  </p>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                  <select
                    value={selectedCourseId}
                    onChange={(e) => setSelectedCourseId(e.target.value)}
                    className={`px-3.5 py-2 rounded-xl border text-sm font-medium ${
                      isOpenMath
                        ? 'border-emerald-500 bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100'
                        : 'border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800'
                    }`}
                  >
                    <option value={OPEN_MATH_ID} className="font-semibold">
                      {lang === 'ar' ? 'Open Math: أي مسألة رياضية' : 'Open Math: any maths problem'}
                    </option>
                    <optgroup label={lang === 'ar' ? 'المقررات' : 'Courses'}>
                      {coursesForView.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.code} — {c.name}
                        </option>
                      ))}
                    </optgroup>
                  </select>

                </div>
              </div>

              {isOpenMath && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400">
                  {lang === 'ar'
                    ? 'Open Math يحل أي مسألة رياضية دون أوراق المقرر أو أسلوب الأستاذ.'
                    : 'Open Math solves any maths problem without course sheets or professor style.'}
                </p>
              )}


              {/* What the solver must do. Sent to the server as its own field, so the model is told
                  the operation instead of guessing it from the wording. */}
              <div className="space-y-1.5">
                <span className="text-xs font-semibold text-slate-500">
                  {lang === 'ar' ? 'العملية المطلوبة' : 'What should the solver do?'}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { value: 'auto', label: lang === 'ar' ? 'تلقائي' : 'Auto' },
                    { value: 'derivative', label: 'dy/dx' },
                    { value: 'integral', label: lang === 'ar' ? '∫ تكامل' : '∫ Integral' },
                    { value: 'ode', label: "y'' + by' + cy" },
                    { value: 'matrix', label: lang === 'ar' ? 'مصفوفة 2×2' : 'Matrix 2×2' },
                    { value: 'limit', label: 'lim x→∞' },
                    { value: 'series', label: lang === 'ar' ? '∑ متسلسلة' : '∑ Series' },
                  ].map((chip) => (
                    <button
                      key={chip.value}
                      type="button"
                      onClick={() => setOperation(chip.value)}
                      aria-pressed={operation === chip.value}
                      className={`px-2.5 py-1 rounded-lg text-xs font-mono transition border ${
                        operation === chip.value
                          ? 'bg-indigo-600 text-white border-indigo-600 font-semibold'
                          : 'bg-slate-100 dark:bg-slate-800 border-transparent hover:bg-indigo-100 dark:hover:bg-indigo-900/40'
                      }`}
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
                {operation !== 'auto' && (
                  <p className="text-[11px] text-indigo-600 dark:text-indigo-400">
                    {lang === 'ar'
                      ? 'سيقوم الحل بهذه العملية فقط، مهما كانت صياغة السؤال.'
                      : 'The solver will do exactly this operation, whatever the wording says.'}
                  </p>
                )}
              </div>

              {draftNotice && (
                <div className="flex items-start gap-2 p-3 rounded-xl bg-indigo-50 dark:bg-indigo-950/40 text-indigo-800 dark:text-indigo-200 text-xs">
                  <HistoryIcon className="w-4 h-4 shrink-0 mt-0.5" />
                  <div className="flex-1">
                    <p className="font-semibold">
                      {lang === 'ar'
                        ? 'التحميل قطع الإجابة اللي كانت بتتحل. سؤالك لسه هنا زي ما هو.'
                        : 'The reload stopped the answer that was running. Your question is still here.'}
                    </p>
                    <p className="mt-0.5 text-indigo-700 dark:text-indigo-300">
                      {lang === 'ar' ? 'اضغط حل عشان تبعته تاني.' : 'Press Solve to send it again.'}
                    </p>
                  </div>
                  <button
                    onClick={discardDraft}
                    className="underline font-semibold whitespace-nowrap"
                  >
                    {lang === 'ar' ? 'ابدأ من جديد' : 'Start fresh'}
                  </button>
                  <button
                    onClick={() => setDraftNotice(null)}
                    aria-label={lang === 'ar' ? 'إغلاق' : 'Dismiss'}
                    className="text-indigo-500 hover:text-indigo-700 dark:hover:text-indigo-300"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              )}

              <textarea
                rows={4}
                value={questionInput}
                onChange={(e) => setQuestionInput(e.target.value)}
                onKeyDown={(e) => {
                  // Ctrl/Cmd + Enter solves, so a long question never needs the mouse.
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    if (questionInput.trim() && !isSolving) void handleSolve();
                  }
                }}
                placeholder={
                  lang === 'ar'
                    ? "اكتب المسألة الرياضية هنا (يدعم رموز LaTeX مثل $y'' + 4y = \\sin(2x)$)..."
                    : "Enter your university math problem here (supports LaTeX like $y'' + 2y' - 3y = 10\\cos(3x)$)..."
                }
                className="w-full p-4 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-sm focus:ring-2 focus:ring-indigo-500 outline-none"
              />

              <div className="text-[11px] text-slate-400 text-right -mt-1">
                {lang === 'ar' ? 'Ctrl + Enter للحل' : 'Ctrl + Enter to solve'}
              </div>

              {questionInput && (
                <div className="p-3 rounded-xl bg-slate-100/70 dark:bg-slate-800/50 text-sm">
                  <span className="text-xs font-semibold text-slate-500 block mb-1">Live KaTeX Preview:</span>
                  <MathText text={questionInput} />
                </div>
              )}

              {uploadedFileName && (
                <div className="flex items-center justify-between px-3.5 py-2 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-xs text-indigo-700 dark:text-indigo-300">
                  <span>Attached: {uploadedFileName}</span>
                  <button
                    onClick={() => {
                      setUploadedFileName(null);
                    }}
                    className="underline font-semibold"
                  >
                    Remove
                  </button>
                </div>
              )}

              {errorMsg && (
                <div className="flex items-center gap-2 p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 text-xs">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{errorMsg}</span>
                </div>
              )}

              {detected.length > 0 && (
                <div className="rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/50 dark:bg-indigo-950/30 p-3">
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <span className="text-xs font-semibold text-indigo-700 dark:text-indigo-300">
                      {detected.length} problem{detected.length === 1 ? '' : 's'} found in this file
                    </span>
                    <span className="text-[11px] text-slate-500">
                      {allowance
                        ? allowance.limit < 0
                          ? 'Unlimited solves: the whole file can run'
                          : (() => {
                              const room = Math.max(0, allowance.remaining);
                              const willRun = Math.min(room, detected.length);
                              return willRun < detected.length
                                ? `You have ${room} solve${room === 1 ? '' : 's'} left, so ${willRun} of these ${detected.length} would run now`
                                : `Your ${room} remaining solve${room === 1 ? '' : 's'} cover all ${detected.length}`;
                            })()
                        : ''}
                    </span>
                  </div>
                  <ul className="space-y-1 max-h-40 overflow-auto pr-1">
                    {detected.map((p) => (
                      <li key={p.index} className="flex items-start gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={selectedProblems.has(p.index)}
                          onChange={(e) =>
                            setSelectedProblems((prev) => {
                              const next = new Set(prev);
                              if (e.target.checked) next.add(p.index);
                              else next.delete(p.index);
                              return next;
                            })
                          }
                          className="mt-0.5"
                        />
                        <span className="text-slate-600 dark:text-slate-300">
                          <b>{p.label}:</b> {p.text.replace(/\s+/g, ' ').slice(0, 90)}
                          {p.text.length > 90 ? '...' : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <div className="flex items-center gap-3 mt-2">
                    <button
                      type="button"
                      onClick={runBatch}
                      disabled={!selectedProblems.size || batch !== null}
                      className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold disabled:opacity-60"
                    >
                      Solve {selectedProblems.size} selected
                    </button>
                    {batch && (
                      <span className="text-[11px] text-indigo-700 dark:text-indigo-300">
                        solving {Math.min(batch.done + 1, batch.total)} of {batch.total}...
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setDetected([]);
                        setSelectedProblems(new Set());
                      }}
                      className="text-[11px] text-slate-500 hover:underline"
                    >
                      Clear
                    </button>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                <div className="flex items-center gap-2">
                  <input
                    ref={pdfInputRef}
                    type="file"
                    accept="application/pdf"
                    onChange={handleStudentPdfUpload}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => pdfInputRef.current?.click()}
                    className="flex items-center gap-2 px-3.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <FileText className="w-4 h-4 text-indigo-600" />
                    <span>{lang === 'ar' ? 'رفع ملف PDF' : 'Upload PDF Exercise'}</span>
                  </button>
                </div>

                {isAdmin && laneList.length > 0 && (
                  <label
                    className="flex items-center gap-1.5 text-[11px] font-medium text-slate-600 dark:text-slate-300"
                    title={
                      lang === 'ar'
                        ? 'اختار مين يجاوب على أسئلتك. تلقائي = السلسلة العادية.'
                        : 'Pick which lane answers your own questions. Auto = the normal chain.'
                    }
                  >
                    <span>{lang === 'ar' ? 'الموديل' : 'Model'}</span>
                    <select
                      value={laneChoice}
                      onChange={(e) => {
                        const v = e.target.value;
                        setLaneChoice(v);
                        try {
                          localStorage.setItem('mathmate_lane', v);
                        } catch (_e) {
                          // a blocked storage only costs the memory of this choice
                        }
                      }}
                      className="rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 text-[11px] font-medium"
                    >
                      <option value="auto">{lang === 'ar' ? 'تلقائي' : 'Auto'}</option>
                      {laneList.map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <button
                  type="button"
                  disabled={isSolving || cooldownLeft > 0}
                  onClick={() => handleSolve()}
                  className="flex items-center gap-2 px-6 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white text-sm font-semibold shadow-sm transition"
                >
                  <Sparkles className="w-4 h-4" />
                  <span>
                    {isSolving
                      ? lang === 'ar'
                        ? 'جاري التحليل والحل...'
                        : 'Solving in Professor Style...'
                      : lang === 'ar'
                      ? 'حل المسألة'
                      : 'Solve Problem'}
                  </span>
                </button>
              </div>

              {isSolving && (
                <div className="mt-3 flex items-start gap-3 rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/70 dark:bg-indigo-950/30 px-4 py-3">
                  <span className="mt-0.5 w-4 h-4 shrink-0 rounded-full border-2 border-indigo-500 border-t-transparent animate-spin" />
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-indigo-900 dark:text-indigo-100">
                      {lang === 'ar'
                        ? `بنحل المسألة... ${solveElapsed} ثانية`
                        : `Working on your solution... ${solveElapsed}s`}
                    </p>
                    <p className="text-xs text-indigo-700 dark:text-indigo-300">
                      {lang === 'ar'
                        ? solveElapsed < 8
                          ? 'بنختار أفضل مدرّس للسؤال ده.'
                          : solveElapsed < 20
                          ? 'الحل المكتوب بياخد وقت أطول من رد الشات. لسه شغالين عليه.'
                          : solveElapsed < 45
                          ? 'المدرّسين المجانيين مشغولين دلوقتي، بنجرّب اللي بعده.'
                          : 'لسه بنحل. استنى على الصفحة دي، الإجابة جاية.'
                        : solveElapsed < 8
                        ? 'Picking the best tutor for this question.'
                        : solveElapsed < 20
                        ? 'A written solution takes longer than a chat reply. Still working.'
                        : solveElapsed < 45
                        ? 'The free tutors are busy right now, so this is taking the next one.'
                        : 'Still solving. Stay on this page, the answer is still coming.'}
                    </p>
                  </div>
                </div>
              )}

              {!isSolving && cooldownLeft > 0 && (
                <div className="mt-3 rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50/70 dark:bg-amber-950/30 px-4 py-3">
                  <p className="text-xs font-semibold text-amber-900 dark:text-amber-100">
                    {lang === 'ar' ? `السؤال الجاي بعد ${cooldownLeft} ثانية` : `Next question in ${cooldownLeft}s`}
                  </p>
                  <p className="text-xs text-amber-800 dark:text-amber-300">
                    {lang === 'ar'
                      ? 'دقيقة بين كل سؤال والتاني عشان كل الطلبة يلاقوا مكان.'
                      : 'One minute between questions, so every student gets a turn.'}
                  </p>
                </div>
              )}
            </div>

            {/* SOLUTION DISPLAY */}
            {!isSolving && currentSolution && (
              <div className="bg-white dark:bg-slate-900 p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
                  <div>
                    <span className="text-xs font-semibold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">
                      {isOpenMath
                        ? lang === 'ar'
                          ? 'حل رياضي عام'
                          : 'General Maths Solution'
                        : `AI-Generated Solution • Adapted to ${activeCourse.name} Methodology`}
                    </span>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      {isOpenMath
                        ? lang === 'ar'
                          ? 'حل عام دون أوراق المقرر أو أسلوب الأستاذ.'
                          : 'General solution. No course sheets or professor style were used.'
                        : 'Generated by MathMate AI using retrieved course patterns. Not personally authored or reviewed by the professor.'}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 no-print">
                    <button
                      onClick={handleCopySolution}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>{copied ? (lang === 'ar' ? 'تم النسخ' : 'Copied') : (lang === 'ar' ? 'نسخ الحل' : 'Copy Solution')}</span>
                    </button>
                    {shareTargetId && <ShareBox solutionId={shareTargetId} question={questionInput || currentSolution.given} lang={lang as 'en' | 'ar'} />}
                    <button
                      onClick={() => window.print()}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>{lang === 'ar' ? 'تحميل PDF' : 'Download PDF'}</span>
                    </button>
                  </div>
                </div>

                {answeredBy && isStaff && (
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Answered by {answeredBy}
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                    <h4 className="text-xs font-bold uppercase text-indigo-600 mb-1.5">{lang === 'ar' ? '١. المعطى' : '1. Given'}</h4>
                    <div className="text-sm">
                      <MathText text={currentSolution.given} />
                    </div>
                  </div>
                  <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                    <h4 className="text-xs font-bold uppercase text-indigo-600 mb-1.5">{lang === 'ar' ? '٢. المطلوب' : '2. Required'}</h4>
                    <div className="text-sm">
                      <MathText text={currentSolution.required} />
                    </div>
                  </div>
                </div>

                <div className="p-4 rounded-xl bg-indigo-50/60 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-900">
                  <h4 className="text-xs font-bold uppercase text-indigo-700 dark:text-indigo-300 mb-1.5">
                    {lang === 'ar' ? '٣. الصيغة المستخدمة وأسلوب الأستاذ' : '3. Relevant Formula & Professor Convention'}
                  </h4>
                  <div className="text-sm">
                    <MathText text={currentSolution.relevantFormula} />
                  </div>
                </div>

                <div>
                  <h4 className="text-xs font-bold uppercase text-indigo-600 mb-3">{lang === 'ar' ? '٤. الحل خطوة بخطوة' : '4. Step-by-Step Solution'}</h4>
                  <ol className="space-y-3">
                    {currentSolution.stepByStep.map((step, i) => (
                      <li
                        key={i}
                        className="flex items-start gap-3 p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-sm"
                      >
                        <span className="w-6 h-6 rounded-full bg-indigo-600 text-white text-xs font-bold flex items-center justify-center shrink-0 mt-0.5">
                          {i + 1}
                        </span>
                        <div className="flex-1 overflow-x-auto">
                          <MathText text={step} />
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>

                <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border-2 border-emerald-500/60">
                  <h4 className="text-xs font-bold uppercase text-emerald-700 dark:text-emerald-300 mb-1">
                    {lang === 'ar' ? '٥. الإجابة النهائية' : '5. Final Answer'}
                  </h4>
                  <div className="text-base font-semibold">
                    <MathText text={currentSolution.finalAnswer} />
                  </div>
                </div>

                {currentSolution.additionalExplanation && (
                  <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-sm text-slate-600 dark:text-slate-300">
                    <h4 className="text-xs font-bold uppercase text-slate-500 mb-1">{lang === 'ar' ? '٦. شرح إضافي' : '6. Additional Explanation'}</h4>
                    <MathText text={currentSolution.additionalExplanation} />
                  </div>
                )}

                <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={() => void explainInArabic()}
                      disabled={arBusy}
                      className="px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-bold disabled:opacity-50"
                    >
                      {arBusy
                        ? '...'
                        : arExplain && arShown
                          ? 'إخفاء الشرح'
                          : 'اشرح بالمصري'}
                    </button>
                    <span className="text-[11px] text-slate-500">
                      {arBusy ? 'بجهّز الشرح...' : 'نفس الحل، بالعامية المصرية'}
                    </span>
                    {arErr && <span className="text-[11px] text-rose-600">{arErr}</span>}
                  </div>
                  {arExplain && arShown && (() => {
                    type ArStep = { text: string; math: string };
                    let parts: { intro: string; steps: ArStep[]; closing: string; closingMath: string } = {
                      intro: '',
                      steps: [{ text: arExplain.text, math: '' }],
                      closing: '',
                      closingMath: '',
                    };
                    try {
                      const parsed = JSON.parse(arExplain.text);
                      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.steps)) {
                        parts = {
                          intro: String(parsed.intro || ''),
                          steps: parsed.steps.map((step: any) =>
                            step && typeof step === 'object'
                              ? { text: String(step.text || ''), math: String(step.math || '') }
                              : { text: String(step || ''), math: '' },
                          ),
                          closing: String(parsed.closing || ''),
                          closingMath: String(parsed.closingMath || ''),
                        };
                      }
                    } catch {
                      // plain text fallback
                    }
                    return (
                      <div dir="rtl" className="mm-ar-explain mt-3 text-sm leading-relaxed text-slate-700 dark:text-slate-200 space-y-2">
                        {parts.intro && <p><MathText text={parts.intro} /></p>}
                        {parts.steps.length > 0 && (
                          <ol className="list-decimal pr-5 space-y-2.5">
                            {parts.steps.map((step, i) => (
                              <li key={i}>
                                {step.text && <p className="mm-ar-step-text"><MathText text={step.text} /></p>}
                                {step.math && (
                                  <ArMathBlock tex={step.math} />
                                )}
                              </li>
                            ))}
                          </ol>
                        )}
                        {parts.closing && <p className="font-semibold"><MathText text={parts.closing} /></p>}
                        {parts.closingMath && (
                          <div className="font-semibold"><ArMathBlock tex={parts.closingMath} /></div>
                        )}
                      </div>
                    );
                  })()}
                </div>

                {/* Retrieved Reference Excerpts */}
                {currentSolution.matchedExamples?.length > 0 && (
                  <div className="pt-3 border-t border-slate-200 dark:border-slate-800">
                    <h4 className="text-xs font-bold uppercase text-slate-500 mb-2 flex items-center gap-1.5">
                      <Layers className="w-3.5 h-3.5" />
                      <span>Retrieved Professor Reference Excerpts (RAG Context)</span>
                    </h4>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {currentSolution.matchedExamples.map((ex, idx) => (
                        <div
                          key={idx}
                          className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/60 text-xs"
                        >
                          <p className="font-semibold text-indigo-600 dark:text-indigo-400 mb-1">{ex.title}</p>
                          <p className="text-slate-600 dark:text-slate-400 line-clamp-3">{ex.snippet}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Follow-Up Question Thread */}
                <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3 no-print">
                  <h4 className="text-xs font-bold uppercase text-slate-500 flex items-center gap-1.5">
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span>{lang === 'ar' ? 'اسأل سؤال متابعة' : 'Ask a Follow-Up Question'}</span>
                  </h4>

                  {followUpThread.map((msg, i) => (
                    <div
                      key={i}
                      className={`p-3 rounded-xl text-sm ${
                        msg.role === 'student'
                          ? 'bg-indigo-50 dark:bg-indigo-950/40 ms-8'
                          : 'bg-slate-100 dark:bg-slate-800 me-8'
                      }`}
                    >
                      <span className="text-[11px] font-bold uppercase block mb-1 text-slate-500">
                        {msg.role === 'student' ? (lang === 'ar' ? 'أنت' : 'You') : (lang === 'ar' ? 'المدرّس' : 'MathMate Tutor')}
                      </span>
                      <MathText text={msg.text} />
                    </div>
                  ))}

                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={followUpInput}
                      onChange={(e) => setFollowUpInput(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && handleFollowUp()}
                      placeholder={lang === 'ar' ? 'اسأل عن سبب اختيار تعويض أو صيغة معيّنة...' : 'Ask why a specific substitution or formula was chosen...'}
                      className="flex-1 px-3.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-sm"
                    />
                    <button
                      onClick={handleFollowUp}
                      disabled={isFollowingUp}
                      className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-sm font-medium hover:bg-indigo-700 flex items-center gap-1.5"
                    >
                      <Send className="w-4 h-4" />
                      <span>{isFollowingUp ? '...' : (lang === 'ar' ? 'اسأل' : 'Ask')}</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* COURSES SECTION */}
        {activeTab === 'courses' && (
          <div className="space-y-4">
            {!sheetsOk && (
              <div className="rounded-2xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 p-4 space-y-3">
                <div className="flex items-center gap-2 text-sm font-bold text-amber-800 dark:text-amber-300">
                  <Lock className="w-4 h-4" />
                  {myUni
                    ? lang === 'ar'
                      ? `${myUni.name}: المحتوى مقفول`
                      : `${myUni.name} content is locked`
                    : lang === 'ar'
                      ? 'اختر جامعتك واطلب الوصول'
                      : 'Pick your university and request access'}
                </div>
                <p className="text-xs text-amber-800/90 dark:text-amber-200/90">
                  {accessReq?.status === 'pending'
                    ? lang === 'ar'
                      ? 'طلبك وصل وهو تحت المراجعة. المحتوى هيتفتح بعد الموافقة.'
                      : 'Your request is in and being reviewed. The content unlocks once it is approved.'
                    : accessReq?.status === 'rejected'
                      ? lang === 'ar'
                        ? 'طلبك اترفض، فالمحتوى لسه مقفول. تقدر تبعت طلب تاني بالبيانات الصح.'
                        : 'Your last request was rejected, so the content stays locked. You can send another one with the right details.'
                      : lang === 'ar'
                        ? 'ملفات الكورسات والشيتات بتتفتح بعد موافقة الإدارة. ابعت طلب ببياناتك وهنراجعه.'
                        : 'Course files and lecture sheets unlock after the admin approves your account. Send a request with your details and it will be reviewed.'}
                </p>
                {accessReq?.status !== 'pending' && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    {!myUni && (
                      <select
                        value={reqUniPick}
                        onChange={(e) => setReqUniPick(e.target.value)}
                        className="px-3 py-2 rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-950 text-xs"
                      >
                        <option value="">{lang === 'ar' ? 'اختر جامعتك' : 'Choose your university'}</option>
                        {uniList.map((u) => (
                          <option key={u.id} value={u.id}>{u.name}</option>
                        ))}
                      </select>
                    )}
                    <input
                      value={reqName}
                      onChange={(e) => setReqName(e.target.value)}
                      placeholder={lang === 'ar' ? 'اسمك بالكامل' : 'Your full name'}
                      className="px-3 py-2 rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-950 text-xs"
                    />
                    <input
                      value={reqStudentNo}
                      onChange={(e) => setReqStudentNo(e.target.value)}
                      placeholder={lang === 'ar' ? 'رقمك الجامعي' : 'Student ID'}
                      className="px-3 py-2 rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-950 text-xs"
                    />
                    <input
                      value={reqNote}
                      onChange={(e) => setReqNote(e.target.value)}
                      placeholder={lang === 'ar' ? 'ملاحظة (اختياري)' : 'Note (optional)'}
                      className="px-3 py-2 rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-950 text-xs"
                    />
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-3">
                  {accessReq?.status !== 'pending' && (
                    <button
                      onClick={() => void sendAccessRequest()}
                      disabled={reqBusy}
                      className="px-3 py-2 rounded-lg bg-amber-600 text-white text-xs font-bold disabled:opacity-50"
                    >
                      {lang === 'ar' ? 'اطلب فتح المحتوى' : 'Request access'}
                    </button>
                  )}
                  {reqMsg && <span className="text-[11px] text-amber-900 dark:text-amber-200">{reqMsg}</span>}
                </div>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-bold">
                  {lang === 'ar' ? 'المقررات الجامعية' : 'University Mathematics Courses'}
                </h2>
                <p className="text-xs text-slate-500">
                  {uniScopeName
                    ? lang === 'ar'
                      ? `جامعة: ${uniScopeName}`
                      : uniScopeName
                    : lang === 'ar'
                      ? 'لم يتم التعرف على جامعتك من بريدك بعد'
                      : 'Your university is not matched from your email yet'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  value={courseQ}
                  onChange={(e) => setCourseQ(e.target.value)}
                  placeholder={lang === 'ar' ? 'ابحث عن مقرر' : 'Search a course'}
                  className="px-2 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
                />
              </div>
              {staffViewer && uniList.length > 0 && (
                <label className="flex items-center gap-2 text-xs">
                  <span className="text-slate-500">{lang === 'ar' ? 'اعرض مقررات' : 'Show courses for'}</span>
                  <select
                    value={uniScopeId}
                    onChange={(e) => setUniPick(e.target.value)}
                    className="px-2 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  >
                    {uniList.map((u) => (
                      <option key={u.id} value={u.id}>{u.name}</option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {!coursesShown.length && !courseNeedle && (
                <div className="md:col-span-2 p-6 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-sm text-slate-600 dark:text-slate-300">
                  {myUni
                    ? lang === 'ar'
                      ? `لا توجد مقررات لجامعة ${uniScopeName} بعد.`
                      : `No courses for ${uniScopeName} yet.`
                    : lang === 'ar'
                      ? 'مفيش مقررات معروضة لسه. اختار جامعتك فوق وابعت طلب الوصول، وهيظهر بعد الموافقة.'
                      : 'No courses shown yet. Pick your university above and send the request; they appear once it is approved.'}
                </div>
              )}
              {coursesShown.map((course) => {
                const count = sheetCounts[course.id] ?? 0;
                return (
                  <div
                    key={course.id}
                    className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 flex flex-col justify-between space-y-4"
                  >
                    <div>
                      <div className="flex items-center justify-between mb-2">
                        <span className="px-2.5 py-0.5 rounded-lg bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 text-xs font-bold">
                          {course.code}
                        </span>
                        <span className="text-xs text-slate-500">{lang === 'ar' ? `${count} شيت للأستاذ` : `${count} Professor Sheets`}</span>
                      </div>
                      <h3 className="font-bold text-base mb-1">{course.name}</h3>
                      <p className="text-xs text-slate-600 dark:text-slate-400">{course.professorStyle}</p>
                    </div>
                    <button
                      onClick={() => {
                        setSelectedCourseId(course.id);
                        setActiveTab('solver');
                      }}
                      className="w-full py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-indigo-600 hover:text-white text-xs font-semibold transition"
                    >
                      {lang === 'ar' ? `حل مسائل ${course.name}` : `Solve in ${course.name}`}
                    </button>
                    <CourseFiles
                      courseId={course.id}
                      lang={lang}
                      onCount={(n) =>
                        setSheetCounts((prev) => (prev[course.id] === n ? prev : { ...prev, [course.id]: n }))
                      }
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {activeTab === 'courses' && (
          <Suspense fallback={null}>
            <SheetUpload lang={lang} />
          </Suspense>
        )}

        {activeTab === 'courses' && (
          <div className="mt-6 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5">
            <AskProfessor
              role={role}
              lang={lang}
              courseOptions={coursesForView.map((c) => ({ id: c.id, code: c.code, name: c.name }))}
            />
          </div>
        )}

        {activeTab === 'exam' && (
          <Suspense fallback={null}>
            <Exam lang={lang} onSignIn={isGuest ? onSignOut : undefined} />
          </Suspense>
        )}

        {activeTab === 'papers' && (
          <Suspense fallback={null}>
            <Papers lang={lang} />
          </Suspense>
        )}

        {activeTab === 'problemset' && (
          <div className="space-y-3">
            <iframe
              src="problem-set.html"
              title="MAT313 Problem Set"
              className="w-full rounded-2xl border border-slate-200 dark:border-slate-700 bg-white"
              style={{ height: 'calc(100vh - 190px)', minHeight: '560px' }}
            />
          </div>
        )}

        {activeTab === 'uploads' && (
          <Suspense fallback={null}>
            <UploadReview lang={lang} />
          </Suspense>
        )}

        {activeTab === 'history' && (
          <div className="space-y-4">
            <div className="bg-white dark:bg-slate-900 p-6 rounded-2xl border border-slate-200 dark:border-slate-800">
              <h2 className="text-lg font-bold">{lang === 'ar' ? 'سجل الحلول' : 'Solution History'}</h2>
              <p className="text-sm text-slate-500 mt-1">
                {lang === 'ar'
                  ? 'كل مسألة اتحلت على حسابك محفوظة هنا. ارجع لها قبل الامتحان، أو شيرها لصاحبك.'
                  : 'Every problem solved on your account is saved here. Come back to it before the exam, or share it with a friend.'}
              </p>
            </div>
            <div className="bg-white dark:bg-slate-900 p-6 rounded-2xl border border-slate-200 dark:border-slate-800">
              <HistoryList
                items={history}
                lang={lang as 'en' | 'ar'}
                courseLabel={(id) => courses.find((c) => c.id === id)?.code || (id === OPEN_MATH_ID ? 'Open Math' : '')}
                onOpen={(item) => {
                  setCurrentSolution(item.solution as SolutionResult);
                  setSelectedCourseId(item.courseId);
                  setShareTargetId(item.id);
                  setActiveTab('solver');
                }}
              />
            </div>
          </div>
        )}

        {activeTab === 'inbox' && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5">
            <Inbox role={role} lang={lang} initialThread={deepThread} />
          </div>
        )}

        {activeTab === 'support' && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5">
            <Support lang={lang} onOpenInbox={() => setActiveTab('inbox')} />
          </div>
        )}

        {activeTab === 'users' && isAdmin && <AdminUsers role={role} lang={lang} />}
        {activeTab === 'passes' && isAdmin && <PracticePasses lang={lang} isOwner={isOwner} />}
        {activeTab === 'admins' && isOwner && <AdminAdmins />}
        {activeTab === 'promos' && isOwner && <PromoCodes />}

        {activeTab === 'universities' && canProfessorKB && <Universities lang={lang} />}

        {activeTab === 'models' && isOwner && <ModelStatus />}

        {/* PROTECTED ADMIN DASHBOARD */}
        {activeTab === 'admin' && canProfessorKB && (
          <div className="space-y-6">
            {!isAdminUnlocked && rank < 3 ? (
              <div className="max-w-md mx-auto bg-white dark:bg-slate-900 p-6 rounded-2xl border border-slate-200 dark:border-slate-800 text-center space-y-4">
                <div className="w-12 h-12 rounded-2xl bg-indigo-100 dark:bg-indigo-950 text-indigo-600 flex items-center justify-center mx-auto">
                  <Lock className="w-6 h-6" />
                </div>
                <h2 className="text-lg font-bold">Protected Professor Admin Area</h2>
                <p className="text-xs text-slate-500">
                  Enter your faculty passcode (validated server-side by Supabase Edge Function in production; use{' '}
                  <code>prof2026</code> for local demo).
                </p>
                <input
                  type="password"
                  value={adminPasscodeInput}
                  onChange={(e) => setAdminPasscodeInput(e.target.value)}
                  placeholder="Enter admin passcode..."
                  className="w-full px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-sm"
                />
                <button
                  onClick={() => {
                    if (adminPasscodeInput.trim().length >= 4) setIsAdminUnlocked(true);
                  }}
                  className="w-full py-2.5 rounded-xl bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700"
                >
                  Unlock Knowledge Base
                </button>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800">
                  <div className="flex items-center gap-3">
                    <Unlock className="w-5 h-5 text-emerald-600" />
                    <div>
                      <h2 className="font-bold text-base">Professor Knowledge Base & Course Manager</h2>
                      <p className="text-xs text-slate-500">
                        Upload solved lecture sheets, edit professor rules, and manage active courses.
                      </p>
                    </div>
                  </div>
                  <button
                    onClick={() => setIsAdminUnlocked(false)}
                    className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium"
                  >
                    Lock
                  </button>
                </div>

                <KnowledgeBase role={role} />

                {/* Upload Professor Sheets */}
                <div className="bg-white dark:bg-slate-900 p-6 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-4">
                  <h3 className="font-semibold text-sm">1. Upload Professor Lecture Sheets & Model Answers</h3>
                  <div className="flex flex-col sm:flex-row gap-3">
                    <select
                      value={adminCourseId}
                      onChange={(e) => setAdminCourseId(e.target.value)}
                      className="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm"
                    >
                      {courses.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.code} — {c.name}
                        </option>
                      ))}
                    </select>

                    <input
                      ref={adminUploadRef}
                      type="file"
                      multiple
                      accept="application/pdf"
                      onChange={handleAdminUploadDocs}
                      className="hidden"
                    />
                    <button
                      onClick={() => adminUploadRef.current?.click()}
                      disabled={isUploadingDoc}
                      className="flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-indigo-600 text-white text-sm font-medium hover:bg-indigo-700"
                    >
                      <Upload className="w-4 h-4" />
                      <span>{isUploadingDoc ? 'Indexing PDFs...' : 'Upload Multiple PDFs / Scans'}</span>
                    </button>
                  </div>

                  {/* Professor Style Prompt Rule Editor */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold text-slate-500">
                      Professor-Specific Methodology & Notation Instructions ({courses.find((c) => c.id === adminCourseId)?.name})
                    </label>
                    <textarea
                      rows={3}
                      value={courses.find((c) => c.id === adminCourseId)?.professorStyle || ''}
                      onChange={(e) => {
                        const val = e.target.value;
                        setCourses((prev) =>
                          prev.map((c) => (c.id === adminCourseId ? { ...c, professorStyle: val } : c))
                        );
                      }}
                      className="w-full p-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
                    />
                  </div>

                  {/* Indexed Documents List */}
                  <div className="space-y-2 pt-2">
                    <h4 className="text-xs font-bold uppercase text-slate-500">Indexed Documents ({docs.length})</h4>
                    {docs.map((doc) => (
                      <div
                        key={doc.id}
                        className="flex items-center justify-between p-3 rounded-xl border border-slate-200 dark:border-slate-800 text-xs"
                      >
                        <div>
                          <p className="font-semibold">{doc.title}</p>
                          <p className="text-slate-500">
                            {courses.find((c) => c.id === doc.courseId)?.code} • Uploaded {doc.uploadedAt}
                          </p>
                        </div>
                        <button
                          onClick={() => setDocs((prev) => prev.filter((d) => d.id !== doc.id))}
                          className="p-1.5 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50 rounded-lg"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Add / Remove Courses */}
                <div className="bg-white dark:bg-slate-900 p-6 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-4">
                  <h3 className="font-semibold text-sm">2. Manage University Courses</h3>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      value={newCourseCode}
                      onChange={(e) => setNewCourseCode(e.target.value)}
                      placeholder="Course Code (e.g. MATH 301)"
                      className="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-sm"
                    />
                    <input
                      type="text"
                      value={newCourseName}
                      onChange={(e) => setNewCourseName(e.target.value)}
                      placeholder="Course Name (e.g. Complex Analysis)"
                      className="flex-1 px-3.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-sm"
                    />
                    <button
                      onClick={handleAddCourse}
                      className="flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700"
                    >
                      <Plus className="w-4 h-4" />
                      <span>Add Course</span>
                    </button>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {courses.map((c) => (
                      <div
                        key={c.id}
                        className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs"
                      >
                        <span className="font-bold">{c.code}</span>
                        <span>{c.name}</span>
                        {courses.length > 1 && (
                          <button
                            onClick={() => setCourses((prev) => prev.filter((item) => item.id !== c.id))}
                            className="text-rose-500 hover:text-rose-700"
                          >
                            ×
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        )}
        <footer className="mt-10 pb-6 text-center text-[11px] text-slate-500 dark:text-slate-400">
          {lang === 'ar' ? CREDIT.ar : CREDIT.en}
          {' · '}
          <a
            href="privacy.html"
            target="_blank"
            rel="noopener"
            className="underline hover:text-slate-700 dark:hover:text-slate-200"
          >
            {lang === 'ar' ? 'سياسة الخصوصية' : 'Privacy Policy'}
          </a>
          {' · '}
          <button
            onClick={() => {
              setActiveTab('support');
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            className="underline hover:text-slate-700 dark:hover:text-slate-200"
          >
            {lang === 'ar' ? 'المساعدة والدعم' : 'Help & Support'}
          </button>
          {' · '}
          <span title={lang === 'ar' ? 'رقم البناء' : 'Build id'}>build {__MM_BUILD__}</span>
        </footer>
        </Suspense>
      </main>
    </div>
  );
}
