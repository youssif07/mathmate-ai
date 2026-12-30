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
}

const KEY = 'mathmate_solve_draft';

/** A draft older than this is yesterday's question, not work in progress. */
export const DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function loadDraft(): SolveDraft | null {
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
    // Nothing worth restoring: treat it as no draft rather than showing an empty "restored" notice.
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
    };
  } catch (_e) {
    return null;
  }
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
  } catch (_e) {
    // Nothing to do: the key is not readable anyway.
  }
}
