// Supabase Edge Function (Deno) - Keeps GEMINI_API_KEY and ADMIN_PASSCODE strictly server-side
import { createClient } from 'npm:@supabase/supabase-js@2.45.0';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// Supabase exposes the server key under different names depending on project age: the legacy
// SUPABASE_SERVICE_ROLE_KEY (a JWT) or the newer SUPABASE_SECRET_KEYS / SUPABASE_SECRET_KEY
// (sb_secret_...). Collect every candidate so the write path works whichever one this project has.
const collectKeys = (raw: string | undefined): string[] => {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return [trimmed];
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const names = Object.keys(parsed);
    const ordered = names.includes('default') ? ['default', ...names.filter((n) => n !== 'default')] : names;
    return ordered.map((n) => parsed[n]).filter((v): v is string => typeof v === 'string' && v.length > 0);
  } catch {
    return [];
  }
};

const SERVER_KEY_VARS = [
  'SUPABASE_SECRET_KEYS',
  'SUPABASE_SECRET_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_SERVICE_ROLE_KEYS',
];

const candidateServerKeys = () =>
  SERVER_KEY_VARS.flatMap((name) => collectKeys(Deno.env.get(name)).map((key) => ({ name, key })));

// Insert a row as the server. Tries each available key name in turn and only falls through on a
// permission error, so a project that exposes the key under a different name still writes.
const insertDocument = async (url: string, row: Record<string, unknown>) => {
  const candidates = candidateServerKeys();
  if (!candidates.length) {
    throw new Error(
      'No server key is available to this function. Checked ' + SERVER_KEY_VARS.join(', ') + '.',
    );
  }
  const attempts: string[] = [];
  for (const candidate of candidates) {
    const client = createClient(url, candidate.key, { auth: { persistSession: false } });
    const { error } = await client.from('professor_documents').insert(row);
    if (!error) return { used: candidate.name };
    attempts.push(candidate.name + ': ' + error.message + (error.code ? ' [' + error.code + ']' : ''));
    const denied = error.code === '42501' || /permission denied|row-level security/i.test(error.message);
    if (!denied) throw new Error(attempts.join(' | '));
  }
  throw new Error('Insert failed with every available server key -> ' + attempts.join(' | '));
};

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

const jsonResponse = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

// Models sometimes wrap JSON in code fences or add a sentence; pull the object out.
const parseJsonBlock = (text: string) => {
  const cleaned = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error('The AI model did not return a readable JSON solution.');
  }
};

// Free models often emit \\( \\) and \\[ \\] instead of $ / $$; the UI renders KaTeX only for the latter.
const normalizeMathDelimiters = (value: any): any => {
  if (typeof value === 'string') {
    return value
      .replace(/\\\[([\s\S]+?)\\\]/g, (_m, inner) => `$$${inner}$$`)
      .replace(/\\\(([\s\S]+?)\\\)/g, (_m, inner) => `$${inner}$`);
  }
  if (Array.isArray(value)) return value.map(normalizeMathDelimiters);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, normalizeMathDelimiters(v)])
    );
  }
  return value;
};

