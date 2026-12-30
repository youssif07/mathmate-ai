/**
 * The solver's work-in-progress, kept in this browser.
 *
 * A reload, a second tab, or a tab the phone threw away in the background used to come back to an
 * empty box, so a question the student had just typed was gone. The draft holds everything the
 * solver screen needs to look the way it did a second earlier: the question, the chosen course, the
 * operation chip, the attached file name (its text is already inside the question), the problems
 * found in a sheet, and the answer that was on screen.
 *
 * It is deliberately plain: one key, one JSON object, every read and write wrapped so a browser
 * with storage disabled or a full quota can never break the solver.
 */

export interface SolveDraft {
  v: 1;
  question: string;
  courseId: string;
  operation: string;
  uploadedFileName: string | null;
  detected: { index: number; label: string; text: string }[];
  selected: number[];
  /** True while a solve was running, so a reload can say the answer was interrupted. */
  solving: boolean;
  savedAt: number;
  solution: unknown | null;
  answeredBy: string;
  /** The follow-up conversation under the answer, so it comes back with the answer. */
  followUp?: { role: 'student' | 'tutor'; text: string }[];
}

const KEY = 'mathmate_solve_draft';
// The question on its own, written on every keystroke. The draft above carries the whole screen and
// is written a moment after typing stops, which is a moment too late for a browser that throws the
// tab away while he is still typing the first line. This key is a few hundred bytes, so writing it
// on every key costs nothing and can never be behind his fingers.
const QUICK_KEY = 'mathmate_solve_question';

/** A draft older than this is yesterday's question, not work in progress. */
export const DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface QuickQuestion {
  q: string;
  at: number;
}

function readQuickQuestion(): QuickQuestion | null {
  try {
    const raw = localStorage.getItem(QUICK_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<QuickQuestion> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const q = typeof parsed.q === 'string' ? parsed.q : '';
    const at = Number(parsed.at) || 0;
    if (!q.trim() || !at) return null;
    if (Date.now() - at > DRAFT_MAX_AGE_MS) {
      localStorage.removeItem(QUICK_KEY);
      return null;
    }
    return { q, at };
  } catch (_e) {
    return null;
  }
}

/**
 * Write the question now, without waiting for the draft's debounce. Called on every keystroke.
 * An empty question clears it, so "Start fresh" cannot leave a stray line behind.
 */
export function saveQuestionNow(question: string): void {
  try {
    if (!question.trim()) {
      localStorage.removeItem(QUICK_KEY);
      return;
    }
    localStorage.setItem(QUICK_KEY, JSON.stringify({ q: question, at: Date.now() }));
  } catch (_e) {
    // Storage off or full: the draft path still works.
  }
}

export function loadDraft(): SolveDraft | null {
  const fromDraft = (): SolveDraft | null => {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<SolveDraft> | null;
      if (!parsed || typeof parsed !== 'object') return null;
      if (parsed.v !== 1) return null;
      const savedAt = Number(parsed.savedAt) || 0;
      if (!savedAt || Date.now() - savedAt > DRAFT_MAX_AGE_MS) {
        localStorage.removeItem(KEY);
        return null;
      }
      const question = typeof parsed.question === 'string' ? parsed.question : '';
      const detected = Array.isArray(parsed.detected)
        ? parsed.detected
            .filter((p) => p && typeof p.text === 'string')
            .map((p) => ({ index: Number(p.index) || 0, label: String(p.label || ''), text: String(p.text) }))
        : [];
      const solution = parsed.solution && typeof parsed.solution === 'object' ? parsed.solution : null;
      const followUp = Array.isArray(parsed.followUp)
        ? parsed.followUp
            .filter((m) => m && typeof m.text === 'string')
            .map((m) => ({
              role: m.role === 'tutor' ? ('tutor' as const) : ('student' as const),
              text: String(m.text),
            }))
        : [];
      // Nothing worth restoring: treat it as no draft rather than restoring an empty screen.
      if (!question.trim() && !solution && !parsed.uploadedFileName && detected.length === 0) return null;
      return {
        v: 1,
        question,
        courseId: typeof parsed.courseId === 'string' ? parsed.courseId : '',
        operation: typeof parsed.operation === 'string' ? parsed.operation : 'auto',
        uploadedFileName: typeof parsed.uploadedFileName === 'string' ? parsed.uploadedFileName : null,
        detected,
        selected: Array.isArray(parsed.selected) ? parsed.selected.map((n) => Number(n)).filter((n) => Number.isFinite(n)) : [],
        solving: parsed.solving === true,
        savedAt,
        solution,
        answeredBy: typeof parsed.answeredBy === 'string' ? parsed.answeredBy : '',
        followUp,
      };
    } catch (_e) {
      return null;
    }
  };

  const draft = fromDraft();
  const quick = readQuickQuestion();
  if (!quick) return draft;
  // The keystroke copy wins when it is newer than the last full draft: that is exactly the tab
  // thrown away mid-sentence, and the sentence he was typing is the one worth keeping.
  if (!draft) {
    return {
      v: 1,
      question: quick.q,
      courseId: '',
      operation: 'auto',
      uploadedFileName: null,
      detected: [],
      selected: [],
      solving: false,
      savedAt: quick.at,
      solution: null,
      answeredBy: '',
    };
  }
  if (quick.at > draft.savedAt && quick.q !== draft.question) {
    return { ...draft, question: quick.q, savedAt: quick.at };
  }
  return draft;
}

export function saveDraft(draft: SolveDraft): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(draft));
  } catch (_e) {
    // A full quota or storage switched off: the solver keeps working, it just cannot survive a reload.
  }
}

export function clearDraft(): void {
  try {
    localStorage.removeItem(KEY);
    localStorage.removeItem(QUICK_KEY);
  } catch (_e) {
    // Nothing to do: the keys are not readable anyway.
  }
}
