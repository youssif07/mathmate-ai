import React from 'react';
import katex from 'katex';

// Models are inconsistent about delimiters: some send $...$, some \(...\), some bare LaTeX with
// doubled backslashes. Normalize first so a final answer never prints \cos as text.
const normalizeMath = (input: string): string => {
  let t = input;
  t = t.replace(/\\\\/g, '\\');
  // The model sometimes returns a literal "\n" (backslash + n) inside a step instead of a line
  // break. Left alone it shows up as text and lands in the middle of a formula, which KaTeX then
  // paints red. A real newline is what was meant, unless it opens a command like \nu or \neq.
  t = t.replace(/\\n(?=\s|$|[A-Z0-9(])/g, '\n');
  t = t.replace(/\\\[([\s\S]+?)\\\]/g, (_m, g: string) => `$$${g}$$`);
  t = t.replace(/\\\(([\s\S]+?)\\\)/g, (_m, g: string) => `$${g}$`);
  return t;
};

// The server states the reset as "HH:MM UTC". Show it in the reader's own timezone.
export const parseResetTime = (value?: string): Date | null => {
  if (!value) return null;
  const direct = Date.parse(value);
  if (!Number.isNaN(direct)) return new Date(direct);
  const m = /^(\d{1,2}):(\d{2})\s*UTC$/i.exec(value.trim());
  if (!m) return null;
  const now = new Date();
  const at = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), Number(m[1]), Number(m[2])),
  );
  if (at.getTime() <= Date.now()) at.setUTCDate(at.getUTCDate() + 1);
  return at;
};

const looksLikeMath = (s: string): boolean => /\\[a-zA-Z]{2,}|\^|_\{|\\frac|\\sqrt|\\int|\\sum/.test(s);

// A token inside a bare-LaTeX line is math only if it actually looks like math. Sending the
// whole line through KaTeX loses every space between words, which is how step cards came out
// reading "Identifythetwofactors".
const isMathToken = (tok: string): boolean =>
  /[\\^_=]/.test(tok) ||
  /^[A-Za-z][\w']*\([^)]*\)[.,;:]?$/.test(tok) ||
  /^[-+]?\d+(\.\d+)?\/\d+$/.test(tok);

// A bare-LaTeX run often spans several space-separated tokens, as in
// "x^3\left(\frac{1}{2}\ln x - \frac{3}{4}\right)". Rendering each token on its own hands KaTeX
// an unbalanced \left( and it paints the source in red, so tokens are grouped until the TeX
// balances again.
const texUnbalanced = (tex: string): boolean => {
  const count = (re: RegExp) => (tex.match(re) || []).length;
  return count(/\\left/g) !== count(/\\right/g) || count(/\{/g) !== count(/\}/g);
};

// The model also emits markdown bold (**Match coefficients**), which used to print its asterisks.
const renderBoldText = (text: string, keyBase: string) =>
  text
    .split(/(\*\*[^*]+\*\*)/g)
    .filter((seg) => seg !== '')
    .map((seg, i) =>
      seg.startsWith('**') && seg.endsWith('**') && seg.length > 4 ? (
        <strong key={`${keyBase}b${i}`}>{seg.slice(2, -2)}</strong>
      ) : (
        <span key={`${keyBase}t${i}`}>{seg}</span>
      ),
    );

const renderBareMathLine = (line: string) => {
  // Bold markers span several whitespace tokens, so split them out before tokenising.
  const boldParts = line.split(/(\*\*[^*]+\*\*)/g);
  if (boldParts.length > 1) {
    return boldParts.map((seg, k) =>
      seg.startsWith('**') && seg.endsWith('**') && seg.length > 4 ? (
        <strong key={`b${k}`}>{renderBareMathLine(seg.slice(2, -2))}</strong>
      ) : (
        <span key={`p${k}`}>{renderBareMathLine(seg)}</span>
      ),
    );
  }
  const tokens = line.split(/(\s+)/);
  const nodes: any[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok.trim() || !isMathToken(tok)) {
      nodes.push(<span key={i}>{tok}</span>);
      continue;
    }
    let tex = tok;
    let j = i;
    while (j + 1 < tokens.length && texUnbalanced(tex)) {
      j += 1;
      tex += tokens[j];
    }
    nodes.push(<span key={i}>{renderTex(tex.trim(), false)}</span>);
    i = j;
  }
  return nodes;
};

const renderTex = (tex: string, displayMode: boolean) => {
  try {
    const html = katex.renderToString(tex, { displayMode, throwOnError: false });
    return <span dangerouslySetInnerHTML={{ __html: html }} />;
  } catch {
    return <code>{tex}</code>;
  }
};

export function MathText({ text }: { text: string }) {
  if (!text) return null;
  // Split on $$...$$ or $...$ and render via KaTeX
  const parts = normalizeMath(text).split(/(\$\$[\s\S]+?\$\$|\$[^$]+?\$)/g);
  return (
    <span>
      {parts.map((part, idx) => {
        if (part.startsWith('$$') && part.endsWith('$$')) {
          const tex = part.slice(2, -2);
          try {
            const html = katex.renderToString(tex, { displayMode: true, throwOnError: false });
            return <span key={idx} dangerouslySetInnerHTML={{ __html: html }} />;
          } catch {
            return <code key={idx}>{tex}</code>;
          }
        }
        if (part.startsWith('$') && part.endsWith('$')) {
          const tex = part.slice(1, -1);
          try {
            const html = katex.renderToString(tex, { displayMode: false, throwOnError: false });
            return <span key={idx} dangerouslySetInnerHTML={{ __html: html }} />;
          } catch {
            return <code key={idx}>{tex}</code>;
          }
        }
        // A segment carrying LaTeX commands but no delimiters: render its math tokens as math
        // and leave the prose between them as text, so the words keep their spaces.
        if (looksLikeMath(part)) {
          const lines = part.split('\n');
          return (
            <span key={idx}>
              {lines.map((line, i) => (
                <span key={i}>
                  {renderBareMathLine(line)}
                  {i < lines.length - 1 ? '\n' : ''}
                </span>
              ))}
            </span>
          );
        }
        return <span key={idx}>{renderBoldText(part, `x${idx}`)}</span>;
      })}
    </span>
  );
}
