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

const PROVIDER_TIMEOUT_MS = 45000;
// Hard ceiling for the whole chain: no single dead provider can eat the visitor's whole wait.
const CHAIN_BUDGET_MS = 60000;
const MIN_ATTEMPT_MS = 6000;

const fetchWithTimeout = async (url: string, init: RequestInit, timeoutMs = PROVIDER_TIMEOUT_MS) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
};

const callGemini = async (apiKey: string, model: string, parts: any[], jsonMode: boolean, timeoutMs: number = PROVIDER_TIMEOUT_MS) => {
  const res = await fetchWithTimeout(`${GEMINI_BASE}/${model}:generateContent?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts }],
      ...(jsonMode
        ? { generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 2048 } }
        : {}),
    }),
  }, timeoutMs);
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || `Gemini request failed (${res.status}).`);
  }
  if (data.candidates?.[0]?.finishReason === 'MAX_TOKENS') {
    throw new Error('The answer was cut short before it finished (the model reached its length limit). Try again, or pick another model.');
  }
  return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
};

// Any OpenAI-compatible chat endpoint: base URL + bearer key + model id + output cap.
const callOpenAiChat = async (opts: {
  baseUrl: string;
  apiKey: string;
  model: string;
  prompt: string;
  maxTokens: number;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
}) => {
  const url = `${opts.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.apiKey}`,
      'Content-Type': 'application/json',
      ...(opts.extraHeaders || {}),
    },
    body: JSON.stringify({
      model: opts.model,
      messages: [{ role: 'user', content: opts.prompt }],
      max_tokens: opts.maxTokens,
    }),
  }, opts.timeoutMs ?? PROVIDER_TIMEOUT_MS);
  const data = await res.json();
  if (!res.ok || data?.error) {
    throw new Error(data?.error?.message || `Request failed (${res.status}).`);
  }
  if (data.choices?.[0]?.finish_reason === 'length') {
    throw new Error('The answer was cut short before it finished (the model reached its length limit). Try again, or pick another model.');
  }
  const content = data.choices?.[0]?.message?.content || '';
  if (!content.trim()) {
    throw new Error(`${opts.model} returned an empty answer.`);
  }
  return content;
};

// Provider layer. Every entry is switched on by the presence of its key env var, so adding a key
// turns it on without a code change. Base URLs can be overridden with <ID>_BASE_URL.
type ProviderSpec = {
  id: string;
  label: string;
  kind: 'openai' | 'gemini';
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
};

const buildProviderChain = (preferredId: string, preferredModel: string, imageOnly: boolean): ProviderSpec[] => {
  const env = (k: string) => Deno.env.get(k) || '';
  const accountId = env('CLOUDFLARE_ACCOUNT_ID');
  const all: ProviderSpec[] = [
    {
      id: 'openrouter',
      label: 'OpenRouter',
      kind: 'openai',
      baseUrl: env('OPENROUTER_BASE_URL') || 'https://openrouter.ai/api/v1',
      apiKey: env('OPENROUTER_API_KEY'),
      model: env('OPENROUTER_MODEL') || 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
      maxTokens: Number(env('OPENROUTER_MAX_TOKENS') || 8000),
    },
    {
      id: 'groq',
      label: 'Groq',
      kind: 'openai',
      baseUrl: env('GROQ_BASE_URL') || 'https://api.groq.com/openai/v1',
      apiKey: env('GROQ_API_KEY'),
      model: env('GROQ_MODEL') || 'llama-3.3-70b-versatile',
      maxTokens: Number(env('GROQ_MAX_TOKENS') || 4000),
    },
    {
      id: 'mistral',
      label: 'Mistral',
      kind: 'openai',
      baseUrl: env('MISTRAL_BASE_URL') || 'https://api.mistral.ai/v1',
      apiKey: env('MISTRAL_API_KEY'),
      model: env('MISTRAL_MODEL') || 'mistral-small-latest',
      maxTokens: Number(env('MISTRAL_MAX_TOKENS') || 4000),
    },
    {
      id: 'cohere',
      label: 'Cohere',
      kind: 'openai',
      baseUrl: env('COHERE_BASE_URL') || 'https://api.cohere.ai/compatibility/v1',
      apiKey: env('COHERE_API_KEY'),
      model: env('COHERE_MODEL') || 'command-r7b-12-2024',
      maxTokens: Number(env('COHERE_MAX_TOKENS') || 4000),
    },
    {
      id: 'cloudflare',
      label: 'Cloudflare Workers AI',
      kind: 'openai',
      baseUrl: env('CLOUDFLARE_BASE_URL') ||
        (accountId ? `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1` : ''),
      apiKey: env('CLOUDFLARE_API_TOKEN'),
      model: env('CLOUDFLARE_MODEL') || '@cf/meta/llama-3.1-8b-instruct',
      maxTokens: Number(env('CLOUDFLARE_MAX_TOKENS') || 4000),
    },
    {
      id: 'gemini',
      label: 'Gemini',
      kind: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: env('GEMINI_API_KEY'),
      model: env('GEMINI_MODEL') || 'gemini-3.5-flash',
      maxTokens: 4096,
    },
  ].filter((p) => Boolean(p.apiKey) && Boolean(p.baseUrl));

  const usable = imageOnly ? all.filter((p) => p.kind === 'gemini') : all;
  const preferred = usable.find((p) => p.id === preferredId);
  if (!preferred) return usable;
  const chosen: ProviderSpec = { ...preferred, model: preferredModel || preferred.model };
  return [chosen, ...usable.filter((p) => p.id !== preferred.id)];
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const geminiApiKey = Deno.env.get('GEMINI_API_KEY');
    const adminPasscode = Deno.env.get('ADMIN_PASSCODE');
    const supabaseUrl = Deno.env.get('SUPABASE_URL') || 'https://fdgdpntrusmownweofpo.supabase.co';
    const body = await req.json();

    // Provider routing: Gemini by default, OpenRouter when the visitor picks one of its models.
    const openRouterKey = Deno.env.get('OPENROUTER_API_KEY');
    const provider: 'gemini' | 'openrouter' = body.provider === 'openrouter' ? 'openrouter' : 'gemini';
    const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
    // Open Math is not a course: no professor style, no retrieved documents, no course instructions.
    const openMath = body.openMath === true || !body.course || body.course.id === 'open-math';

    const preferredId = provider === 'openrouter' ? 'openrouter' : 'gemini';

    // Try the visitor's provider first, then the rest of the configured chain. Only a request that
    // no provider could serve comes back as an error, and that error names the whole chain.
    const runChain = async (
      prompt: string,
      parts: any[],
      jsonMode: boolean,
      preferredModelId: string,
      imageOnly: boolean,
    ) => {
      const chain = buildProviderChain(preferredId, preferredModelId, imageOnly);
      const attempts: { provider: string; error: string }[] = [];
      const deadline = Date.now() + CHAIN_BUDGET_MS;
      for (const spec of chain) {
        const remaining = deadline - Date.now();
        if (remaining < MIN_ATTEMPT_MS) {
          attempts.push({ provider: spec.label, error: 'skipped: no time left in the chain budget' });
          continue;
        }
        const attemptTimeout = Math.min(remaining, PROVIDER_TIMEOUT_MS);
        try {
          const text =
            spec.kind === 'gemini'
              ? await callGemini(spec.apiKey, spec.model, parts, jsonMode, attemptTimeout)
              : await callOpenAiChat({
                  timeoutMs: attemptTimeout,
                  baseUrl: spec.baseUrl,
                  apiKey: spec.apiKey,
                  model: spec.model,
                  prompt,
                  maxTokens: spec.maxTokens,
                  extraHeaders:
                    spec.id === 'openrouter'
                      ? { 'HTTP-Referer': 'https://youssif07.github.io/mathmate-ai/', 'X-Title': 'MathMate AI' }
                      : undefined,
                });
          if (!text || !text.trim()) throw new Error('empty answer');
          return { text, spec, attempts, configured: chain.length > 0 };
        } catch (err) {
          const rawMessage = err instanceof Error ? err.message : String(err);
          const message = /abort/i.test(rawMessage) ? 'took too long to answer (timed out)' : rawMessage;
          attempts.push({ provider: spec.label, error: message });
          console.error(`solve-math: ${spec.id} failed: ${message}`);
        }
      }
      return { text: '', spec: null, attempts, configured: chain.length > 0 };
    };

    const chainError = (attempts: { provider: string; error: string }[], configured: boolean) => {
      const labels = attempts.map((a) => a.provider).join(', ');
      return jsonResponse(
        {
          error: configured
            ? `No provider could answer right now (${labels}). Try again in a minute.`
            : 'No model provider is configured on the server.',
          attempts,
        },
        502,
      );
    };

    // 1. Admin Document Indexing
    if (body.mode === 'index_document') {
      if (!adminPasscode) {
        return jsonResponse({ error: 'ADMIN_PASSCODE is not configured on the server.' }, 500);
      }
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
      const prompt = openMath
        ? `You are MathMate AI, a general mathematics tutor. No course or professor context applies.
Original Question: ${body.originalQuestion}
Previous Solution: ${JSON.stringify(body.currentSolution)}
Student Follow-up Question: ${body.followUpQuestion}
Respond clearly in ${body.language === 'ar' ? 'Arabic' : 'English'} using KaTeX ($...$ or $$...$$) for math.`
        : `You are MathMate AI, a university math tutor for ${body.course.name}.
Professor style rules: ${body.course.professorStyle}
Original Question: ${body.originalQuestion}
Previous Solution: ${JSON.stringify(body.currentSolution)}
Student Follow-up Question: ${body.followUpQuestion}
Respond clearly in ${body.language === 'ar' ? 'Arabic' : 'English'} using KaTeX ($...$ or $$...$$) for math.`;

      const res = await runChain(prompt, [{ text: prompt }], false, requestedModel, false);
      if (!res.text) return chainError(res.attempts, res.configured);
      return jsonResponse({
        reply: normalizeMathDelimiters(res.text),
        meta: { provider: res.spec!.id, model: res.spec!.model, answeredBy: res.spec!.label, attempts: res.attempts },
      });
    }

    // 2b. Arabic re-explanation of a solution that already exists. Same steps, same answer, no
    // second solve. Structured JSON keeps the model from echoing the prompt back as prose.
    if (body.mode === 'explain_ar') {
      const sol = body.solution || {};
      const steps = Array.isArray(sol.stepByStep)
        ? sol.stepByStep.map((step: any, i: number) => `${i + 1}) ${step}`).join('\n')
        : '';
      const prompt = `You explain a maths solution to an Egyptian university student in Egyptian colloquial Arabic (العامية المصرية), the way a student explains it to a classmate.

The solution to explain:
Given: ${sol.given || ''}
Required: ${sol.required || ''}
Formula used: ${sol.relevantFormula || ''}
Steps:
${steps}
Final answer: ${sol.finalAnswer || ''}

Write the explanation in Egyptian colloquial Arabic, not Modern Standard Arabic: بنجيب، بنقسم، بنعوّض، نطلع، خد بالك، يعني، كده. No formal phrases like "يتعين" or "نقوم بـ".
Explain the same steps in the same order and reach the same final answer. Never change the result.
Keep every formula, symbol and number in LaTeX exactly as written ($...$ inline, $$...$$ display). Never turn a formula into words.
Use the maths words students actually say in Egyptian lecture halls (المشتقة، التكامل، النهاية، نفكّك، نعوّض) and keep Latin letters as they are.

Return ONLY valid JSON with this shape:
{
  "intro": "one short sentence in Egyptian Arabic saying what the problem wants",
  "steps": ["first step in Egyptian Arabic with its formula", "second step", "..."],
  "closing": "one short sentence confirming the final answer"
}`;
      const res = await runChain(prompt, [{ text: prompt }], true, requestedModel, false);
      if (!res.text) return chainError(res.attempts, res.configured);
      let parsed: any = null;
      try {
        parsed = normalizeMathDelimiters(parseJsonBlock(res.text));
      } catch {
        parsed = { intro: '', steps: [normalizeMathDelimiters(res.text)], closing: '' };
      }
      const stepsOut = Array.isArray(parsed.steps)
        ? parsed.steps.map((step: any) => String(step))
        : String(parsed.steps || '')
            .split(/\n+/)
            .filter(Boolean);
      return jsonResponse({
        explanation: {
          intro: String(parsed.intro || ''),
          steps: stepsOut,
          closing: String(parsed.closing || ''),
        },
        meta: { provider: res.spec!.id, model: res.spec!.model, answeredBy: res.spec!.label, attempts: res.attempts },
      });
    }

    // 3. Solve New Question with Professor RAG Style
    const referencesText = openMath
      ? ''
      : (body.references || [])
          .map((r: any, idx: number) => `[Reference ${idx + 1}: ${r.title}]\n${r.content}`)
          .join('\n\n');

    const generalPrompt = `You are MathMate AI, a general mathematics tutor. Solve any mathematics problem from any level, with no course or professor context.
STRICT RULES:
1. Choose the most standard technique for the problem and name the rule or formula you use.
2. Show every intermediate step clearly. Use KaTeX ($...$ for inline, $$...$$ for display math).
3. Respond in ${body.language === 'ar' ? 'Arabic (keeping math symbols in LaTeX)' : 'English'}.
4. Return ONLY valid JSON matching this schema:
{
  "given": "string",
  "required": "string",
  "relevantFormula": "string",
  "stepByStep": ["step 1", "step 2", "..."],
  "finalAnswer": "string",
  "additionalExplanation": "string"
}`;

    const systemPrompt = openMath
      ? generalPrompt
      : `You are MathMate AI – Learn Mathematics the Way Your Professor Teaches It.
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

    const imageOnly = Boolean(body.imageBase64);
    let parsed: any = null;
    let lastRes: any = null;
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      lastRes = await runChain(questionText, parts, true, solveModel, imageOnly);
      if (!lastRes.text) break;
      try {
        parsed = parseJsonBlock(lastRes.text);
      } catch (err) {
        console.error(
          `solve-math: unreadable JSON from ${lastRes.spec?.id}:${lastRes.spec?.model} (attempt ${attempt + 1})`,
        );
      }
    }
    if (!parsed) return chainError(lastRes?.attempts || [], lastRes?.configured ?? true);

    const normalized = normalizeMathDelimiters(parsed);

    return jsonResponse({
      solution: {
        ...normalized,
        matchedExamples: (openMath ? [] : body.references || []).map((r: any) => ({
          title: r.title,
          snippet: r.content.slice(0, 220) + '...',
        })),
      },
      meta: {
        provider: lastRes?.spec?.id || provider,
        model: lastRes?.spec?.model || solveModel,
        answeredBy: lastRes?.spec?.label || '',
        attempts: lastRes?.attempts || [],
        openMath,
      },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
