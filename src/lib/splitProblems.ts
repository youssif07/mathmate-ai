/**
 * Splits a pasted or extracted exercise sheet into individual problems.
 *
 * The boundaries come from the document's own numbering, never from guesses: a line that starts with
 * "1.", "1)", "Q1", "Problem 1", "Exercise 3:" and so on begins a problem. When the sheet has no such
 * numbering, the whole text is returned as one problem and `fallback` is true so the UI can say so.
 */

export interface DetectedProblem {
  index: number;
  label: string;
  text: string;
}

export interface SplitResult {
  problems: DetectedProblem[];
  fallback: boolean;
  truncated: boolean;
}

const MARKER =
  /^[ \t]*(?:\(?(?:q(?:uestion)?|problem|exercise|ex)\s*\.?\s*)?(\d{1,2})\s*[).:\-]\s+/i;

const startsProblem = (line: string): number | null => {
  const m = MARKER.exec(line);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 1 || n > 99) return null;
  // "2x + 3 = 7" or "1 2 3" must not look like a problem start: the rest of the line has to hold words.
  const rest = line.slice(m[0].length).trim();
  if (rest.length < 8) return null;
  if (/^[=+\-*/^0-9.,;:()\[\]{}|\\ ]+$/.test(rest)) return null;
  return n;
};

export const splitProblems = (raw: string, options?: { max?: number }): SplitResult => {
  const max = Math.max(1, options?.max ?? 10);
  const text = String(raw || '').replace(/\r\n?/g, '\n').trim();
  if (!text) return { problems: [], fallback: false, truncated: false };

  const lines = text.split('\n');
  const starts: { line: number; number: number }[] = [];
  lines.forEach((line, i) => {
    const n = startsProblem(line);
    if (n !== null) starts.push({ line: i, number: n });
  });

  // A real sheet numbers its problems upward. Two markers that are not in order are a formula list,
  // not a set of problems, so in that case we do not split at all.
  const ordered = starts.length >= 2 && starts.every((s, i) => i === 0 || s.number >= starts[i - 1].number);
  const distinct = new Set(starts.map((s) => s.number)).size === starts.length;

  if (!ordered || !distinct) {
    return {
      problems: [{ index: 1, label: 'Whole document', text }],
      fallback: true,
      truncated: false,
    };
  }

  const chunks: DetectedProblem[] = [];
  for (let i = 0; i < starts.length; i++) {
    const from = starts[i].line;
    const to = i + 1 < starts.length ? starts[i + 1].line : lines.length;
    const body = lines.slice(from, to).join('\n').trim();
    if (body.length < 8) continue;
    chunks.push({ index: chunks.length + 1, label: `Problem ${starts[i].number}`, text: body });
  }

  if (!chunks.length) {
    return { problems: [{ index: 1, label: 'Whole document', text }], fallback: true, truncated: false };
  }

  const truncated = chunks.length > max;
  return { problems: chunks.slice(0, max), fallback: false, truncated };
};