const callGemini = async (apiKey: string, model: string, parts: any[], jsonMode: boolean) => {
  const res = await fetch(`${GEMINI_BASE}/${model}:generateContent?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts }],
      ...(jsonMode ? { generationConfig: { responseMimeType: 'application/json' } } : {}),
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || `Gemini request failed (${res.status}).`);
  }
  return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
};

const callOpenRouter = async (apiKey: string, model: string, prompt: string) => {
  const res = await fetch(OPENROUTER_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://youssif07.github.io/mathmate-ai/',
      'X-Title': 'MathMate AI',
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 4000,
    }),
  });
  const data = await res.json();
  if (!res.ok || data?.error) {
    throw new Error(data?.error?.message || `OpenRouter request failed (${res.status}).`);
  }
  const content = data.choices?.[0]?.message?.content || '';
  if (!content.trim()) {
    throw new Error(
      `${model} returned an empty answer (it may have spent its whole budget on reasoning). Pick another model and try again.`
    );
  }
  return content;
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const geminiApiKey = Deno.env.get('GEMINI_API_KEY');
    const adminPasscode = Deno.env.get('ADMIN_PASSCODE') || 'prof2026';
    const supabaseUrl = Deno.env.get('SUPABASE_URL') || 'https://fdgdpntrusmownweofpo.supabase.co';
    const body = await req.json();

    // Provider routing: Gemini by default, OpenRouter when the visitor picks one of its models.
    const openRouterKey = Deno.env.get('OPENROUTER_API_KEY');
    const provider: 'gemini' | 'openrouter' = body.provider === 'openrouter' ? 'openrouter' : 'gemini';
    const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';

    if (provider === 'openrouter') {
      if (!openRouterKey) {
        return jsonResponse({ error: 'OPENROUTER_API_KEY is not configured on the server.' }, 500);
      }
      if (!requestedModel) {
        return jsonResponse({ error: 'No OpenRouter model was selected.' }, 400);
      }
    } else if (!geminiApiKey) {
      throw new Error('Missing GEMINI_API_KEY secret in Supabase Edge Function.');
    }

    // 1. Admin Document Indexing
    if (body.mode === 'index_document') {
      if (body.passcode !== adminPasscode) {
        return new Response(JSON.stringify({ error: 'Invalid admin passcode' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const document = body.document;
      if (!document || !document.courseId || !document.title || !document.content) {
        return jsonResponse({ error: 'document.courseId, document.title and document.content are required.' }, 400);
      }
      try {
        const { used } = await insertDocument(supabaseUrl, {
          course_id: document.courseId,
          title: document.title,
          content: document.content,
        });
        return jsonResponse({ success: true, keyVar: used });
      } catch (err) {
        return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    }

    // 2. Follow-up Q&A
    if (body.mode === 'followup') {
      const prompt = `You are MathMate AI, a university math tutor for ${body.course.name}.
Professor style rules: ${body.course.professorStyle}
Original Question: ${body.originalQuestion}
Previous Solution: ${JSON.stringify(body.currentSolution)}
Student Follow-up Question: ${body.followUpQuestion}
Respond clearly in ${body.language === 'ar' ? 'Arabic' : 'English'} using KaTeX ($...$ or $$...$$) for math.`;

      const followUpModel =
        provider === 'openrouter' ? requestedModel : requestedModel || 'gemini-3.5-flash-lite';
      const reply =
        provider === 'openrouter'
          ? await callOpenRouter(openRouterKey!, followUpModel, prompt)
          : await callGemini(geminiApiKey!, followUpModel, [{ text: prompt }], false);
      return jsonResponse({
        reply: normalizeMathDelimiters(reply) || 'Unable to generate reply.',
        meta: { provider, model: followUpModel },
      });
    }

    // 3. Solve New Question with Professor RAG Style
    const referencesText = (body.references || [])
      .map((r: any, idx: number) => `[Reference ${idx + 1}: ${r.title}]\n${r.content}`)
      .join('\n\n');

    const systemPrompt = `You are MathMate AI – Learn Mathematics the Way Your Professor Teaches It.
Course: ${body.course.name} (${body.course.code})
Professor's Required Methodology & Notation:
${body.course.professorStyle}

Retrieved Professor Lecture Sheets & Solved Examples:
${referencesText || 'No uploaded sheets yet; use rigorous university textbook methodology.'}

STRICT RULES:
1. Follow the professor's exact sequence of steps, notation, and preferred technique.
2. Do NOT copy answers from references—apply the professor's solving pattern to the new problem.
3. Show every intermediate calculation clearly. Use KaTeX ($...$ for inline, $$...$$ for display math).
4. Respond in ${body.language === 'ar' ? 'Arabic (keeping math symbols in LaTeX)' : 'English'}.
5. Return ONLY valid JSON matching this schema:
{
  "given": "string",
  "required": "string",
  "relevantFormula": "string",
  "stepByStep": ["step 1", "step 2", "..."],
  "finalAnswer": "string",
  "additionalExplanation": "string"
}`;

    const parts: any[] = [{ text: `${systemPrompt}\n\nStudent Question:\n${body.question || 'Solve the attached image problem.'}` }];

    if (body.imageBase64) {
      const match = body.imageBase64.match(/^data:(image\/\w+);base64,(.+)$/);
      if (match) {
        parts.push({
          inlineData: {
            mimeType: match[1],
            data: match[2],
          },
        });
      }
    }

    const solveModel = provider === 'openrouter' ? requestedModel : requestedModel || 'gemini-3.5-flash';
    const questionText = `${systemPrompt}\n\nStudent Question:\n${
      body.question || 'Solve the attached image problem.'
    }`;

    const rawText =
      provider === 'openrouter'
        ? await callOpenRouter(openRouterKey!, solveModel, questionText)
        : await callGemini(geminiApiKey!, solveModel, parts, true);

    const parsed = parseJsonBlock(rawText || '{}');

    const normalized = normalizeMathDelimiters(parsed);

    return jsonResponse({
      solution: {
        ...normalized,
        matchedExamples: (body.references || []).map((r: any) => ({
          title: r.title,
          snippet: r.content.slice(0, 220) + '...',
        })),
      },
      meta: { provider, model: solveModel },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
