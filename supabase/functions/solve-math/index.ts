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

// One explicit order, in one place: owner > admin > professor > student. Each gated surface names
// the minimum rank it needs, so a new role or a new admin surface is a line in this map rather than
// another special case buried in a handler.
const ROLE_RANK: Record<string, number> = { owner: 4, admin: 3, professor: 2, student: 1 };
const MODE_MIN_RANK: Record<string, number> = {
  upstream_status: 4,
  model_status: 4,
  admin_reset_password: 3,
  index_document: 2,
};
const rankOf = (role: string) => ROLE_RANK[String(role || '').toLowerCase()] ?? 0;
const rankRefusal = (mode: string, role: string) =>
  jsonResponse({ error: 'Not allowed for your role.', code: 'forbidden', mode, role: role || 'student' }, 403);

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
// One key per question: the same problem, in the same course, language and operation, gets the same
// answer. Nothing about the person asking is part of the key, so a hit can only ever hand back the
// same maths, never another account's data.
const answerCacheKey = async (question: string, courseId: string, lang: string, operation: string) => {
  const normal = question.toLowerCase().replace(/\s+/g, ' ').replace(/[.\u060c,]+$/g, '').trim();
  const raw = [normal, courseId || 'open', lang || 'en', operation || 'auto'].join('|');
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
};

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

// A delivered answer must be complete, unrefused and verified before it reaches the student.
// Anything that fails here is rejected and the chain moves to the next provider automatically.
const REFUSAL_RE =
  /\b(i can(?:no|')?t|i cannot|i'm unable|i am unable|unable to (?:solve|answer|provide)|as an ai|sorry, but i)\b/i;
const verifyAnswer = (raw: string, jsonMode: boolean): { ok: boolean; reason: string; parsed?: any } => {
  const text = String(raw || '').trim();
  if (!text) return { ok: false, reason: 'empty answer' };
  // The length floor is for prose answers. A structured answer to a short question ("derivative of
  // 5x") is legitimately tiny, and rejecting it here is what sent the chain hunting for another
  // lane and cost the student half a minute.
  if (!jsonMode && text.length < 80) return { ok: false, reason: 'answer too short to be a full solution' };
  if (REFUSAL_RE.test(text.slice(0, 800))) return { ok: false, reason: 'the model refused instead of solving' };
  const dollars = (text.match(/\$/g) || []).length;
  if (dollars % 2 !== 0) return { ok: false, reason: 'answer was cut off mid-formula' };
  if (!jsonMode) return { ok: true, reason: '' };

  let parsed: any = null;
  try {
    parsed = parseJsonBlock(text);
  } catch (_e) {
    return { ok: false, reason: 'answer was cut off or not valid JSON' };
  }
  // Models do not all use the same key names, and one that answered {"final_answer":"5"} was being
  // thrown away as "no final answer", which then cost the student a walk through every lane.
  if (typeof parsed === 'string') parsed = { finalAnswer: parsed, stepByStep: [parsed] };
  if (!parsed || typeof parsed !== 'object') return { ok: false, reason: 'answer was not a solution object' };
  // Some models wrap the solution one level down ({"solution": {...}}); unwrap before giving up.
  for (const wrapper of ['solution', 'response', 'data', 'result']) {
    const inner = (parsed as any)?.[wrapper];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const flat = { ...inner };
      if (typeof (parsed as any).finalAnswer === 'string') flat.finalAnswer = (parsed as any).finalAnswer;
      if (Array.isArray((parsed as any).stepByStep)) flat.stepByStep = (parsed as any).stepByStep;
      parsed = flat;
      break;
    }
  }
  // A numeric answer is still an answer: {"finalAnswer": 5} was being read as "no final answer"
  // because only strings were accepted, and on a question whose answer is a bare number that
  // rejected every lane that answered correctly.
  const firstString = (obj: any, keys: string[]) => {
    const asText = (v: any): string => {
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (typeof v === 'number' && Number.isFinite(v)) return String(v);
      if (typeof v === 'boolean') return String(v);
      if (v && typeof v === 'object' && 'value' in v) return asText((v as any).value);
      return '';
    };
    for (const k of keys) {
      const got = asText(obj?.[k]);
      if (got) return got;
    }
    return '';
  };
  const finalAnswer = firstString(parsed, ['finalAnswer', 'final_answer', 'answer', 'result', 'Final Answer', 'final']);
  // A one-character answer is still an answer when the answer is a single digit or a single symbol
  // ("5", "x", "pi"): the old two-character floor threw those away and sent the chain hunting for
  // another lane even though the model had answered correctly. Only an answer with no letter and no
  // digit in it at all is junk.
  if (!finalAnswer || !/[\p{L}\p{N}]/u.test(finalAnswer)) return { ok: false, reason: 'no final answer' };
  if (/^(n\/?a|unknown|none|\?+|-+)$/i.test(finalAnswer)) return { ok: false, reason: 'final answer was empty' };
  const rawSteps =
    parsed.stepByStep || parsed.step_by_step || parsed.steps || parsed.solution_steps || parsed.solutionSteps || [];
  const steps = Array.isArray(rawSteps)
    ? rawSteps.filter((s: any) => typeof s === 'string' && s.trim().length > 0)
    : [];
  if (steps.length < 1) return { ok: false, reason: 'no worked steps' };
  // A worked check is expected of a real multi-step solution, not of a one-line answer. Demanding it
  // on a short question rejected correct answers and started the whole lane walk.
  const worked = steps.join(' ') + ' ' + String(parsed.additionalExplanation || '') + ' ' + finalAnswer;
  if (steps.length >= 4 && !/(verif|substitut|check(?:ing)? (?:by|against|the result))/i.test(worked)) {
    return { ok: false, reason: 'no verification step in the answer' };
  }
  return { ok: true, reason: '', parsed };
};

const PROVIDER_TIMEOUT_MS = 45000;
// How long a lane that answered in the wrong shape is skipped for. This started at five minutes, then
// a minute, and both were too long: a wrong shape is one bad answer to one question, not a sick lane,
// and benching a Groq lane for a minute over it pushed real solves onto Cohere. Twenty seconds is
// enough to stop the immediate repeat inside the same request and short enough that the next student
// still gets the fast lane.
const SHAPE_PARK_MS = 20 * 1000;
// A lane that takes the connection and then sends nothing back is the expensive failure: it eats a
// student's whole wait. Headers must arrive inside this window or the lane is dropped.
const HEAD_TIMEOUT_MS = 15000;
// Hard ceiling for the whole chain: no single dead provider can eat the visitor's whole wait.
const CHAIN_BUDGET_MS = 80000;
const MIN_ATTEMPT_MS = 6000;
// A solve is capped at 30 seconds. Past that the student gets a fast, honest "try again" instead of a
// late answer: a solution nobody is still waiting for is worth less than the next attempt.
const SOLVE_DEADLINE_MS = 27000;
// The deadline governs, not a pass count: a slow success beats a fast failure. The pass count is
// only a safety net against a loop that somehow never sleeps, and the gap between passes is what
// the provider itself asks for.
const MAX_CHAIN_PASSES = 40;
const PASS_BACKOFF_MS = 2000;
// One finished solve starts a cooldown before the same account may ask again, so one student cannot
// hold a lane with a burst of questions while others wait. Enforced here, not in the browser.
const SOLVE_COOLDOWN_SECONDS = 60;
// Accounts that are never paced. The role in profiles covers these and anyone promoted later; the
// email list covers an account that signs in before its role is set.
const OWNER_EMAILS = ['youssif20077@gmail.com', 'youssifsalama019@gmail.com'];
// Providers say how long to wait in their own words ("Please try again in 12.5s"). Sleeping exactly
// that long is the difference between a student served at 40s and an error at 24s.
const RETRY_HINT_RE = /(?:try again|retry) in ([0-9]+(?:\.[0-9]+)?)\s*(ms|milliseconds?|s|secs?|seconds?)/i;
// The Horde is the overflow path and is slow by nature; it always gets at least this long.
const LAST_PROVIDER_MIN_MS = 30000;

const fetchWithTimeout = async (url: string, init: RequestInit, timeoutMs = PROVIDER_TIMEOUT_MS) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
};

// One provider exchange under a single deadline that also covers reading the body, because a lane
// that answers with headers and then trickles is exactly the case a header-only timer misses.
const providerFetch = async (url: string, init: RequestInit, timeoutMs: number) => {
  const controller = new AbortController();
  const headMs = Math.min(HEAD_TIMEOUT_MS, timeoutMs);
  let stalled = false;
  const total = setTimeout(() => controller.abort(), timeoutMs);
  const head = setTimeout(() => {
    stalled = true;
    controller.abort();
  }, headMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    clearTimeout(head);
    const text = await res.text();
    return { res, text };
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (stalled) throw new Error('accepted the request but sent nothing back within ' + Math.round(headMs / 1000) + 's');
    if (/abort/i.test(m)) throw new Error('took too long to answer (timed out)');
    throw e;
  } finally {
    clearTimeout(total);
    clearTimeout(head);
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
  const { res, text } = await providerFetch(url, {
    method: 'POST',
    headers: {
      // A few free endpoints are open and refuse a bogus bearer, so the key "none" means
      // "send no auth header at all" instead of inventing a token.
      ...(opts.apiKey && opts.apiKey !== 'none' ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
      'Content-Type': 'application/json',
      ...(opts.extraHeaders || {}),
    },
    body: JSON.stringify({
      model: opts.model,
      messages: [{ role: 'user', content: opts.prompt }],
      max_tokens: opts.maxTokens,
    }),
  }, opts.timeoutMs ?? PROVIDER_TIMEOUT_MS);
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch (_e) {
    data = null;
  }
  if (!res.ok || data?.error) {
    throw new Error(data?.error?.message || `Request failed (${res.status}).`);
  }
  if (!data) throw new Error('The answer was not readable JSON.');
  if (data.choices?.[0]?.finish_reason === 'length') {
    throw new Error('The answer was cut short before it finished (the model reached its length limit). Try again, or pick another model.');
  }
  const content = data.choices?.[0]?.message?.content || '';
  if (!content.trim()) {
    throw new Error(`${opts.model} returned an empty answer.`);
  }
  return content;
};

// Cohere v2 has its own chat schema (messages with role/content, and the reply arrives as a list
// of content blocks), so it cannot share the OpenAI client.
const callCohere = async (opts: {
  baseUrl: string;
  apiKey: string;
  model: string;
  prompt: string;
  maxTokens: number;
  timeoutMs?: number;
}) => {
  const url = `${opts.baseUrl.replace(/\/$/, '')}/chat`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${opts.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: opts.model,
      messages: [{ role: 'user', content: opts.prompt }],
      max_tokens: opts.maxTokens,
    }),
  }, opts.timeoutMs ?? PROVIDER_TIMEOUT_MS);
  const data: any = await res.json().catch(() => null);
  if (!res.ok || data?.error) {
    throw new Error(data?.error?.message || data?.message || `Request failed (${res.status}).`);
  }
  if (data?.finish_reason === 'MAX_TOKENS') {
    throw new Error('The answer was cut short before it finished (the model reached its length limit). Try again, or pick another model.');
  }
  const content = Array.isArray(data?.message?.content)
    ? data.message.content.map((b: any) => (typeof b === 'string' ? b : b?.text || '')).join('')
    : '';
  if (!content.trim()) throw new Error(`${opts.model} returned an empty answer.`);
  return content;
};

// Provider layer. Every entry is switched on by the presence of its key env var, so adding a key
// turns it on without a code change. Base URLs can be overridden with <ID>_BASE_URL.
type ProviderSpec = {
  id: string;
  label: string;
  kind: 'openai' | 'gemini' | 'cohere';
  resetPeriod?: 'day' | 'month';
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  timeoutMs?: number;
};

const COOLDOWN_URL = (Deno.env.get('SUPABASE_URL') || 'https://fdgdpntrusmownweofpo.supabase.co') + '/rest/v1/provider_cooldowns';
// Any server key the project exposes, resolved the same way the document writer resolves it.
const serverKey = () => candidateServerKeys()[0]?.key || '';

// A provider that hit its quota is remembered in the database so a fresh instance does not retry it.
const loadCooldowns = async (): Promise<Record<string, number>> => {
  const key = serverKey();
  if (!key) return {};
  try {
    const res = await fetchWithTimeout(COOLDOWN_URL + '?select=provider,model,until', {
      headers: { apikey: key, Authorization: 'Bearer ' + key },
    }, 5000);
    if (!res.ok) return {};
    const rows = (await res.json()) as { provider: string; model: string; until: string }[];
    const out: Record<string, number> = {};
    for (const r of rows) out[r.provider + ':' + r.model] = Date.parse(r.until) || 0;
    return out;
  } catch (_e) {
    return {};
  }
};

// Gemini free quotas reset at midnight Pacific; 07:00 UTC is never later than the real reset.
// Pacific midnight, DST-aware: a fixed 07:00 UTC is only right while Pacific is on summer time,
// and parking a model an hour past its real reset throws away capacity.
const pacificOffsetMinutes = (utcMs: number) => {
  const part = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', timeZoneName: 'shortOffset' })
    .formatToParts(new Date(utcMs))
    .find((p) => p.type === 'timeZoneName')?.value || 'GMT-8';
  const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(part);
  if (!m) return -480;
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3] || 0));
};

const msUntilGeminiReset = () => {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .formatToParts(now)
    .reduce((acc, p) => ({ ...acc, [p.type]: p.value }), {} as Record<string, string>);
  const y = Number(parts.year);
  const mo = Number(parts.month);
  const d = Number(parts.day);
  let midnightUtc = Date.UTC(y, mo - 1, d + 1, 0, 0, 0);
  midnightUtc -= pacificOffsetMinutes(midnightUtc) * 60000;
  if (midnightUtc <= now.getTime()) {
    midnightUtc = Date.UTC(y, mo - 1, d + 2, 0, 0, 0);
    midnightUtc -= pacificOffsetMinutes(midnightUtc) * 60000;
  }
  return midnightUtc - now.getTime() + 60000;
};

const msUntilUtcMidnight = () => {
  const now = new Date();
  const t = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
  return t.getTime() - now.getTime() + 60000;
};

// A monthly allowance cannot be refreshed at midnight, so those lanes park until the first of the
// next month instead of being retried (and re-failing) every day.
const msUntilMonthlyReset = () => {
  const now = new Date();
  const t = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 5, 0));
  return t.getTime() - now.getTime();
};

const markCooldown = async (spec: ProviderSpec, message: string, msOverride?: number) => {
  const key = serverKey();
  if (!key) return;
  // A provider refusing the request because of what we sent (an empty prompt, a malformed body) says
  // nothing about the lane's health. Parking on one of those took our best lane out for ten minutes
  // and turned a single bad request into "the tutor is busy" for everyone. Only park on a reason that
  // means the lane itself is unwell.
  if (/empty input|empty prompt|prompt is empty|contents must not be empty|invalid argument|invalid json payload/i.test(message)) {
    console.error(`solve-math: ${spec.id}:${spec.model} refused the request shape, not parked: ${message}`);
    return;
  }
  // Two different limits used to be parked the same way, and that was the bug: a "try again in 10s"
  // tokens-per-minute limit took the lane out for the rest of the day. A per-minute limit now parks
  // the lane only for the wait the provider names; only a real daily or monthly allowance waits for
  // its reset.
  const dailyQuota =
    /free-models-per-day|per day|per-day|daily|monthly|exceeded your current quota|quota exceeded for metric|check your plan and billing/i.test(
      message,
    );
  const perMinute =
    /per minute|per-minute|tokens per minute|requests per minute|\bTPM\b|\bRPM\b|\bOTPM\b|rate limit|429/i.test(message);
  // A "high demand" 503 clears in seconds, so it parks a model only briefly; real quota lasts until reset.
  const isBusy = /high demand|503|temporarily|unavailable/i.test(message);
  // Gemini's free quotas reset at midnight Pacific; OpenRouter's free-model counter resets at midnight UTC.
  const reset =
    spec.kind === 'gemini'
      ? msUntilGeminiReset()
      : spec.resetPeriod === 'month'
        ? msUntilMonthlyReset()
        : msUntilUtcMidnight();
  // A "high demand" 503 is per request, not per window: retrying the same model seconds later can work,
  // so it is not parked at all. Only real quota exhaustion and hard errors are remembered.
  // A model with no live worker right now is a temporary gap, not a reason to park it.
  // The Horde words it as "No online worker can serve this request", which the old pattern missed, so
  // a temporary gap in worker supply was parked like a real failure.
  if (/no worker|no_eligible_worker|no online worker|no eligible worker|no workers available/i.test(message)) return;
  if (isBusy && !dailyQuota && !perMinute) return;
  // An answer that was cut off, or one that came back in the wrong shape, is not the lane being
  // unwell: the first is our own max_tokens ceiling and the second is one bad answer to one question.
  // Both used to fall through to the ten-minute hard-error park below, which is how one truncated
  // answer took a Groq lane out for ten minutes and turned a four-second solve into a minute.
  const shapeOrLength =
    /wrong answer shape|cut short|length limit|max_tokens|maxoutputtokens|token limit|empty answer|not readable json/i.test(
      message,
    );
  // Every park below is chosen for its reason and none of them inherits a default. The single fallback
  // used to be ten minutes, so a timeout, a retired model and a real quota exhaustion all cost a lane
  // the same stretch of the day.
  const PARK_UNKNOWN_MS = 60 * 1000;
  const PARK_TIMEOUT_MS = 2 * 60 * 1000;
  const PARK_TOO_LARGE_MS = 30 * 60 * 1000;
  const PARK_AUTH_MS = 60 * 60 * 1000;
  const PARK_GONE_MS = 6 * 60 * 60 * 1000;
  const authFailed = /\b401\b|\b403\b|unauthorized|forbidden|invalid api key|incorrect api key|authentication/i.test(
    message,
  );
  const modelGone =
    /\b404\b|\b410\b|model not found|no such model|decommissioned|retired|no longer available|does not exist/i.test(
      message,
    );
  const momentish =
    /took too long|timed out|timeout|sent nothing back|abort|connection refused|error sending request|error trying to connect|fetch failed|network|socket|ECONN|\b50[234]\b/i.test(
      message,
    );
  let ms = PARK_UNKNOWN_MS;
  if (dailyQuota) {
    // The only long park: a real allowance that cannot come back before its reset.
    ms = reset;
  } else if (shapeOrLength) {
    ms = SHAPE_PARK_MS;
  } else if (/request too large/i.test(message)) {
    // The request is bigger than this model's per-minute output ceiling: retrying the same call in a
    // minute cannot help, so it waits like a hard error instead of a rate limit.
    ms = PARK_TOO_LARGE_MS;
  } else if (perMinute) {
    const named = /try again in\s*([0-9]+(?:\.[0-9]+)?)\s*(ms|s|m\b|seconds?|minutes?)/i.exec(message);
    let wait = 60000;
    if (named) {
      const value = Number(named[1]);
      const unit = named[2].toLowerCase();
      wait = unit === 'ms' ? value : unit.startsWith('m') ? value * 60000 : value * 1000;
      wait = Math.round(wait * 1.2) + 2000;
    }
    ms = Math.min(180000, Math.max(15000, wait));
  } else if (authFailed) {
    // A rejected key does not fix itself this minute; someone has to change it.
    ms = PARK_AUTH_MS;
  } else if (modelGone) {
    // A retired model does not come back at all. Six hours stops the pointless round trip without
    // pretending the lane will heal on its own.
    ms = PARK_GONE_MS;
  } else if (momentish) {
    // A timeout or a dropped connection is usually the provider having a moment, not a dead lane.
    ms = PARK_TIMEOUT_MS;
  }
  // A lane that answers with the wrong shape has not been rate limited; it is just bad at this
  // question right now. Parking it briefly stops every later student from paying its round trip
  // again, without taking a good lane out for the day.
  if (msOverride) ms = msOverride;
  try {
    await fetchWithTimeout(COOLDOWN_URL + '?on_conflict=provider,model', {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates',
      },
      body: JSON.stringify({
        provider: spec.id,
        model: spec.model,
        until: new Date(Date.now() + ms).toISOString(),
        reason: message.slice(0, 300),
      }),
    }, 5000);
  } catch (_e) {
    // cooldowns are best effort: never fail a solve because the store was slow
  }
};


// ---- Access control: a signed-in user, with a daily allowance from the tiers table ----
const SUPABASE_URL_ENV = Deno.env.get('SUPABASE_URL') || 'https://fdgdpntrusmownweofpo.supabase.co';
const AUTH_URL = (Deno.env.get('SUPABASE_URL') || 'https://fdgdpntrusmownweofpo.supabase.co') + '/auth/v1';
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') || '';

const serverHeaders = () => {
  const key = serverKey();
  return { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
};

// The platform lets a request through with the publishable key alone, so the user is checked here.
// The site-wide maintenance switch, read from one row in app_settings. While it is on, only the
// owner's own accounts get past the door here: the page can hide itself, but this is the line that
// actually refuses the work. A switch that cannot be read counts as on, so a broken read never
// quietly opens the site.
const maintenanceLockOn = async (): Promise<boolean> => {
  try {
    const res = await fetchWithTimeout(
      SUPABASE_URL_ENV + '/rest/v1/rpc/app_maintenance',
      { method: 'POST', headers: serverHeaders(), body: '{}' },
      4000,
    );
    if (!res.ok) return true;
    const on = await res.json().catch(() => null);
    return on === true;
  } catch (_e) {
    return true;
  }
};

// Exemption is by account, never by role name typed by a client and never by university domain.
const isOwnerAccount = async (uid: string): Promise<boolean> => {
  if (!uid) return false;
  try {
    const res = await fetchWithTimeout(
      SUPABASE_URL_ENV + '/rest/v1/profiles?user_id=eq.' + encodeURIComponent(uid) + '&select=role',
      { headers: serverHeaders() },
      4000,
    );
    if (!res.ok) return false;
    const rows = await res.json().catch(() => []);
    return Boolean(rows && rows[0] && String(rows[0].role || '').toLowerCase() === 'owner');
  } catch (_e) {
    return false;
  }
};

const maintenanceRefusal = () =>
  jsonResponse(
    {
      error: '\u0627\u0644\u0645\u0648\u0642\u0639 \u062a\u062d\u062a \u0627\u0644\u062a\u062d\u062f\u064a\u062b\u060c \u062c\u0631\u0651\u0628 \u062a\u0627\u0646\u064a \u0628\u0639\u062f \u0634\u0648\u064a\u0629',
      message: 'The site is under maintenance. Please try again in a little while.',
      code: 'maintenance',
    },
    503,
  );

const authUser = async (token: string): Promise<{ id: string; email: string; confirmed: boolean } | null> => {
  if (!token || !ANON_KEY) return null;
  try {
    const res = await fetchWithTimeout(AUTH_URL + '/user', {
      headers: { apikey: ANON_KEY, Authorization: 'Bearer ' + token },
    }, 5000);
    if (!res.ok) return null;
    const u = await res.json();
    return u && u.id
      ? { id: u.id, email: (u.email || '').toLowerCase(), confirmed: Boolean(u.email_confirmed_at || u.confirmed_at) }
      : null;
  } catch (_e) {
    return null;
  }
};

const ADMIN_EMAILS = (Deno.env.get('ADMIN_EMAILS') || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

// Tier is data: the domain list lives in university_domains, the numbers in tiers.
const tierForEmail = async (email: string) => {
  if (ADMIN_EMAILS.includes(email)) return 'admin';
  const domain = email.split('@')[1] || '';
  if (!domain) return 'free';
  try {
    const res = await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/university_domains?select=domain', { headers: serverHeaders() }, 4000);
    if (res.ok) {
      const rows = (await res.json()) as { domain: string }[];
      const hit = rows.some((r) => {
        const d = r.domain.toLowerCase();
        return domain === d || domain.endsWith('.' + d);
      });
      if (hit) return 'university';
    }
  } catch (_e) {
    // fall through to the free tier
  }
  return 'free';
};

const ensureProfile = async (user: { id: string; email: string }) => {
  try {
    await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/profiles?on_conflict=user_id', {
      method: 'POST',
      headers: { ...serverHeaders(), Prefer: 'resolution=ignore-duplicates,return=representation' },
      body: JSON.stringify({ user_id: user.id, email: user.email, tier: await tierForEmail(user.email) }),
    }, 5000);
  } catch (_e) {
    // a missing profile row is repaired on the next request
  }
  try {
    const res = await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/profiles?user_id=eq.' + user.id + '&select=tier,role,daily_limit_override,bonus_solves,solve_balance,balance_date,referral_code', { headers: serverHeaders() }, 4000);
    if (res.ok) {
      const rows = (await res.json()) as { tier: string; role: string; daily_limit_override: number | null; bonus_solves: number | null; solve_balance: number | null; balance_date: string | null; referral_code: string | null }[];
      if (rows[0]?.tier) {
        return {
          tier: rows[0].tier,
          role: rows[0].role || 'student',
          override: typeof rows[0].daily_limit_override === 'number' ? rows[0].daily_limit_override : null,
          // Promo problems ride on top of whatever limit applies, and are spent only once the
          // normal daily allowance is used up, so they carry across the 24 hour window.
          bonus: typeof rows[0].bonus_solves === 'number' ? rows[0].bonus_solves : 0,
          balance: typeof rows[0].solve_balance === 'number' ? rows[0].solve_balance : null,
          balanceDate: rows[0].balance_date || null,
          referralCode: rows[0].referral_code || '',
        };
      }
    }
  } catch (_e) {
    // fall through
  }
  return { tier: 'free', role: 'student', override: null, bonus: 0, balance: null, balanceDate: null, referralCode: '' };
};

// Owner, admin and professor are not rationed: no daily cap, no balance, no charge. This is the one
// list every gate reads (solving, exams, tickets), so no screen can cover two of the three roles and
// forget the third. A per-user daily_limit_override still wins over it.
const UNRATIONED_ROLES = ['owner', 'admin', 'professor'];
const isUnrationed = (role?: string | null) => UNRATIONED_ROLES.indexOf(String(role || '')) !== -1;

const WINDOW_MS = 24 * 60 * 60 * 1000;

// The 24 hour window is a date comparison on the stored window_start, not a scheduled job.
const checkUsage = async (user: { id: string; email: string }) => {
  const profile = await ensureProfile(user);
  const tier = profile.tier;
  const override = profile.override ?? null;
  // A professor or the owner is not rationed like a student, unless an admin set a limit on them.
  if (override === null && isUnrationed(profile.role)) {
    return { allowed: true, tier, limit: -1, used: 0, resetsAt: '', role: profile.role, referralCode: profile.referralCode };
  }
  let limit = 5;
  try {
    const res = await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/tiers?name=eq.' + encodeURIComponent(tier) + '&select=daily_limit', { headers: serverHeaders() }, 4000);
    if (res.ok) {
      const rows = (await res.json()) as { daily_limit: number }[];
      if (typeof rows[0]?.daily_limit === 'number') limit = rows[0].daily_limit;
    }
  } catch (_e) {
    // keep the free default
  }
  // The per-user override is no longer a limit. An admin's number is a one-time credit added to the
  // balance when it is set (admin_set_limit), so the daily figure is always the account's own tier.
  // A value left over from the old meaning would otherwise hand out that number every single day.
  const bonus = typeof (profile as any).bonus === 'number' ? (profile as any).bonus : 0;
  if (limit < 0) return { allowed: true, tier, limit, used: 0, resetsAt: '', role: profile.role, referralCode: profile.referralCode };
  // Promo problems are added on top, with no ceiling: a code that adds a million adds a million.
  if (bonus > 0) limit = limit + bonus;

  // The allowance is a running balance, not a counter that resets: whatever is left carries over
  // and each new day adds the tier's daily amount on top of it. The rollover is applied lazily on
  // the next read, so there is no scheduled job to miss.
  const today = new Date().toISOString().slice(0, 10);
  let balance = typeof profile.balance === 'number' ? profile.balance : null;
  let balanceDate = profile.balanceDate || null;
  let foldedBonus = 0;
  // Every change to the balance is written to the ledger as it happens, so the admin breakdown is a
  // sum of recorded events and never a subtraction worked out after the fact.
  const opening = typeof profile.balance === 'number' ? profile.balance : 0;
  let seeded = false;
  let rolloverDelta = 0;
  if (balance === null) {
    // First read under the balance model: seed it from the old daily counter so nothing is lost.
    let usedToday = 0;
    try {
      const res = await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/usage_windows?user_id=eq.' + user.id + '&select=window_start,solves', { headers: serverHeaders() }, 4000);
      if (res.ok) {
        const rows = (await res.json()) as { window_start: string; solves: number }[];
        if (rows[0] && Date.now() - (Date.parse(rows[0].window_start) || 0) < WINDOW_MS) usedToday = rows[0].solves || 0;
      }
    } catch (_e) {
      // a missing row means nothing was used today
    }
    balance = Math.max(0, limit + bonus - usedToday);
    balanceDate = today;
    seeded = true;
  } else if (balanceDate !== today) {
    const days = Math.max(0, Math.round((Date.parse(today) - Date.parse(balanceDate || today)) / 86400000));
    rolloverDelta = limit * days;
    balance = balance + limit * days;
    balanceDate = today;
  }
  // A promo credit is a one-time addition to the balance, folded in once and then cleared, so it
  // is never handed out again on the next day's rollover.
  if (bonus > 0) {
    balance = balance + bonus;
    foldedBonus = bonus;
  }
  const events: { kind: string; delta: number; note: string }[] = [];
  if (seeded) {
    events.push({ kind: 'daily', delta: balance - opening - foldedBonus, note: 'starting balance' });
  } else if (rolloverDelta !== 0) {
    events.push({ kind: 'daily', delta: rolloverDelta, note: 'the tier each day' });
  }
  if (foldedBonus > 0) events.push({ kind: 'promo', delta: foldedBonus, note: 'promo codes redeemed' });
  if (profile.balance !== balance || profile.balanceDate !== balanceDate || foldedBonus > 0) {
    await saveBalance(user.id, balance, balanceDate, foldedBonus > 0, events);
  }
  // No reset time: the balance is a running total, so nothing is taken away at any hour. The page
  // says the leftover carries over instead of showing a countdown to a reset.
  return { allowed: balance > 0, tier, limit: balance, used: 0, balance, resetsAt: '', daily: limit, role: profile.role, referralCode: profile.referralCode };
};

const saveBalance = async (userId: string, balance: number, date: string, clearBonus: boolean, events: { kind: string; delta: number; note: string }[] = []) => {
  try {
    const patch: Record<string, unknown> = { solve_balance: balance, balance_date: date };
    if (clearBonus) patch.bonus_solves = 0;
    const res = await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/profiles?user_id=eq.' + userId, {
      method: 'PATCH',
      headers: { ...serverHeaders(), Prefer: 'return=minimal' },
      body: JSON.stringify(patch),
    }, 4000);
    // Only write the ledger rows once the balance itself is stored, so the two never drift apart.
    if (!res.ok) return;
    for (const ev of events) {
      if (!ev.delta) continue;
      await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/rpc/log_balance', {
        method: 'POST',
        headers: { ...serverHeaders(), Prefer: 'return=minimal' },
        body: JSON.stringify({ p_user: userId, p_kind: ev.kind, p_delta: ev.delta, p_note: ev.note }),
      }, 4000);
    }
  } catch (_e) {
    // the next read recomputes the same balance from the stored values
  }
};

const recordSolve = async (user: { id: string }, used: number, free = false) => {
  try {
    await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/usage_windows?on_conflict=user_id', {
      method: 'POST',
      headers: { ...serverHeaders(), Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({ user_id: user.id, window_start: new Date().toISOString(), solves: used + 1, updated_at: new Date().toISOString() }),
    }, 5000);
  } catch (_e) {
    // counting is best effort; the next request re-reads the stored number
  }
  // Spend one from the running balance. Done in the database so two tabs cannot both spend the
  // same last solve from a stale copy held in the function. An unrationed account is never debited,
  // so its stored balance cannot drift below zero behind its back.
  if (!free) {
    try {
      await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/rpc/decrement_solve_balance', {
        method: 'POST',
        headers: serverHeaders(),
        body: JSON.stringify({ p_user_id: user.id }),
      }, 5000);
    } catch (_e) {
      // the solve is already answered; a missed decrement is corrected on the next rollover read
    }
  }
  // Daily streak: one solve on a UTC day keeps it alive, a skipped day starts it again at 1.
  // The arithmetic lives in the database so two tabs cannot both extend the same day.
  try {
    await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/rpc/bump_streak', {
      method: 'POST',
      headers: serverHeaders(),
      body: JSON.stringify({ p_user_id: user.id }),
    }, 5000);
  } catch (_e) {
    // a streak is a nicety; a missed bump corrects itself on the next solve
  }
};

// ---- Provider lanes ------------------------------------------------------------------
// The chain is data: one row per lane in provider_lanes. Adding a provider is a row plus a
// secret, never a code change. The hardcoded list below survives only as a fallback for the
// case where the table is missing or empty.
type LaneRow = {
  id: string;
  provider: string;
  label: string;
  kind: 'openai' | 'gemini';
  base_url: string;
  model: string;
  api_key_env: string;
  key_default: string | null;
  reset_period: string | null;
  max_tokens: number;
  timeout_ms: number | null;
  position: number;
  enabled: boolean;
  daily_limit: number | null;
  notes: string | null;
};

const loadLanes = async (): Promise<LaneRow[]> => {
  try {
    const res = await fetchWithTimeout(
      SUPABASE_URL_ENV + '/rest/v1/provider_lanes?select=id,provider,label,kind,base_url,model,api_key_env,key_default,reset_period,max_tokens,timeout_ms,position,enabled,daily_limit,notes&order=position.asc',
      { headers: serverHeaders() },
      5000,
    );
    if (!res.ok) return [];
    const rows = await res.json();
    return Array.isArray(rows) ? (rows as LaneRow[]) : [];
  } catch (_e) {
    return [];
  }
};

const buildProviderChain = async (preferredId: string, preferredModel: string, imageOnly: boolean): Promise<ProviderSpec[]> => {
  const env = (k: string) => Deno.env.get(k) || '';
  const lanes = await loadLanes();
  // Some lanes are open by design (AI Horde accepts an anonymous token), so a lane can
  // carry a default key instead of requiring a secret.
  const laneKey = (l: LaneRow) => env(l.api_key_env) || l.key_default || '';
  if (lanes.length) {
    const configured = lanes
      .filter((l) => l.enabled && laneKey(l))
      .map((l): ProviderSpec => ({
        id: l.provider,
        label: l.label,
        kind: l.kind === 'gemini' ? 'gemini' : l.kind === 'cohere' ? 'cohere' : 'openai',
        resetPeriod: l.reset_period === 'month' ? 'month' : 'day',
        baseUrl: l.base_url.replace('{account_id}', env('CLOUDFLARE_ACCOUNT_ID')),
        apiKey: laneKey(l),
        model: l.model,
        maxTokens: l.max_tokens,
        timeoutMs: l.timeout_ms ?? undefined,
      }));
    // The Horde is the slowest and least private, so it only ever answers last.
    const orderedLanes = [...configured.filter((s) => s.id !== 'aihorde'), ...configured.filter((s) => s.id === 'aihorde')];
    const baseLanes = imageOnly ? orderedLanes.filter((s) => s.kind === 'gemini') : orderedLanes;
    // Groq meters every model separately: 30 RPM, 8K TPM, 1,000 requests and 200,000 tokens a day
    // each. Sending every solve to the same model first burns one bucket while two sit idle, so the
    // leading Groq model rotates once a minute. A 429 on one model still parks only that model and
    // the chain moves straight on to the next Groq model.
    const rotateGroq = (lanes: ProviderSpec[]): ProviderSpec[] => {
      const groq = lanes.filter((l) => l.id === 'groq');
      if (groq.length < 2) return lanes;
      const start = Math.floor(Date.now() / 60000) % groq.length;
      const rotated = [...groq.slice(start), ...groq.slice(0, start)];
      let i = 0;
      return lanes.map((l) => (l.id === 'groq' ? rotated[i++] : l));
    };
    const usableLanes = rotateGroq(baseLanes);
    const preferredLane = usableLanes.find((p) => p.id === preferredId);
    if (!preferredLane) return usableLanes;
    return [{ ...preferredLane, model: preferredModel || preferredLane.model }, ...usableLanes.filter((p) => p !== preferredLane)];
  }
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
      id: 'aihorde',
      label: 'AI Horde',
      kind: 'openai',
      baseUrl: env('AIHORDE_BASE_URL') || 'https://oai.aihorde.net/v1',
      // The Horde accepts the anonymous token 0000000000; no account exists behind it.
      apiKey: env('AIHORDE_KEY') || '0000000000',
      model: env('AIHORDE_MODEL') || 'Qwen/Qwen4-35B-A3B',
      maxTokens: Number(env('AIHORDE_MAX_TOKENS') || 3000),
    },
    {
      // A second anonymous Horde model: when the first has no live worker, this one often does.
      id: 'aihorde',
      label: 'AI Horde (backup model)',
      kind: 'openai',
      baseUrl: env('AIHORDE_BASE_URL') || 'https://oai.aihorde.net/v1',
      apiKey: env('AIHORDE_KEY') || '0000000000',
      model: env('AIHORDE_MODEL_2') || 'Qwen/Qwen3.8-Flash-Next',
      maxTokens: Number(env('AIHORDE_MAX_TOKENS') || 3000),
    },
    ...(env('GEMINI_API_KEY')
      ? (env('GEMINI_MODELS') ||
          env('GEMINI_MODEL') ||
          'gemini-3.5-flash-lite,gemini-3.5-flash,gemini-3.6-flash,gemini-3.7-flash,gemini-3.8-flash')
          .split(',')
          .map((m) => m.trim())
          .filter(Boolean)
          .map((m): ProviderSpec => ({
            id: 'gemini',
            label: `Gemini (${m})`,
            kind: 'gemini',
            baseUrl: 'https://generativelanguage.googleapis.com',
            apiKey: env('GEMINI_API_KEY'),
            model: m,
            maxTokens: 4096,
          }))
      : []),
    ...(env('FREELLMAPI_BASE_URL') && env('FREELLMAPI_API_KEY')
      ? [
          {
            id: 'freellmapi',
            label: 'FreeLLMAPI router',
            kind: 'openai' as const,
            baseUrl: env('FREELLMAPI_BASE_URL'),
            apiKey: env('FREELLMAPI_API_KEY'),
            model: env('FREELLMAPI_MODEL') || 'auto',
            maxTokens: Number(env('FREELLMAPI_MAX_TOKENS') || 3000),
            timeoutMs: 35000,
          },
        ]
      : []),
  ].filter((p) => Boolean(p.apiKey) && Boolean(p.baseUrl));

  // The Horde is the slowest and the least private, so it only ever answers after everything else failed.
  const ordered = [...all.filter((p) => p.id !== 'aihorde'), ...all.filter((p) => p.id === 'aihorde')];
  const usable = imageOnly ? ordered.filter((p) => p.kind === 'gemini') : ordered;
  const preferred = usable.find((p) => p.id === preferredId);
  if (!preferred) return usable;
  const chosen: ProviderSpec = { ...preferred, model: preferredModel || preferred.model };
  // Keep the rest of the pool, including the other Gemini models: each model has its own daily quota.
  return [chosen, ...usable.filter((p) => p !== preferred)];
};


// ---- Live model status (admin panel) -------------------------------------------------
// A probe is one tiny request, never a solve: the point is "does this model answer at all
// right now", and it must not eat a student's allowance or a model's daily quota in bulk.
type ProbeRow = {
  provider: string;
  label: string;
  model: string;
  status: 'ok' | 'fail' | 'unconfigured';
  detail: string;
  latencyMs: number | null;
  checkedAt: string;
  cached: boolean;
};

// Gemini counts requests per day (20 per model), so a probe there is expensive: check hourly.
// OpenRouter free allows 50 a day; the rest are cheap.
const PROBE_TTL_MS: Record<string, number> = {
  gemini: 60 * 60 * 1000,
  openrouter: 15 * 60 * 1000,
  freellmapi: 10 * 60 * 1000,
  aihorde: 15 * 60 * 1000,
};

const probeOne = async (spec: ProviderSpec): Promise<{ ok: boolean; detail: string; latencyMs: number }> => {
  const started = Date.now();
  try {
    if (spec.kind === 'gemini') {
      const res = await fetchWithTimeout(
        `${spec.baseUrl}/v1beta/models/${spec.model}:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': spec.apiKey },
          body: JSON.stringify({
            contents: [{ parts: [{ text: 'Reply with the single word OK.' }] }],
            generationConfig: { maxOutputTokens: 1, temperature: 0 },
          }),
        },
        12000,
      );
      const data: any = await res.json().catch(() => null);
      if (!res.ok || data?.error) throw new Error(data?.error?.message || `Request failed (${res.status}).`);
      return { ok: true, detail: 'answered', latencyMs: Date.now() - started };
    }
    if (spec.kind === 'cohere') {
      const answer = await callCohere({
        // A reasoning model thinks before it answers: measured 14-24s on command-a-reasoning,
        // so a short probe timeout would report a healthy lane as broken.
        timeoutMs: 26000,
        baseUrl: spec.baseUrl,
        apiKey: spec.apiKey,
        model: spec.model,
        prompt: 'Reply with the single word OK.',
        // Reasoning models spend the first tokens thinking, so a small cap returns nothing usable.
        maxTokens: 400,
      });
      return { ok: Boolean(answer.trim()), detail: `answered via ${spec.model}`, latencyMs: Date.now() - started };
    }
    // The Horde rejects fewer than 16 tokens; everyone else gets the smallest possible answer.
    // Reasoning models spend tokens thinking before they answer, so a tiny cap comes back empty.
    const maxTokens = spec.id === 'aihorde' ? 16 : 200;
    const res = await fetchWithTimeout(
      `${spec.baseUrl.replace(/\/$/, '')}/chat/completions`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${spec.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: spec.model,
          messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
          max_tokens: maxTokens,
        }),
      },
      14000,
    );
    const data: any = await res.json().catch(() => null);
    if (!res.ok || data?.error) throw new Error(data?.error?.message || `Request failed (${res.status}).`);
    return { ok: true, detail: data?.model ? `answered via ${data.model}` : 'answered', latencyMs: Date.now() - started };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err), latencyMs: Date.now() - started };
  }
};

const modelStatus = async (force: boolean): Promise<ProbeRow[]> => {
  const specs = await buildProviderChain('', '', false);
  const lanes = await loadLanes();
  const now = new Date();

  // A parked model is real evidence of a failure, so it reads red without spending a probe.
  let cooldowns: { provider: string; model: string; reason: string; until: string }[] = [];
  try {
    const res = await fetchWithTimeout(
      SUPABASE_URL_ENV + '/rest/v1/provider_cooldowns?select=provider,model,reason,until&until=gt.' + now.toISOString(),
      { headers: serverHeaders() },
      5000,
    );
    if (res.ok) cooldowns = await res.json();
  } catch (_e) {
    // status still works without cooldown knowledge
  }

  let cache: { provider: string; model: string; ok: boolean; detail: string; latency_ms: number; checked_at: string }[] = [];
  try {
    const res = await fetchWithTimeout(
      SUPABASE_URL_ENV + '/rest/v1/model_probe_cache?select=provider,model,ok,detail,latency_ms,checked_at',
      { headers: serverHeaders() },
      5000,
    );
    if (res.ok) cache = await res.json();
  } catch (_e) {
    // an empty cache just means every row gets probed
  }

  const rows: ProbeRow[] = await Promise.all(specs.map(async (spec): Promise<ProbeRow> => {
    const cooling = cooldowns.find((c) => c.provider === spec.id && c.model === spec.model);
    if (cooling) {
      // A monthly lane parked for weeks reads as a spent monthly allowance with its reset date,
      // not as a mysterious failure.
      const untilMs = Date.parse(cooling.until);
      const parkedLong = Number.isFinite(untilMs) && untilMs - now.getTime() > 48 * 60 * 60 * 1000;
      const monthlyLane = lanes.some(
        (l) => l.provider === spec.id && l.model === spec.model && l.reset_period === 'month',
      );
      return {
        provider: spec.id,
        label: spec.label,
        model: spec.model,
        status: 'fail',
        detail:
          monthlyLane && parkedLong
            ? `monthly allowance used, back ${new Date(untilMs).toISOString().slice(0, 10)}`
            : `${cooling.reason} (until ${cooling.until})`,
        latencyMs: null,
        checkedAt: now.toISOString(),
        cached: false,
      };
    }
    const hit = cache.find((c) => c.provider === spec.id && c.model === spec.model);
    const ttl = PROBE_TTL_MS[spec.id] ?? 15 * 60 * 1000;
    const age = hit ? now.getTime() - new Date(hit.checked_at).getTime() : Number.POSITIVE_INFINITY;
    if (hit && !force && age < ttl) {
      return {
        provider: spec.id,
        label: spec.label,
        model: spec.model,
        status: hit.ok ? 'ok' : 'fail',
        detail: hit.detail,
        latencyMs: hit.latency_ms,
        checkedAt: hit.checked_at,
        cached: true,
      };
    }
    const probe = await probeOne(spec);
    // The probe is a real request against that model's daily quota, so it must show up in the count.
    await bumpProviderRequest(spec.id, spec.model);
    const checkedAt = new Date().toISOString();
    try {
      await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/model_probe_cache?on_conflict=provider,model', {
        method: 'POST',
        headers: { ...serverHeaders(), Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify({
          provider: spec.id,
          model: spec.model,
          ok: probe.ok,
          detail: probe.detail.slice(0, 400),
          latency_ms: probe.latencyMs,
          checked_at: checkedAt,
        }),
      }, 5000);
    } catch (_e) {
      // the panel still shows the fresh result even if the cache write fails
    }
    return {
      provider: spec.id,
      label: spec.label,
      model: spec.model,
      status: probe.ok ? 'ok' : 'fail',
      detail: probe.detail,
      latencyMs: probe.latencyMs,
      checkedAt,
      cached: false,
    };
  }));

  // Lanes that exist in the config but cannot be used: no key, or switched off on purpose.
  const unconfigured: ProbeRow[] = lanes
    .filter((l) => !specs.some((s) => s.label === l.label && s.model === l.model))
    .map((l) => ({
      provider: l.provider,
      label: l.label,
      model: l.model,
      status: 'unconfigured' as const,
      detail: l.enabled ? 'no API key set (' + l.api_key_env + ')' : 'lane switched off',
      latencyMs: null,
      checkedAt: now.toISOString(),
      cached: false,
    }));

  return [...rows, ...unconfigured];
};


// ---- Upstream quota status (admin, read only) -----------------------------------------
// What the free tiers have left today, so the reminder to start the router can be grounded in
// a real state instead of a guess. Counts are the requests this app itself made, which is the
// only traffic it can see.
const QUOTA = { geminiPerModel: 20, openrouterPerDay: 50 };

// Gemini's free quota resets at Pacific midnight; OpenRouter's at UTC midnight.
const quotaDay = (provider: string) =>
  provider === 'gemini'
    ? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date())
    : new Date().toISOString().slice(0, 10);

const bumpProviderRequest = async (provider: string, model: string) => {
  try {
    await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/rpc/bump_provider_request', {
      method: 'POST',
      headers: { ...serverHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_provider: provider, p_model: model }),
    }, 1500);
  } catch (_e) {
    // a missed count only makes the remaining figure slightly optimistic
  }
};

const upstreamStatus = async () => {
  const now = new Date();
  const pacific = quotaDay('gemini');
  const utc = quotaDay('openrouter');

  let counts: { provider: string; model: string; day: string; requests: number }[] = [];
  try {
    const res = await fetchWithTimeout(
      SUPABASE_URL_ENV + '/rest/v1/provider_requests?select=provider,model,day,requests&day=in.(' + pacific + ',' + utc + ')',
      { headers: serverHeaders() },
      5000,
    );
    if (res.ok) counts = await res.json();
  } catch (_e) {
    // an empty count reads as "nothing spent", which is the honest answer when we cannot tell
  }

  let cooldowns: { provider: string; model: string; reason: string; until: string }[] = [];
  try {
    const res = await fetchWithTimeout(
      SUPABASE_URL_ENV + '/rest/v1/provider_cooldowns?select=provider,model,reason,until&until=gt.' + now.toISOString(),
      { headers: serverHeaders() },
      5000,
    );
    if (res.ok) cooldowns = await res.json();
  } catch (_e) {
    // cooldowns are extra evidence, not required
  }

  // A failing probe is proof of the quota state even when the solver has not parked the model yet.
  let probes: { provider: string; model: string; ok: boolean; detail: string }[] = [];
  try {
    const res = await fetchWithTimeout(
      SUPABASE_URL_ENV + '/rest/v1/model_probe_cache?select=provider,model,ok,detail',
      { headers: serverHeaders() },
      5000,
    );
    if (res.ok) probes = await res.json();
  } catch (_e) {
    // the request counters alone still give a usable answer
  }
  const probeSaysOut = (provider: string, model: string) => {
    const hit = probes.find((p) => p.provider === provider && p.model === model);
    return Boolean(hit && !hit.ok && /quota|exceeded|rate limit|429/i.test(hit.detail));
  };

  const lanesForQuota = await loadLanes();
  const geminiModels = lanesForQuota.filter((l) => l.provider === 'gemini' && l.enabled).map((l) => l.model);

  // Capacity is measured lane by lane, not only for Google and OpenRouter. A lane with its own cap
  // can still answer when those two are spent, so a warning that ignores them is simply wrong.
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
  let monthRows: any[] = [];
  try {
    const res = await fetchWithTimeout(
      SUPABASE_URL_ENV + '/rest/v1/provider_requests?select=provider,model,requests&day=gte.' + monthStart,
      { headers: serverHeaders() },
      5000,
    );
    if (res.ok) {
      const rows: any = await res.json();
      monthRows = Array.isArray(rows) ? rows : [];
    }
  } catch (_e) {
    // without the month total, month-capped lanes are left out of the count rather than guessed
  }
  const usedTodayFor = (provider: string, model: string) => {
    const hit = counts.find((c) => c.provider === provider && c.model === model);
    return hit ? Number(hit.requests) || 0 : 0;
  };
  const usedMonthFor = (provider: string, model: string) =>
    monthRows
      .filter((r) => r.provider === provider && r.model === model)
      .reduce((n, r) => n + (Number(r.requests) || 0), 0);
  const capacityLanes = lanesForQuota
    .filter((l) => l.enabled && typeof l.daily_limit === 'number' && Number(l.daily_limit) > 0)
    .map((l) => {
      const used = l.reset_period === 'month' ? usedMonthFor(l.provider, l.model) : usedTodayFor(l.provider, l.model);
      return { label: String(l.label || l.id), remaining: Math.max(0, Number(l.daily_limit) - used) };
    });
  const capacityRemaining = capacityLanes.reduce((n, l) => n + l.remaining, 0);
  const servingLanes = capacityLanes
    .filter((l) => l.remaining > 0)
    .sort((a, b) => b.remaining - a.remaining)
    .slice(0, 4);
  if (!geminiModels.length) {
    geminiModels.push(
      ...(
        Deno.env.get('GEMINI_MODELS') ||
        Deno.env.get('GEMINI_MODEL') ||
        'gemini-3.5-flash-lite,gemini-3.5-flash,gemini-3.6-flash,gemini-3.7-flash,gemini-3.8-flash'
      )
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean),
    );
  }

  const gemini = geminiModels.map((m) => {
    const used = counts.find((c) => c.provider === 'gemini' && c.model === m && c.day === pacific)?.requests || 0;
    const cool = cooldowns.find((c) => c.provider === 'gemini' && c.model === m);
    const probeOut = probeSaysOut('gemini', m);
    const remaining = Math.max(0, QUOTA.geminiPerModel - used);
    const out = Boolean(cool) || probeOut || remaining === 0;
    return {
      model: m,
      used_today: used,
      remaining: out && !cool ? 0 : remaining,
      exhausted_until: cool
        ? cool.until
        : probeOut
          ? 'quota spent (probe answered 429, reset 08:00 UTC)'
          : remaining === 0
            ? 'quota spent (reset 08:00 UTC)'
            : null,
      out,
    };
  });

  const orUsed = counts
    .filter((c) => c.provider === 'openrouter' && c.day === utc)
    .reduce((n, c) => n + c.requests, 0);
  const orCool = cooldowns.find((c) => c.provider === 'openrouter');
  const orProbeOut = probes.some((p) => p.provider === 'openrouter' && !p.ok && /rate limit|quota|exceeded|429/i.test(p.detail));
  const orRemaining = Math.max(0, QUOTA.openrouterPerDay - orUsed);
  const orOut = Boolean(orCool) || orProbeOut || orRemaining === 0;
  const openrouter = {
    used_today: orUsed,
    remaining: orOut && !orCool ? 0 : orRemaining,
    exhausted_until: orCool
      ? orCool.until
      : orProbeOut
        ? 'free daily limit spent (probe was refused, reset 00:00 UTC)'
        : orRemaining === 0
          ? 'quota spent (reset 00:00 UTC)'
          : null,
    out: orOut,
  };

  // One plain read of /models separates the three ways the router can be unavailable.
  const base = Deno.env.get('FREELLMAPI_BASE_URL') || '';
  const key = Deno.env.get('FREELLMAPI_API_KEY') || '';
  let freellmapi: { reachable: boolean; reason: string | null; detail: string; latency_ms: number | null };
  if (!base || !key) {
    freellmapi = { reachable: false, reason: 'not_configured', detail: 'FREELLMAPI_BASE_URL or the key is not set', latency_ms: null };
  } else {
    const started = Date.now();
    try {
      const res = await fetchWithTimeout(base.replace(/\/$/, '') + '/models', { headers: { Authorization: 'Bearer ' + key } }, 8000);
      const latency = Date.now() - started;
      if (res.ok) {
        freellmapi = { reachable: true, reason: null, detail: 'router answered', latency_ms: latency };
      } else if (res.status === 401 || res.status === 403) {
        freellmapi = { reachable: false, reason: 'auth', detail: 'the router rejected the key (' + res.status + ')', latency_ms: latency };
      } else if (res.status === 530) {
        freellmapi = { reachable: false, reason: 'tunnel_down', detail: 'Cloudflare 530: the tunnel is not connected, the cloudflared window is closed', latency_ms: latency };
      } else if (res.status === 502 || res.status === 503 || res.status === 504) {
        freellmapi = { reachable: false, reason: 'app_down', detail: 'Cloudflare ' + res.status + ': the tunnel is up but nothing answers on localhost:31415, the router app is closed', latency_ms: latency };
      } else {
        freellmapi = { reachable: false, reason: 'error', detail: 'HTTP ' + res.status + ' from the router', latency_ms: latency };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const unreachable = /dns|resolve|not found|ENOTFOUND|failed to fetch|NetworkError|aborted|timed out/i.test(msg);
      freellmapi = { reachable: false, reason: unreachable ? 'tunnel_down' : 'error', detail: msg, latency_ms: Date.now() - started };
    }
  }

  const geminiAllOut = gemini.length > 0 && gemini.every((g) => g.out);

  // The router's own counter for the month, so "tokens left" is measured rather than assumed.
  // The 135M monthly figure is the owner's number; the router itself publishes no cap.
  let routerUsage: { tokens?: number; requests?: number; month?: string } | null = null;
  if (base && key) {
    try {
      const res = await fetchWithTimeout(base.replace(/\/$/, '') + '/usage', { headers: { Authorization: 'Bearer ' + key } }, 6000);
      if (res.ok) routerUsage = await res.json();
    } catch (_e) {
      // no counter available; the panel says so instead of inventing a number
    }
  }
  const ASSUMED_MONTHLY_TOKENS = 135000000;
  const usedTokens = typeof routerUsage?.tokens === 'number' ? routerUsage.tokens : null;
  const tokensLeft = usedTokens === null ? null : Math.max(0, ASSUMED_MONTHLY_TOKENS - usedTokens);

  // Measured, not estimated: one open-math solve is ~1,250 tokens, one course solve with the
  // professor sheets attached is ~3,370.
  const COST = { openMath: 1250, course: 3370 };
  const geminiRequestsLeft = gemini.reduce((n, g) => n + (g.out ? 0 : g.remaining), 0);
  const openRouterLeft = openrouter.out ? 0 : openrouter.remaining;
  const routerSolvesOpen = tokensLeft === null ? null : Math.floor(tokensLeft / COST.openMath);
  const routerSolvesCourse = tokensLeft === null ? null : Math.floor(tokensLeft / COST.course);

  return {
    checked_at: now.toISOString(),
    limits: { gemini_per_model_per_day: QUOTA.geminiPerModel, openrouter_per_day: QUOTA.openrouterPerDay },
    resets: {
      gemini: '10:00 EET (Pacific midnight)',
      openrouter: '02:01 EET (UTC midnight)',
    },
    costs: { open_math_tokens: COST.openMath, course_tokens: COST.course },
    gemini: { models: gemini, all_out: geminiAllOut, requests_left: geminiRequestsLeft },
    openrouter,
    freellmapi: {
      ...freellmapi,
      tokens_used_this_month: usedTokens,
      assumed_monthly_tokens: ASSUMED_MONTHLY_TOKENS,
      tokens_left: tokensLeft,
      solves_left_open_math: routerSolvesOpen,
      solves_left_course: routerSolvesCourse,
    },
    horde: { metered: false, note: 'unmetered, 9-16s when a worker exists' },
    remaining: {
      // Google and OpenRouter are the hard daily caps. Images can only come from Gemini, so the
      // image figure is the Gemini request pool itself, not an extra pool.
      today_text_solves: geminiRequestsLeft + openRouterLeft,
      today_image_solves: geminiRequestsLeft,
      today_course_solves: geminiRequestsLeft + openRouterLeft,
      router_open_math_solves: routerSolvesOpen,
      router_course_solves: routerSolvesCourse,
    },
    // Only true when nothing with a hard cap is left. A spent Google and OpenRouter pool is not the
    // same thing as no capacity: the other lanes still answer.
    upstream_exhausted: capacityRemaining === 0,
    capacity: { remaining_today: capacityRemaining, serving: servingLanes },
  };
};


// A new password for an admin reset. Supabase stores only a hash, so nothing can read an old one;
// this generates a fresh one and hands it back exactly once.
const newPassword = () => {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%*?';
  const all = letters + digits + symbols;
  const pick = (set: string) => {
    const b = new Uint8Array(1);
    crypto.getRandomValues(b);
    return set[b[0] % set.length];
  };
  const chars = [pick(letters), pick(digits), pick(symbols)];
  while (chars.length < 14) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const b = new Uint8Array(1);
    crypto.getRandomValues(b);
    const j = b[0] % (i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
};

// ==== answer verifier ====
// An independent check of the option the writer marked correct, ported from the offline checks that
// were run against the stored sheets. It reads the question, not the stored answer, so a card can be
// judged even when the sheet's answer is wrong. Anything it cannot judge is left alone.
const MM_VERIFIER = (() => {
const EXPR = (() => {
// A real tokenizer and recursive-descent parser for the maths the sheets carry, so a candidate
// answer can be checked numerically against the question instead of trusted.

const FUNCS = {
  sin: Math.sin, cos: Math.cos, tan: Math.tan, sec: (x) => 1 / Math.cos(x), csc: (x) => 1 / Math.sin(x),
  cot: (x) => 1 / Math.tan(x), sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh,
  asin: Math.asin, acos: Math.acos, atan: Math.atan, ln: Math.log, log: Math.log, exp: Math.exp,
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs,
};
const NAMES = Object.keys(FUNCS).sort((a, b) => b.length - a.length);
const VARS = ['theta', 'x', 'y', 'z', 't', 'u', 'v', 's', 'r', 'n', 'k', 'a', 'b', 'm', 'w', 'h', 'C', 'c', 'A', 'B', 'K', 'ca', 'cb', 'cc', 'cd', 'ya', 'yb', 'yc'];

function latexToText(src) {
  let s = String(src || '');
  s = s.replace(/\$/g, '');
  s = s.replace(/\\text\{[^{}]*\}/g, ' ');
  s = s.replace(/\\left|\\right|\\displaystyle|\\limits|\\bigl|\\bigr|\\Big|\\big/g, ' ');
  s = s.replace(/\\dfrac|\\tfrac/g, '\\frac');
  s = s.replace(/\\partial/g, 'd');
  s = s.replace(/\\operatorname\{([a-zA-Z]+)\}/g, '$1');
  s = s.replace(/\\pi\b/g, 'pi');
  s = s.replace(/\\theta\b/g, 'theta');
  // Inverse-function notation: \sin^{-1} means asin, not 1/sin.
  s = s.replace(/\\(sin|cos|tan|sec|csc|cot)\^\{-?1\}/g, (m, f) => 'a' + f);
  s = s.replace(/\\(sin|cos|tan|sec|csc|cot|sinh|cosh|tanh|asin|acos|atan|ln|log|exp)\b/g, '$1');
  s = s.replace(/\\arcsin/g, 'asin').replace(/\\arccos/g, 'acos').replace(/\\arctan/g, 'atan');
  s = s.replace(/\\cdot|\\times/g, '*');
  s = s.replace(/\\,|\\;|\\!|\\quad|\\qquad|\\ /g, ' ');
  s = s.replace(/−/g, '-').replace(/×/g, '*').replace(/÷/g, '/').replace(/≤/g, '<=').replace(/≥/g, '>=');
  // Flatten nested superscript/subscript groups so the sqrt/frac pass can see them.
  for (let i = 0; i < 12; i += 1) {
    const before = s;
    s = s.replace(/\^\{([^{}]*)\}/g, '^($1)');
    s = s.replace(/_\{([^{}]*)\}/g, '_($1)');
    if (s === before) break;
  }
  for (let i = 0; i < 24; i += 1) {
    const before = s;
    s = s.replace(/\\sqrt\[3\]\{([^{}]*)\}/g, 'cbrt($1)');
    s = s.replace(/\\sqrt\{([^{}]*)\}/g, 'sqrt($1)');
    s = s.replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, '(($1)/($2))');
    if (s === before) break;
  }
  s = s.replace(/\[|\]/g, (m) => (m === '[' ? '(' : ')'));
  s = s.replace(/[{}]/g, '');
  // |expression| is an absolute value on these sheets.
  for (let i = 0; i < 4; i += 1) {
    const before = s;
    s = s.replace(/\|([^|]+)\|/g, 'abs($1)');
    if (s === before) break;
  }
  s = s.replace(/\^/g, '^');
  s = s.replace(/\\/g, ' ');
  return s.trim();
}

function tokenize(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] || ''))) {
      let j = i;
      while (j < text.length && /[0-9.]/.test(text[j])) j += 1;
      out.push({ t: 'num', v: Number(text.slice(i, j)) });
      i = j;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      const rest = text.slice(i).toLowerCase();
      const fn = NAMES.find((n) => rest.startsWith(n));
      if (fn) { out.push({ t: 'fn', v: fn }); i += fn.length; continue; }
      const vr = VARS.find((v) => rest.startsWith(v));
      if (vr) { out.push({ t: 'var', v: vr }); i += vr.length; continue; }
      if (rest.startsWith('pi')) { out.push({ t: 'num', v: Math.PI }); i += 2; continue; }
      if (rest.startsWith('e') && !/[a-zA-Z]/.test(rest[1] || '')) { out.push({ t: 'num', v: Math.E }); i += 1; continue; }
      out.push({ t: 'var', v: ch.toLowerCase() });
      i += 1;
      continue;
    }
    if ('+-*/^()'.includes(ch)) { out.push({ t: ch }); i += 1; continue; }
    if (ch === ',') { out.push({ t: ',' }); i += 1; continue; }
    return null; // a character we do not understand: the answer is not an expression
  }
  return out;
}

// expr := term (('+'|'-') term)* ; term := unary (('*'|'/') unary)* ; unary := ('-')? power ;
// power := atom ('^' unary)? ; atom := num | var | fn '(' expr ')' | '(' expr ')' | fn atom
function parse(tokens) {
  let p = 0;
  const peek = () => tokens[p];
  const eat = (t) => { if (tokens[p] && tokens[p].t === t) { p += 1; return true; } return false; };

  function expr() {
    let node = term();
    for (;;) {
      if (eat('+')) node = { k: '+', a: node, b: term() };
      else if (eat('-')) node = { k: '-', a: node, b: term() };
      else return node;
    }
  }
  function term() {
    let node = unary();
    for (;;) {
      if (eat('*')) node = { k: '*', a: node, b: unary() };
      else if (eat('/')) node = { k: '/', a: node, b: unary() };
      else if (peek() && (peek().t === 'num' || peek().t === 'var' || peek().t === 'fn' || peek().t === '(')) {
        node = { k: '*', a: node, b: unary() }; // implicit multiplication
      } else return node;
    }
  }
  function unary() {
    if (eat('-')) return { k: 'neg', a: unary() };
    if (eat('+')) return unary();
    return power();
  }
  function power() {
    const base = atom();
    if (eat('^')) return { k: '^', a: base, b: unary() };
    return base;
  }
  function atom() {
    const tok = peek();
    if (!tok) throw new Error('unexpected end');
    if (tok.t === 'num') { p += 1; return { k: 'num', v: tok.v }; }
    if (tok.t === 'var') { p += 1; return { k: 'var', v: tok.v }; }
    if (tok.t === 'fn') {
      p += 1;
      // sin^2 x means (sin x)^2, so the exponent is read first and the argument after it.
      if (peek() && peek().t === '^') {
        p += 1;
        const exp = unary();
        let arg;
        if (eat('(')) { arg = expr(); if (!eat(')')) throw new Error('missing )'); }
        else arg = power();
        return { k: '^', a: { k: 'fn', v: tok.v, a: arg }, b: exp };
      }
      if (eat('(')) { const inner = expr(); if (!eat(')')) throw new Error('missing )'); return { k: 'fn', v: tok.v, a: inner }; }
      const inner = power(); // sin x^2 -> sin(x^2)
      return { k: 'fn', v: tok.v, a: inner };
    }
    if (eat('(')) { const inner = expr(); if (!eat(')')) throw new Error('missing )'); return inner; }
    throw new Error(`unexpected ${tok.t}`);
  }
  const node = expr();
  if (p !== tokens.length) throw new Error('trailing input');
  return node;
}

function evaluate(node, scope) {
  switch (node.k) {
    case 'num': return node.v;
    case 'var': {
      const v = scope[node.v];
      return typeof v === 'number' ? v : NaN;
    }
    case 'neg': return -evaluate(node.a, scope);
    case '+': return evaluate(node.a, scope) + evaluate(node.b, scope);
    case '-': return evaluate(node.a, scope) - evaluate(node.b, scope);
    case '*': return evaluate(node.a, scope) * evaluate(node.b, scope);
    case '/': return evaluate(node.a, scope) / evaluate(node.b, scope);
    case '^': return Math.pow(evaluate(node.a, scope), evaluate(node.b, scope));
    case 'fn': {
      const f = FUNCS[node.v];
      return f(evaluate(node.a, scope));
    }
    default: return NaN;
  }
}

// Compile an answer into f(scope) -> number, or null when it is not an expression we can evaluate.
function compileExpression(raw) {
  const text = latexToText(raw);
  if (!text) return null;
  if (/[=<>]/.test(text)) return null;
  if (/[ijk]\b/.test(text) && /[ijk]\s*$/.test(text.trim())) return null;
  const tokens = tokenize(text);
  if (!tokens || !tokens.length) return null;
  let ast;
  try { ast = parse(tokens); } catch (_e) { return null; }
  const f = (scope) => evaluate(ast, scope);
  // Reject an expression that cannot be evaluated at a generic point: it is not a real function.
  const probes = [
    { x: 1.1, y: 1.3, z: 0.7, t: 1.7, u: 0.9, v: 1.2, s: 1.4, r: 1.6, n: 2, k: 3, a: 1, b: 2, m: 3, w: 1, h: 2, C: 1.7, c: 1.7, A: 2.3, B: 0.9, K: 1.3, ca: 1.7, cb: 2.3, cc: -0.9, cd: 0.4, ya: 1.2, yb: -0.7, yc: 0.5 },
    { x: -0.4, y: 0.6, z: 1.2, t: -0.6, u: 0.4, v: 0.9, s: 0.5, r: 0.8, n: 2, k: 3, a: 1, b: 2, m: 3, w: 1, h: 2, C: -1.1, c: -1.1, A: 0.7, B: 1.9, K: -0.6, ca: 2.1, cb: -1.4, cc: 0.8, cd: 1.2, ya: -0.4, yb: 0.9, yc: -1.1 },
    { x: 0.25, y: 0.45, z: 0.35, t: 0.2, u: 0.3, v: 0.4, s: 0.35, r: 0.5, n: 2, k: 3, a: 1, b: 2, m: 3, w: 1, h: 2, C: 0.8, c: 0.8, A: 1.4, B: -0.3, K: 2.1, ca: 0.6, cb: 1.9, cc: 2.4, cd: -0.7, ya: 0.3, yb: 1.4, yc: 0.2 },
  ];
  let live = false;
  for (const pr of probes) { if (Number.isFinite(f(pr))) { live = true; break; } }
  if (!live) return null;
  return f;
}
return { latexToText, compileExpression, FUNCS, evaluate, parse, tokenize };
})();
const { compileExpression, latexToText } = EXPR;
const SHAPES = (() => {
// Answer-shape checks: vectors, partial derivatives, critical points, double integrals, chain rule.
// Each returns {ok, why} or null when the shape does not apply.


const S = (v) => String(v == null ? '' : v);
const strip$ = (s) => S(s).replace(/\$/g, '');

function scopeOf(pt, extra) {
  return { x: pt.x, y: pt.y, z: pt.z, t: pt.t || 1.3, u: 0.7, v: 0.4, s: 0.9, r: 1.1, C: 1.7, c: 1.7, ca: 1.7, cb: 2.3, cc: -0.9, cd: 0.4, ...(extra || {}) };
}

function fOfQuestion(q) {
  const t = strip$.replace ? strip$(q) : S(q);
  const m = t.match(/f\s*\(\s*x\s*(?:,\s*y\s*(?:,\s*z\s*)?)?\s*\)\s*=\s*([^;.]+)/);
  if (!m) return null;
  let body = m[1].replace(/\\,|\\quad|\\;/g, ' ').trim();
  // stop at a comma that is not part of a function call
  const cut = body.indexOf(',');
  if (cut > 0) body = body.slice(0, cut);
  return compileExpression(body);
}

function vecFieldOfQuestion(q) {
  const t = strip$(q).replace(/\\mathbf\{([a-zA-Z])\}/g, '$1');
  const m = t.match(/\b([A-Z])\s*=\s*([^.;]+)/);
  if (!m) return null;
  const body = m[2].replace(/\\,|\\quad/g, ' ').trim();
  const parts = splitVector(body);
  if (!parts) return null;
  const comps = parts.map((p) => compileExpression(p));
  if (comps.some((c) => !c)) return null;
  return comps;
}

// "2xyi + x^2j + 3z^2k" -> ["2xy", "x^2", "3z^2"]; also handles \mathbf{i} and hats.
function splitVector(s) {
  let t = S(s).replace(/\\mathbf\{([a-z])\}/g, '$1').replace(/\\hat\{([a-z])\}/g, '$1').replace(/\\,|\\quad/g, ' ');
  t = t.replace(/\$/g, '').trim();
  if (!/[ijk]/.test(t)) return null;
  const out = [];
  let cur = '';
  for (const ch of t) {
    if (ch === 'i' || ch === 'j' || ch === 'k') {
      // a component letter only when it stands alone (not inside sin/pi/etc.)
      const prev = cur.slice(-1);
      if (/[a-z]/.test(prev) && !/[0-9)\]]/.test(prev)) { cur += ch; continue; }
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) return null; // trailing junk means this is not a clean vector
  const comps = out.map((c) => c.trim()).filter((c) => c.length);
  return comps.length >= 2 && comps.length <= 3 ? comps : null;
}

function numPartial(f, varName, pt, h) {
  const a = { ...scopeOf(pt), [varName]: scopeOf(pt)[varName] + h };
  const b = { ...scopeOf(pt), [varName]: scopeOf(pt)[varName] - h };
  return (f(a) - f(b)) / (2 * h);
}

function near(a, b, tol) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= (tol || 2e-3) * Math.max(1, Math.abs(a), Math.abs(b));
}

function pointOf(s) {
  const m = S(s).match(/\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*(?:,\s*(-?\d+(?:\.\d+)?)\s*)?\)/);
  if (!m) return null;
  return { x: +m[1], y: +m[2], z: m[3] !== undefined ? +m[3] : 0, dim: m[3] !== undefined ? 3 : 2 };
}

const PTS = [
  { x: 1.3, y: -0.7, z: 0.9, t: 1.1 },
  { x: -0.6, y: 1.4, z: -1.2, t: 0.7 },
  { x: 0.9, y: 0.5, z: 1.6, t: 1.9 },
];

// f_x = 6xy+2, f_y = 3x^2-15y^2
function checkPartials(question, answer) {
  const pairs = [...S(answer).matchAll(/f_\{?([xyz])\}?\s*(?:\([^)]*\))?\s*=\s*([^,;]+)/g)];
  if (!pairs.length) return null;
  const f = fOfQuestion(question);
  if (!f) return { ok: false, why: 'partials: no f in question' };
  for (const [, v, body] of pairs) {
    const g = compileExpression(body.replace(/\\,|\\;/g, ' '));
    if (!g) return { ok: false, why: `partials: f_${v} not an expression` };
    for (const pt of PTS) {
      const want = numPartial(f, v, pt, 1e-6);
      const got = g(scopeOf(pt));
      if (!Number.isFinite(want) || !Number.isFinite(got)) continue;
      if (!near(want, got, 5e-3)) return { ok: false, why: `partials: f_${v} ${got} vs ${want}` };
    }
  }
  return { ok: true, why: 'partials match' };
}

// gradient / curl / divergence of a vector field, answer written as Pi + Qj + Rk
function checkVectorOp(question, answer) {
  const q = strip$(question);
  const comps = splitVector(answer);
  if (!comps) return null;
  const isGrad = /gradient/i.test(q);
  const isCurl = /curl/i.test(q);
  const isDiv = /divergence/i.test(q);
  if (!isGrad && !isCurl && !isDiv) return null;
  const f = isGrad ? fOfQuestion(question) : null;
  const V = isGrad ? null : vecFieldOfQuestion(question);
  const g = comps.map((c) => compileExpression(c));
  if (g.some((x) => !x)) return { ok: false, why: 'vector: component not an expression' };
  if (isDiv) {
    if (!V) return { ok: false, why: 'vector: no field in question' };
    for (const pt of PTS) {
      const sc = scopeOf(pt);
      const h = 1e-6;
      let want = 0;
      for (let i = 0; i < V.length; i += 1) {
        const v = ['x', 'y', 'z'][i];
        want += (V[i]({ ...sc, [v]: sc[v] + h }) - V[i]({ ...sc, [v]: sc[v] - h })) / (2 * h);
      }
      const got = g[0](sc);
      if (Number.isFinite(want) && Number.isFinite(got) && !near(want, got, 5e-3)) {
        return { ok: false, why: `divergence ${got} vs ${want}` };
      }
    }
    return { ok: true, why: 'divergence matches' };
  }
  if (isCurl) {
    if (!V) return { ok: false, why: 'vector: no field in question' };
    for (const pt of PTS) {
      const sc = scopeOf(pt);
      const h = 1e-6;
      const d = (i, v) => (V[i]({ ...sc, [v]: sc[v] + h }) - V[i]({ ...sc, [v]: sc[v] - h })) / (2 * h);
      const want = [d(2, 'y') - d(1, 'z'), d(0, 'z') - d(2, 'x'), d(1, 'x') - d(0, 'y')];
      for (let i = 0; i < 3; i += 1) {
        const got = g[i] ? g[i](sc) : 0;
        if (Number.isFinite(want[i]) && Number.isFinite(got) && !near(want[i], got, 5e-3)) {
          return { ok: false, why: `curl component ${i + 1}: ${got} vs ${want[i]}` };
        }
      }
    }
    return { ok: true, why: 'curl matches' };
  }
  if (!f) return { ok: false, why: 'gradient: no f in question' };
  for (const pt of PTS) {
    const sc = scopeOf(pt);
    for (let i = 0; i < Math.min(3, g.length); i += 1) {
      const v = ['x', 'y', 'z'][i];
      const want = numPartial(f, v, pt, 1e-6);
      const got = g[i](sc);
      if (Number.isFinite(want) && Number.isFinite(got) && !near(want, got, 5e-3)) {
        return { ok: false, why: `gradient ${v}: ${got} vs ${want}` };
      }
    }
  }
  return { ok: true, why: 'gradient matches' };
}

// "(2,-1) is a local minimum" against f(x,y)
function checkCritical(question, answer) {
  const q = strip$(question);
  const a = S(answer);
  const kind = /saddle/i.test(a) ? 'saddle' : /local\s+minimum|minimum/i.test(a) ? 'min' : /local\s+maximum|maximum/i.test(a) ? 'max' : null;
  const pt = pointOf(a) || pointOf(q);
  if (!kind || !pt) return null;
  if (!/critical|extreme|nature|classify|stationary|maximum|minimum/i.test(q)) return null;
  const f = fOfQuestion(q);
  if (!f) return { ok: false, why: 'critical: no f in question' };
  const h = 1e-5;
  const sc = scopeOf(pt);
  const fx = (f({ ...sc, x: sc.x + h }) - f({ ...sc, x: sc.x - h })) / (2 * h);
  const fy = (f({ ...sc, y: sc.y + h }) - f({ ...sc, y: sc.y - h })) / (2 * h);
  const scale = Math.max(1, Math.abs(f(sc)));
  if (Math.abs(fx) > 1e-2 * scale || Math.abs(fy) > 1e-2 * scale) {
    return { ok: false, why: `critical: not stationary (${fx.toFixed(3)}, ${fy.toFixed(3)})` };
  }
  const hh = 1e-4;
  const fxx = (f({ ...sc, x: sc.x + hh }) - 2 * f(sc) + f({ ...sc, x: sc.x - hh })) / (hh * hh);
  const fyy = (f({ ...sc, y: sc.y + hh }) - 2 * f(sc) + f({ ...sc, y: sc.y - hh })) / (hh * hh);
  const fxy = (f({ ...sc, x: sc.x + hh, y: sc.y + hh }) - f({ ...sc, x: sc.x + hh, y: sc.y - hh })
    - f({ ...sc, x: sc.x - hh, y: sc.y + hh }) + f({ ...sc, x: sc.x - hh, y: sc.y - hh })) / (4 * hh * hh);
  const D = fxx * fyy - fxy * fxy;
  const tol = 1e-2 * Math.max(1, Math.abs(fxx), Math.abs(fyy));
  let actual;
  if (D < -tol) actual = 'saddle';
  else if (fxx > tol) actual = 'min';
  else if (fxx < -tol) actual = 'max';
  else actual = 'degenerate';
  return { ok: actual === kind, why: `critical: said ${kind}, Hessian says ${actual} (D=${D.toFixed(2)})` };
}

// nested definite integrals: \int_a^b \int_c^d f dy dx
function checkDoubleIntegral(question, answer) {
  const q = strip$(question);
  if ((q.match(/\\int/g) || []).length < 2) return null;
  const cand = compileExpression(answer);
  if (!cand) return { ok: false, why: 'double: answer not an expression' };
  const got = cand(scopeOf(PTS[0]));
  if (!Number.isFinite(got)) return { ok: false, why: 'double: answer not a number' };
  // \int_{a}^{b} \int_{c}^{d} body dy dx
  const m = q.match(/\\int_\{?([^{}\s]+)\}?\^\{?([^{}\s]+)\}?\s*\\int_\{?([^{}\s]+)\}?\^\{?([^{}\s]+)\}?\s*([\s\S]*?)\s*d\s*([a-z])\s*d\s*([a-z])/);
  if (!m) return { ok: false, why: 'double: bounds not readable' };
  const [, a1, b1, a2, b2, body, inner, outer] = m;
  const A = compileExpression(a1), B = compileExpression(b1), C = compileExpression(a2), D = compileExpression(b2);
  const g = compileExpression(body.replace(/\\,|\\;/g, ' '));
  if (!A || !B || !C || !D || !g) return { ok: false, why: 'double: not parsable' };
  const sc0 = scopeOf(PTS[0]);
  const lo1 = A(sc0), hi1 = B(sc0);
  if (!Number.isFinite(lo1) || !Number.isFinite(hi1)) return { ok: false, why: 'double: outer bounds not numbers' };
  const N = 240;
  let total = 0;
  for (let i = 0; i < N; i += 1) {
    const o1 = lo1 + ((hi1 - lo1) * i) / N;
    const o2 = lo1 + ((hi1 - lo1) * (i + 1)) / N;
    const innerInt = (o) => {
      const sc = { ...sc0, [outer]: o };
      const lo = C(sc), hi = D(sc);
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) return NaN;
      let s = 0;
      for (let j = 0; j < N; j += 1) {
        const p1 = lo + ((hi - lo) * j) / N;
        const p2 = lo + ((hi - lo) * (j + 1)) / N;
        const f1 = g({ ...sc, [inner]: p1 });
        const f2 = g({ ...sc, [inner]: p2 });
        s += ((f1 + f2) / 2) * (p2 - p1);
      }
      return s;
    };
    const v1 = innerInt(o1), v2 = innerInt(o2);
    total += ((v1 + v2) / 2) * (o2 - o1);
  }
  if (!Number.isFinite(total)) return { ok: false, why: 'double: integration failed' };
  return { ok: near(got, total, 5e-3), why: `double: ${got} vs ${total}` };
}

function verifyShape(question, answer) {
  const tries = [checkPartials, checkVectorOp, checkCritical, checkDoubleIntegral];
  for (const fn of tries) {
    let r = null;
    try { r = fn(question, answer); } catch (_e) { r = null; }
    if (r) return r;
  }
  return null;
}
return { verifyShape, splitVector };
})();
const { verifyShape } = SHAPES;
// Candidate verification: is this answer right for this question? Numeric, question-driven, no
// stored answer needed.



const SAMPLES = [-0.75, -0.45, -0.2, 0.15, 0.35, 0.62, 0.9, 1.35, 1.9, 2.6];

const SUB = { 1: 'ca', 2: 'cb', 3: 'cc', 4: 'cd' };
const clean = (s) => String(s || '')
  .replace(/[cC]_\{?(\d)\}?/g, (m, d) => SUB[d] || 'ca')
  .replace(/\s*\+\s*[cC]\s*$/, '')
  .trim();

function asFunction(answer) {
  let raw = latexToText(clean(answer));
  const parts = raw.split('=');
  if (parts.length === 2) raw = parts[1];
  else if (parts.length > 2) return null;
  return compileExpression(raw);
}

function classify(question) {
  const q = String(question || '').replace(/\left|\right/g, ' ');
  if (/\\int|∫|antiderivative|integrate/i.test(q)) return 'integral';
  if (/differentiate|derivative|find\s+y'|find\s+f'|d\s*\/\s*dx/i.test(q)) return 'derivative';
  if (/y''|y'|\bdy\b|\bdx\b/.test(q) && /=/.test(q) && /solve|find|general solution|particular/i.test(q)) return 'ode';
  if (/limit|lim\b/i.test(q)) return 'limit';
  return 'value';
}

function integrandOf(question) {
  const q = String(question || '').replace(/\$/g, '');
  // \int ... dx  (bounds optional)
  const m = q.match(/\\int\s*(?:_\{?([^{}]*)\}?\s*\^\{?([^{}]*)\}?)?\s*([\s\S]*?)\s*d\s*x/);
  if (!m) return null;
  return { lower: m[1] || null, upper: m[2] || null, body: m[3] || '' };
}

const near = (a, b, tol = 1e-3) => {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
};

function verifyCandidate(question, candidate) {
  const shaped = verifyShape(question, candidate);
  if (shaped) return shaped;
  const kind = classify(question);
  const f = asFunction(candidate);
  if (!f) return { ok: false, why: 'not an expression' };
  const scopeAt = (x) => ({ x, y: x + 0.31, z: x - 0.17, t: x, u: x, v: x, s: x, r: x, C: 1.7, c: 1.7, A: 2.3, B: 0.9, K: 1.3, ca: 1.7, cb: 2.3, cc: -0.9, cd: 0.4 });

  if (kind === 'integral') {
    const ig = integrandOf(question);
    if (!ig) return { ok: false, why: 'no integrand' };
    const g = asFunction(ig.body);
    if (!g) return { ok: false, why: 'integrand not an expression' };
    if (ig.lower && ig.upper) {
      const lo = compileExpression(ig.lower), hi = compileExpression(ig.upper);
      if (!lo || !hi) return { ok: false, why: 'bounds not numbers' };
      const a = lo(scopeAt(0)), b = hi(scopeAt(0));
      if (!Number.isFinite(a) || !Number.isFinite(b)) return { ok: false, why: 'bounds not numbers' };
      const n = 4000;
      let sum = 0;
      for (let i = 0; i < n; i += 1) {
        const p = a + ((b - a) * i) / n;
        const q2 = a + ((b - a) * (i + 1)) / n;
        sum += ((g(scopeAt(p)) + g(scopeAt(q2))) / 2) * (q2 - p);
      }
      const cand = f(scopeAt(0));
      return { ok: near(cand, sum), why: `definite: ${cand} vs ${sum}` };
    }
    let worst = 0;
    let used = 0;
    for (const x of SAMPLES) {
      const want = g(scopeAt(x));
      const h = 1e-6;
      const got = (f(scopeAt(x + h)) - f(scopeAt(x - h))) / (2 * h);
      if (!Number.isFinite(want) || !Number.isFinite(got)) continue;
      used += 1;
      worst = Math.max(worst, Math.abs(want - got) / Math.max(1, Math.abs(want)));
    }
    if (used < 3) return { ok: false, why: 'evaluation failed' };
    return { ok: worst < 5e-3, why: `residual ${worst.toExponential(2)}` };
  }

  if (kind === 'derivative') {
    const q = latexToText(question);
    const m = q.match(/f\s*\(\s*x\s*\)\s*=\s*([^,;]+?)(?:,|;|$|\sat\s)/);
    if (!m) return { ok: false, why: 'no f(x)' };
    const g = compileExpression(m[1]);
    if (!g) return { ok: false, why: 'f(x) not an expression' };
    let worst = 0;
    let used = 0;
    for (const x of SAMPLES) {
      const h = 1e-6;
      const want = (g(scopeAt(x + h)) - g(scopeAt(x - h))) / (2 * h);
      const got = f(scopeAt(x));
      if (!Number.isFinite(want) || !Number.isFinite(got)) continue;
      used += 1;
      worst = Math.max(worst, Math.abs(want - got) / Math.max(1, Math.abs(want)));
    }
    if (used < 3) return { ok: false, why: 'evaluation failed' };
    return { ok: worst < 5e-3, why: `residual ${worst.toExponential(2)}` };
  }


  if (kind === 'ode') {
    // Substitute the candidate into the ODE and check the residual is ~0 for several t.
    const q = String(question || '').replace(/\left|\right/g, ' ');
    const segs = q.match(/\$[^$]+\$/g) || [];
    let eq = null;
    for (const sg of segs) if (/y''|y'|dy\s*\/\s*dx/.test(sg)) eq = sg.replace(/\$/g, '');
    if (!eq) return { ok: false, why: 'no ode found' };
    const parts = eq.split('=');
    if (parts.length !== 2) return { ok: false, why: 'ode not an equation' };
    const plug = (str, y0, y1, y2) => latexToText(str)
      .replace(/y''/g, '(' + y2 + ')')
      .replace(/y'/g, '(' + y1 + ')')
      .replace(/dy\s*\/\s*dx/g, '(' + y1 + ')')
      .replace(/(?<![A-Za-z_])y(?![A-Za-z0-9_])/g, '(' + y0 + ')');
    const y = f;
    let worst = 0;
    let used = 0;
    for (const t of SAMPLES) {
      const h = 1e-5;
      const y0 = y(scopeAt(t));
      const y1 = (y(scopeAt(t + h)) - y(scopeAt(t - h))) / (2 * h);
      const y2 = (y(scopeAt(t + h)) - 2 * y0 + y(scopeAt(t - h))) / (h * h);
      if (![y0, y1, y2].every(Number.isFinite)) continue;
      const L = compileExpression(plug(parts[0], y0, y1, y2));
      const R = compileExpression(plug(parts[1], y0, y1, y2));
      if (!L || !R) return { ok: false, why: 'ode not an expression' };
      const sc = scopeAt(t);
      const lv = L(sc), rv = R(sc);
      if (!Number.isFinite(lv) || !Number.isFinite(rv)) continue;
      used += 1;
      worst = Math.max(worst, Math.abs(lv - rv) / Math.max(1, Math.abs(lv), Math.abs(rv)));
    }
    if (!used) return { ok: false, why: 'ode evaluation failed' };
    if (worst >= 5e-3) return { ok: false, why: `ode residual ${worst.toExponential(2)}` };
    // A residual of zero is not enough: an initial or boundary condition in the question has to hold
    // too, or a solution of the equation that misses the point passes as correct.
    const conds = [...String(question || '').matchAll(/y\s*(?:''|')?\s*\(\s*(-?[\d.]+)\s*\)\s*=\s*(-?[\d.]+)/g)];
    for (const [, at, val] of conds) {
      const got = y(scopeAt(Number(at)));
      if (!Number.isFinite(got)) return { ok: false, why: 'condition evaluation failed' };
      if (Math.abs(got - Number(val)) > 1e-2 * Math.max(1, Math.abs(Number(val)))) {
        return { ok: false, why: `condition y(${at})=${val} fails: ${got.toFixed(4)}` };
      }
    }
    return { ok: true, why: `ode ok${conds.length ? ` with ${conds.length} condition(s)` : ''}` };
  }

  if (kind === 'value') {
    const q = latexToText(question);
    const m = q.match(/=\s*([^,;=]+)$/);
    if (!m) return { ok: false, why: 'no expression to evaluate' };
    const g = compileExpression(m[1]);
    if (!g) return { ok: false, why: 'expression not evaluable' };
    // Both sides have to be numbers before a comparison means anything. A question whose tail after
    // the equals sign still carries an x, or an answer that is a function rather than a value, is not
    // this shape: say so and leave the card alone rather than calling it wrong.
    const want = g(scopeAt(1.4));
    const want2 = g(scopeAt(2.3));
    const got = f(scopeAt(1.4));
    const got2 = f(scopeAt(2.3));
    if (![want, want2, got, got2].every(Number.isFinite)) return { ok: false, why: 'value: not a number' };
    if (Math.abs(want - want2) > 1e-9 * Math.max(1, Math.abs(want))) return { ok: false, why: 'value: question side is not a number' };
    if (Math.abs(got - got2) > 1e-9 * Math.max(1, Math.abs(got))) return { ok: false, why: 'value: answer is not a constant' };
    return { ok: near(want, got), why: `${got} vs ${want}` };
  }

  return { ok: false, why: `not checkable (${kind})` };
}
return { verifyCandidate, classify };
})();

// A decisive verdict is one where the check actually evaluated the answer and it did not match. A
// check that could not run says nothing about the card and must never drop one.
const VERIFY_DECISIVE = /( vs |residual|condition y\(|not stationary|said )/;
const verifyCardAnswer = (question, candidate) => {
  try {
    const r = MM_VERIFIER.verifyCandidate(String(question || ''), String(candidate || ''));
    if (!r) return { verdict: 'unchecked', why: 'no result' };
    if (r.ok) return { verdict: 'pass', why: String(r.why || '') };
    const why = String(r.why || '');
    return { verdict: VERIFY_DECISIVE.test(why) ? 'fail' : 'unchecked', why };
  } catch (e) {
    return { verdict: 'unchecked', why: String((e && e.message) || e) };
  }
};
// ==== end answer verifier ====

// The row a card is filed under. Shared by the paper path and the warming job so both compute the
// same key from the same text.
const cardCacheRow = (courseId: string, row: any, card: any, verdict: string) => JSON.stringify([{
  question_hash: cardHash(String(row?.question || '')),
  course_id: courseId,
  q_no: row?.q_no ? String(row.q_no) : null,
  card: {
    question: String(card?.question || ''),
    options: Array.isArray(card?.options) ? card.options.map((o: any) => String(o)) : [],
    correct: Number(card?.correct),
    topic: card?.topic ?? null,
    topic_ar: card?.topic_ar ?? null,
    why: card?.why ?? null,
  },
  verdict,
}]);

// A stored question's options are written once and then kept: a later paper reuses the same four
// options and the same marked answer instead of paying for the writer again, and every student sees
// the same card. The key is a hash of the question text, so a re-ingested row cannot serve a stale
// card. Nothing here can break a paper: every use is wrapped and falls back to writing the card.
const cardHash = (text: string): string => {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const str = String(text || '').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    h1 = (h1 ^ c) * 0x01000193 >>> 0;
    h2 = (h2 + c * (i + 7)) >>> 0;
    h2 = (h2 ^ (h2 << 5)) >>> 0;
  }
  return 'q1:' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0') + ':' + str.length;
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const geminiApiKey = Deno.env.get('GEMINI_API_KEY');
    const adminPasscode = Deno.env.get('ADMIN_PASSCODE');
    const supabaseUrl = Deno.env.get('SUPABASE_URL') || 'https://fdgdpntrusmownweofpo.supabase.co';
    const requestUrl = new URL(req.url);
    const body = req.method === 'GET' ? { mode: requestUrl.searchParams.get('mode') || '' } : await req.json();
    const modeParam = String(body?.mode || '');

    // Automatic routing: the student never picks a model, so the server ignores any model fields
    // the client still sends and walks the chain in its own order.
    const openRouterKey = Deno.env.get('OPENROUTER_API_KEY');
    const provider = 'auto';
    let requestedModel = '';
    // Open Math is not a course: no professor style, no retrieved documents, no course instructions.
    const openMath = body.openMath === true || !body.course || body.course.id === 'open-math';

    let preferredId = 'auto';

    // Try the visitor's provider first, then the rest of the configured chain. Only a request that
    // no provider could serve comes back as an error, and that error names the whole chain.
    const runChain = async (
      prompt: string,
      parts: any[],
      jsonMode: boolean,
      preferredModelId: string,
      imageOnly: boolean,
      opts?: { budgetMs?: number; retryIds?: Set<string> },
    ) => {
      const chain = await buildProviderChain(preferredId, preferredModelId, imageOnly);
      const attempts: { provider: string; error: string }[] = [];
      const tried: string[] = [];
      // A connection-level failure is not a busy model, it is an address that does not answer: a dead
      // tunnel, a dropped network, a provider host that is gone. Two of those in a row at the head of
      // the chain mean the rest will fail the same way, and walking it costs the student the whole
      // deadline to learn what the first two lanes already said.
      const CONNECTION_LEVEL =
        /fetch failed|network|name or service not known|getaddrinfo|dns|connection refused|econn|error trying to connect|error sending request|socket|tls|unreachable/i;
      let connectionFails = 0;
      const deadline = Date.now() + (opts?.budgetMs ?? CHAIN_BUDGET_MS);
      const cooldowns = await loadCooldowns();
      for (const spec of chain) {
        const laneId = spec.id + ':' + spec.model;
        const cooling = cooldowns[laneId];
        // A lane parked by this very pass is retried on the second pass: the park was written seconds
        // ago and says nothing about the next ten seconds.
        if (cooling && cooling > Date.now() && !(opts?.retryIds && opts.retryIds.has(laneId))) {
          attempts.push({ provider: spec.label, error: 'skipped: cooling down until ' + new Date(cooling).toISOString() });
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining < MIN_ATTEMPT_MS && spec !== chain[chain.length - 1]) {
          attempts.push({ provider: spec.label, error: 'skipped: no time left in the chain budget' });
          continue;
        }
        const isLast = spec === chain[chain.length - 1];
        tried.push(laneId);
        await bumpProviderRequest(spec.id, spec.model);
        const cap = spec.timeoutMs ?? PROVIDER_TIMEOUT_MS;
        // Hard ceiling: no lane, not even the last one, may run past the deadline. The old floor
        // let the final lane run 30s past it, which is how a solve answered at 112s while the app
        // had already given up at 100s.
        const attemptTimeout = Math.min(Math.max(0, remaining), cap);
        try {
          const text =
            spec.kind === 'gemini'
              ? await callGemini(spec.apiKey, spec.model, parts, jsonMode, attemptTimeout)
              : spec.kind === 'cohere'
              ? await callCohere({
                  timeoutMs: attemptTimeout,
                  baseUrl: spec.baseUrl,
                  apiKey: spec.apiKey,
                  model: spec.model,
                  prompt,
                  maxTokens: spec.maxTokens,
                })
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
          let verdict = verifyAnswer(text, jsonMode);
          if (!verdict.ok && spec.kind === 'openai') {
            // The shape is the model's mistake, not the lane's: one repair ask on the same lane is
            // faster than walking the whole chain, and it keeps the answer rather than losing it.
            try {
              const repair = await callOpenAiChat({
                timeoutMs: Math.min(cap, 20000, Math.max(3000, deadline - Date.now())),
                baseUrl: spec.baseUrl,
                apiKey: spec.apiKey,
                model: spec.model,
                prompt:
                  prompt +
                  '\n\nReturn ONLY the JSON object, with exactly these keys: finalAnswer (a string) and stepByStep (an array of strings). No other text.',
                maxTokens: spec.maxTokens,
                extraHeaders:
                  spec.id === 'openrouter'
                    ? { 'HTTP-Referer': 'https://youssif07.github.io/mathmate-ai/', 'X-Title': 'MathMate AI' }
                    : undefined,
              });
              if (repair && repair.trim()) {
                const second = verifyAnswer(repair, jsonMode);
                if (second.ok) {
                  console.log(`solve-math: answered by ${spec.id}:${spec.model} after a shape repair`);
                  return { text: repair, parsed: second.parsed, spec, attempts, configured: chain.length > 0 };
                }
                verdict = second;
              }
            } catch (_e) {
              // the repair ask is best effort; the chain carries on either way
            }
            attempts.push({ provider: spec.label, error: 'failed verification: ' + verdict.reason });
            console.error(`solve-math: ${spec.id}:${spec.model} rejected by verification: ${verdict.reason} | head: ${JSON.stringify(text.slice(0, 240))}`);
            await markCooldown(spec, 'wrong answer shape: ' + verdict.reason, SHAPE_PARK_MS);
            continue;
          }
          if (!verdict.ok) {
            attempts.push({ provider: spec.label, error: 'failed verification: ' + verdict.reason });
            console.error(`solve-math: ${spec.id}:${spec.model} rejected by verification: ${verdict.reason} | head: ${JSON.stringify(text.slice(0, 240))}`);
            await markCooldown(spec, 'wrong answer shape: ' + verdict.reason, SHAPE_PARK_MS);
            continue;
          }
          console.log(`solve-math: answered by ${spec.id}:${spec.model}`);
          return { text, parsed: verdict.parsed, spec, attempts, tried, configured: chain.length > 0 };
        } catch (err) {
          const rawMessage = err instanceof Error ? err.message : String(err);
          const message = /abort/i.test(rawMessage) ? 'took too long to answer (timed out)' : rawMessage;
          attempts.push({ provider: spec.label, error: message });
          await markCooldown(spec, message);
          console.error(`solve-math: ${spec.id} failed: ${message}`);
          if (CONNECTION_LEVEL.test(message)) {
            connectionFails += 1;
            if (connectionFails >= 2) {
              console.error('solve-math: first two lanes unreachable, answering busy instead of walking the chain');
              return { text: '', parsed: null, spec: null, attempts, tried, configured: chain.length > 0, unreachable: true };
            }
          } else {
            connectionFails = 0;
          }
        }
      }
      return { text: '', parsed: null, spec: null, attempts, tried, configured: chain.length > 0 };
    };

    // Every lane failing at once is usually a bad minute rather than a dead site: a burst of 429s, a
    // provider hiccup, or three models answering rubbish to the same question at the same moment. One
    // more pass over the same lanes a couple of seconds later costs nothing when it works, and it is
    // the difference between a student getting an answer and being told the tutor is busy.
    const TRANSIENT_FAILURE =
      /429|rate limit|timed out|took too long|wrong answer shape|empty answer|high demand|\b50[234]\b|abort|fetch failed|network|socket|ECONN|connection refused|error sending request|error trying to connect|no worker|internal/i;
    const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // How long to wait before another pass over the chain. The provider's own retry hint wins when
    // it gives one; a per-minute cap with no hint waits for the minute to turn over; a plain
    // transient failure falls back to a short fixed gap. Never sleeps past the deadline.
    const chainRetryDelay = (attempts: { error: string }[], room: number) => {
      let wait = 0;
      for (const a of attempts) {
        const err = String(a?.error || '');
        if (/^skipped:/.test(err)) continue;
        const m = RETRY_HINT_RE.exec(err);
        if (m) {
          const n = parseFloat(m[1]) * (/^m/i.test(m[2]) ? 0.001 : 1);
          if (n > wait) wait = n;
          continue;
        }
        if (/per minute|calls \/ minute|rate limit|429/i.test(err)) {
          const toNextMinute = (60000 - (Date.now() % 60000)) / 1000;
          if (toNextMinute > wait) wait = toNextMinute;
        }
      }
      const wanted = wait > 0 ? wait * 1000 + 500 : PASS_BACKOFF_MS;
      return Math.max(1000, Math.min(wanted, Math.max(1000, room - 6000)));
    };
    // A busy chain is usually a busy minute, not a dead site: thirty students arriving at once run the
    // free lanes into their per-minute ceilings, and those ceilings clear in seconds. So the request
    // keeps trying inside its own deadline instead of failing fast - a student who waits and gets an
    // answer is a success, a student who gets "busy" after three seconds is the failure. Lanes that
    // were tried in an earlier pass are retried even if a park was written for them moments ago,
    // because that park is what is about to expire.
    const runChainUntilDeadline = async (
      prompt: string,
      parts: any[],
      jsonMode: boolean,
      preferredModelId: string,
      imageOnly: boolean,
    ) => {
      const startedAt = Date.now();
      const allAttempts: { provider: string; error: string }[] = [];
      const retryIds = new Set<string>();
      let last: any = null;
      for (let pass = 1; pass <= MAX_CHAIN_PASSES; pass++) {
        const room = SOLVE_DEADLINE_MS - (Date.now() - startedAt);
        if (pass > 1) {
          // Stop only when every lane this pass touched was parked: a cooldown is not something a
          // retry can outlast inside one request. A rate limit or a timeout is, so keep going.
          const realFails = last.attempts.filter((a: any) => !/^skipped:/.test(a.error));
          if (realFails.length === 0) break;
          if (room < 6000) break;
          await sleepMs(chainRetryDelay(last.attempts, room));
        }
        const passBudget = Math.max(8000, Math.min(CHAIN_BUDGET_MS, SOLVE_DEADLINE_MS - (Date.now() - startedAt)));
        last = await runChain(prompt, parts, jsonMode, preferredModelId, imageOnly, {
          budgetMs: passBudget,
          retryIds: new Set(retryIds),
        });
        for (const id of last.tried || []) retryIds.add(id);
        allAttempts.push(...last.attempts);
        if (last.parsed) return { ...last, attempts: allAttempts };
        // Unreachable is not a bad minute: another pass would wait out the deadline to reach the same
        // addresses again. Answer now and let the student try in a few minutes.
        if (last.unreachable) return { ...last, attempts: allAttempts };
      }
      return { ...last, attempts: allAttempts };
    };

    // Image questions need a vision model, and only Gemini reads images today. Say so plainly.
    const visionError = (attempts: { provider: string; error: string }[]) => {
      const cooldownsNow = attempts
        .map((a) => /cooling down until ([0-9T:.\-Z]+)/.exec(a.error)?.[1])
        .filter(Boolean) as string[];
      const soonest = cooldownsNow.length
        ? new Date(Math.min(...cooldownsNow.map((t) => Date.parse(t)))).toISOString().slice(11, 16) + ' UTC'
        : 'later today';
      return jsonResponse(
        {
          error: `Image questions need the vision model, and it has no quota right now (back around ${soonest}). Your quota is unchanged. Paste the question as text and the tutor can answer it now.`,
          code: 'vision_unavailable',
          attempts,
        },
        503,
      );
    };

    const chainError = (attempts: { provider: string; error: string }[], configured: boolean, unreachable = false) => {
      return jsonResponse(
        {
          error: unreachable
            ? 'The site is busy right now. Try again in a few minutes.'
            : configured
            ? 'All the free lanes are busy right now. Try again in a minute.'
            : 'No model provider is configured on the server.',
          code: unreachable ? 'unreachable' : undefined,
          attempts,
        },
        502,
      );
    };

    // 1. Admin Document Indexing
    if (body.mode === 'index_document') {
      const indexBearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      const indexUser = await authUser(indexBearer);
      const indexProfile = indexUser ? await ensureProfile(indexUser) : null;
      // Course documents belong to professors and the owner only. An admin runs the Users page and
      // nothing else, so this is a named role list, not a rank threshold.
      const indexRole = String(indexProfile?.role || '').toLowerCase();
      if (!indexProfile || (indexRole !== 'professor' && indexRole !== 'owner')) {
        return jsonResponse({ error: 'Only a professor account can manage course documents.', code: 'forbidden' }, 403);
      }
      // The owner is the authority: no passcode for the owner. Professors keep the passcode.
      if (indexRole !== 'owner') {
        if (!adminPasscode) {
          return jsonResponse({ error: 'ADMIN_PASSCODE is not configured on the server.' }, 500);
        }
        if (body.passcode !== adminPasscode) {
          return new Response(JSON.stringify({ error: 'Invalid admin passcode' }), {
            status: 401,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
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
      // A follow-up needs an account. Until now the gateway's JWT check was the only thing
      // guarding this branch; the guest trial needs that check open, so it is enforced here.
      const followBearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      const followUser = await authUser(followBearer);
      if (!followUser) {
        return jsonResponse({ error: 'Sign in to ask a follow-up question.', code: 'auth_required' }, 401);
      }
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
      if (!res.text) return chainError(res.attempts, res.configured, Boolean((res as any).unreachable));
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
  "intro": "one short Arabic sentence saying what the problem wants, with no formula in it",
  "steps": [{ "text": "one Arabic sentence for this step, with no formula inside it", "math": "the equation for this step, on one line, wrapped as $$...$$" }],
  "closing": "one short Arabic sentence confirming the final answer, with no formula in it",
  "closingMath": "the final answer on one line, wrapped as $$...$$"
}
Every formula goes in its own "math" field, never inside "text". One formula per step; if a step needs two formulas, split it into two steps.`;

      // jsonMode off: the Arabic answer has its own {intro,steps,closing} shape, and the
      // solution verifier would reject it for having no finalAnswer/stepByStep.
      const res = await runChain(prompt, [{ text: prompt }], false, requestedModel, false);
      if (!res.text) return chainError(res.attempts, res.configured, Boolean((res as any).unreachable));
      let parsed: any = null;
      try {
        parsed = normalizeMathDelimiters(parseJsonBlock(res.text));
      } catch {
        parsed = { intro: '', steps: [normalizeMathDelimiters(res.text)], closing: '' };
      }
      // Each step travels as {text, math} so the page can put the Arabic sentence on one line and
      // the equation on its own line under it, instead of wrapping a formula inside the sentence.
      const rawSteps = Array.isArray(parsed.steps)
        ? parsed.steps
        : String(parsed.steps || '')
            .split(/\n+/)
            .filter(Boolean);
      // Models sometimes nest the step fields ({text:{...}}) or name them differently, and a bare
      // String() of that prints "[object Object]" on the page. Flatten every shape to plain text.
      const MATH_KEYS = ['math', 'equation', 'formula', 'latex', 'mathLine'];
      const asText = (v: any): string => {
        if (v === null || v === undefined) return '';
        if (typeof v === 'string') return v;
        if (typeof v === 'number' || typeof v === 'boolean') return String(v);
        if (Array.isArray(v)) return v.map(asText).filter(Boolean).join(' ');
        if (typeof v === 'object') {
          for (const key of ['text', 'ar', 'arabic', 'step', 'sentence', 'value', 'content']) {
            const inner = asText((v as any)[key]);
            if (inner.trim()) return inner;
          }
          return Object.entries(v)
            .filter(([k]) => !MATH_KEYS.includes(k))
            .map(([, val]) => asText(val))
            .filter(Boolean)
            .join(' ');
        }
        return '';
      };
      const asMath = (v: any): string => {
        if (typeof v === 'string') return v;
        if (Array.isArray(v)) return v.map(asMath).filter(Boolean).join(' \\\\ ');
        if (v && typeof v === 'object') {
          for (const key of MATH_KEYS) {
            const inner = asMath((v as any)[key]);
            if (inner.trim()) return inner;
          }
        }
        return '';
      };
      const stepsOut = rawSteps.map((step: any) =>
        step && typeof step === 'object'
          ? {
              text: asText((step as any).text !== undefined ? (step as any).text : step),
              math: asMath((step as any).math !== undefined ? (step as any).math : (step as any).equation),
            }
          : { text: asText(step), math: '' },
      );
      return jsonResponse({
        explanation: {
          intro: asText(parsed.intro),
          steps: stepsOut,
          closing: asText(parsed.closing),
          closingMath: asMath(parsed.closingMath !== undefined ? parsed.closingMath : parsed.finalMath),
        },
        meta: { provider: res.spec!.id, model: res.spec!.model, answeredBy: res.spec!.label, attempts: res.attempts },
      });
    }

    // 2a-t. Topic labels for the weak-topics report. Runs in the background, never charges a
    // solve, never writes history, and a failure just leaves the report with what it already has.
    if (body.mode === 'topic_labels') {
      const items: { id: string; question: string }[] = Array.isArray(body.items)
        ? body.items
            .slice(0, 25)
            .map((it: any) => ({ id: String(it?.id || ''), question: String(it?.question || '').slice(0, 600) }))
        : [];
      const prior: { id: string; question: string; topic: string }[] = Array.isArray(body.prior)
        ? body.prior
            .slice(0, 25)
            .map((it: any) => ({
              id: String(it?.id || ''),
              question: String(it?.question || '').slice(0, 300),
              topic: String(it?.topic || '').slice(0, 60),
            }))
        : [];
      if (!items.length) return jsonResponse({ labels: [] });
      const priorList = prior.map((p, i) => `P${i + 1}. [${p.topic}] ${p.question}`).join('\n') || '(none)';
      const newList = items.map((it, i) => `${i + 1}. ${it.question}`).join('\n');
      const prompt = `You label university mathematics questions with a short topic name, so a student can see which topics they struggle with.

Earlier questions this student already asked, with the topic given to them:
${priorList}

New questions to label:
${newList}

Rules:
- A topic is 1 to 4 words, in English, in the vocabulary of the subject: "Integration by parts", "Linear systems", "Limits and continuity", "Partial derivatives".
- Reuse an earlier topic's exact wording when the question belongs to it. Invent a new topic only when none of the earlier ones fit.
- If a question is essentially the same problem the student asked before (the same exercise, the same numbers, or the same question restated), set "repeat_of" to that question's label: "P3" for an earlier question, or "4" for another question in this same list. Otherwise null.

Return ONLY valid JSON:
{"labels":[{"i":1,"topic":"Linear systems","repeat_of":null}]}`;

      const lanes = await buildProviderChain('auto', '', false);
      // Cheapest first: the open lane costs nothing and uses no keyed quota. It is rate limited
      // to two calls a minute per IP, and that IP is shared, so a 429 there is normal and the
      // next cheapest lane answers instead.
      const openLane = lanes.filter((l) => l.id === 'ovh');
      const rest = [...lanes].reverse().filter((l) => l.kind === 'openai' && l.id !== 'aihorde' && l.id !== 'ovh');
      const candidates = [...openLane, ...rest].slice(0, 3);
      if (!candidates.length) return jsonResponse({ labels: [] });
      let text = '';
      let used: { id: string; model: string } | null = null;
      const laneErrors: string[] = [];
      for (const free of candidates) {
        try {
          text = await callOpenAiChat({
            baseUrl: free.baseUrl,
            apiKey: free.apiKey,
            model: free.model,
            prompt,
            maxTokens: 900,
            timeoutMs: 20000,
          });
          used = { id: free.id, model: free.model };
          break;
        } catch (e) {
          laneErrors.push(free.id + ': ' + String((e as Error)?.message || e));
          text = '';
        }
      }
      if (!text || !used) {
        // The free lanes are rate limited or sometimes simply down, so the ordinary chain gets
        // the last word. One short labelling call, still no solve charged.
        try {
          const res = await runChain(prompt, [{ text: prompt }], false, requestedModel, false);
          if (res.text) {
            text = res.text;
            used = { id: res.spec!.id, model: res.spec!.model };
          }
        } catch (_e) {
          // fall through to the empty answer below
        }
      }
      try {
        if (!text || !used) throw new Error('no lane answered');
        const parsed = parseJsonBlock(text);
        const labels = (Array.isArray(parsed?.labels) ? parsed.labels : [])
          .map((l: any) => {
            const idx = Number(l?.i);
            const it = items[idx - 1];
            if (!it) return null;
            const rep = String(l?.repeat_of ?? '').trim();
            let sameAs: string | null = null;
            if (/^p\d+$/i.test(rep)) {
              const pi = Number(rep.slice(1));
              if (prior[pi - 1]) sameAs = prior[pi - 1].id;
            } else if (/^\d+$/.test(rep)) {
              const ni = Number(rep);
              if (ni >= 1 && ni < idx && items[ni - 1]) sameAs = items[ni - 1].id;
            }
            return {
              id: it.id,
              topic: String(l?.topic || '').slice(0, 60),
              same_as: sameAs,
            };
          })
          .filter(Boolean);
        return jsonResponse({ labels, meta: { provider: used.id, model: used.model } });
      } catch (e) {
        return jsonResponse({ labels: [], error: String((e as Error)?.message || e), attempts: laneErrors });
      }
    }

    // 2a-e. Practice exams. The paper is written here, never in the browser, and the answer key
    // never leaves the server. A paper is five multiple-choice questions and costs five solves,
    // charged in one atomic row lock when the paper is created. The balance is the only limit: no
    // daily cap, no per-course cap. Grading compares the chosen option, with no model call at all.
    if (body.mode === 'exam_paper' || body.mode === 'exam_grade' || body.mode === 'exam_review') {
      const examBearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      const examUser = await authUser(examBearer);
      if (!examUser) return jsonResponse({ error: 'Sign in first.', code: 'not_signed_in' }, 401);

      // The app sends the student's language. The grader writes its feedback in it directly, rather
      // than the page translating an English sentence afterwards.
      const examLang = String((body as any).lang || '').toLowerCase() === 'ar' ? 'ar' : 'en';
      const rpcAs = async (fn: string, args: unknown, admin: boolean) => {
        const headers = admin
          ? serverHeaders()
          : { apikey: ANON_KEY, Authorization: 'Bearer ' + examBearer, 'Content-Type': 'application/json' };
        const res = await fetchWithTimeout(
          SUPABASE_URL_ENV + '/rest/v1/rpc/' + fn,
          { method: 'POST', headers, body: JSON.stringify(args) },
          20000,
        );
        if (!res.ok) throw new Error(fn + ' failed (' + res.status + ')');
        return await res.json();
      };
      const asArray = (v: any) => (Array.isArray(v) ? v : v ? [v] : []);
      // A paper is however many questions the student asked for, and it costs one solve per question,
      // charged when it is created. The count is clamped here rather than in the input box, so the cap
      // holds whatever the page sends.
      const EXAM_MAX_QUESTIONS = 20;
      const EXAM_DEFAULT_QUESTIONS = 5;
      const askedCount = Number((body as any).count);
      const want = Number.isFinite(askedCount) && askedCount > 0
        ? Math.min(EXAM_MAX_QUESTIONS, Math.max(1, Math.floor(askedCount)))
        : EXAM_DEFAULT_QUESTIONS;
      const EXAM_COST = want;
      const EXAM_QUESTIONS = want;
      // Five minutes a question, and never less than the half hour a five-question paper always had.
      const examMinutes = Math.min(120, Math.max(30, want * 5));
      // Four levels. The app had no difficulty concept anywhere before this, so each level is a
      // different instruction to the writer rather than a label. "mixed" is the paper this page wrote
      // before the choice existed: the course's own order, straightforward to harder.
      const EXAM_LEVELS: Record<string, string> = {
        easy: 'Every question must be one step: a direct substitution, or a single formula from the sheet applied exactly as the sheet states it. No question may need a second move.',
        medium:
          "Every question must take two steps: read the problem and set it up, then apply the sheet's method. This is the difficulty of an ordinary sheet exercise.",
        hard: 'Every question must need several steps and combine two ideas from the material, at the level of the hardest problems in the sheets.',
        mixed:
          'Order the questions the way the course would teach them, going from straightforward to harder, so the paper moves from one-step questions to multi-step ones.',
      };
      const levelKey = String((body as any).difficulty || '').toLowerCase();
      const level = EXAM_LEVELS[levelKey] ? levelKey : 'mixed';
      const insufficient = (have: number) => {
        const short = Math.max(1, EXAM_COST - have);
        return jsonResponse({
          error:
            examLang === 'ar'
              ? `ناقصك ${short} حل عشان تبدأ الامتحان. الامتحان بيكلّف ${EXAM_COST} حلول ومعاك ${have}. رصيدك بيتجدد كل يوم، وتقدر تزوّده بكود برومو من لوحة التحكم.`
              : `You need ${short} more solve${short === 1 ? '' : 's'} to start an exam. A paper costs ${EXAM_COST} solves and you have ${have}. Your balance refills every day, and a promo code from the dashboard adds to it.`,
          code: 'exam_insufficient',
          cost: EXAM_COST,
          balance: have,
          shortfall: short,
        });
      };

      // A paper written before solutions were stored has none to reveal. They are written once, from
      // the question and the option that was marked correct, and saved on the attempt, so no page ever
      // pays for them twice. Used at submission and again if an older paper is opened for review.
      const writeMissingSolutions = async (qs: any[], attemptId: string, userId: string) => {
        const generated = new Map<number, any>();
        const missing = qs.filter((q: any) => !(Array.isArray(q?.solution?.steps) && q.solution.steps.length));
        if (!missing.length) return generated;
        try {
          const ask = `You are writing the worked solution for questions on a mathematics exam that has already been marked. For each question, show how the marked option is reached: the method, the algebra, and the final answer.

${missing
  .map(
    (q: any) =>
      `Question ${q.n}: ${q.question}\n${(q.options || [])
        .map((o: string, k: number) => `${k + 1}) ${o}`)
        .join('\n')}\nMarked correct: option ${Number(q.correct) + 1}, "${String(q.options?.[Number(q.correct)] ?? '')}"`,
  )
  .join('\n\n')}

Rules:
- Do not solve to a different option: the marked option is the answer, and the steps must land on it.
- One short step per line, in order, plain notation, no LaTeX, no dollar signs.
- Return ONLY lines of the form S<question number>: <step>, and nothing else.`;
          const out = await runChain(ask, [{ text: ask }], false, '', false, { budgetMs: 45000 });
          const said = String(out?.text || '');
          const byNumber = new Map<number, string[]>();
          for (const m of said.matchAll(/(?:^|\n)\s*S\s*(\d+)\s*:\s*([^\n]*)/g)) {
            const n = Number(m[1]);
            const line = String(m[2] || '').trim().slice(0, 400);
            if (!Number.isFinite(n) || !line) continue;
            const cur = byNumber.get(n) || [];
            if (cur.length < 14) cur.push(line);
            byNumber.set(n, cur);
          }
          const sols: Record<string, any> = {};
          for (const [n, lines] of byNumber) {
            if (!lines.length) continue;
            const sol = { intro: '', steps: lines.map((text) => ({ text, math: '' })), closing: '', closingMath: '' };
            sols[String(n)] = sol;
            generated.set(n, sol);
          }
          if (Object.keys(sols).length) {
            await rpcAs('exam_store_solutions', { p_id: attemptId, p_user: userId, p_solutions: sols }, true);
          }
        } catch (_e) {
          // fail open: the review still shows the correct option, just without the steps
        }
        return generated;
      };

      // Reopening a paper that was already marked. The student sees the same review the exam page
      // shows right after submitting, on any paper in their own account.
      if (body.mode === 'exam_review') {
        const reviewId = String(body.attemptId || '').trim();
        if (!reviewId) return jsonResponse({ error: 'No paper to open.', code: 'no_exam' }, 400);
        const row = asArray(await rpcAs('exam_paper_for_review', { p_id: reviewId, p_user: examUser.id }, true))[0];
        if (!row) return jsonResponse({ error: 'That paper is not in your account.', code: 'no_paper' }, 404);
        const rqs = Array.isArray(row.questions) ? row.questions : [];
        const rres = Array.isArray(row.results) ? row.results : [];
        const generated = await writeMissingSolutions(rqs, reviewId, examUser.id);
        const questions = rqs.map((q: any) => {
          const got = rres.find((x: any) => Number(x?.n) === Number(q.n)) || {};
          const hasStored = Array.isArray(q?.solution?.steps) && q.solution.steps.length > 0;
          const right = Number(q.correct);
          const pickedRaw = Number(got?.picked);
          return {
            n: Number(q.n),
            question: String(q.question || '').slice(0, 1200),
            figure: q.figure ? String(q.figure) : null,
            options: Array.isArray(q.options) ? q.options : [],
            topic: String(q.topic || 'General').slice(0, 60),
            topicAr: String(q.topicAr || '').slice(0, 60),
            correct: typeof got?.correct === 'boolean' ? got.correct : null,
            picked: Number.isFinite(pickedRaw) ? pickedRaw : null,
            correctIndex: Number.isFinite(right) ? right : -1,
            correctOption: String(q.options?.[right] ?? '').slice(0, 300),
            solution: hasStored ? q.solution : generated.get(Number(q.n)) || null,
            solutionSource: hasStored ? 'paper' : generated.has(Number(q.n)) ? 'submitted' : '',
          };
        });
        return jsonResponse({
          attemptId: reviewId,
          score: row.score,
          total: row.total,
          submittedAt: row.submitted_at,
          questions,
        });
      }

      if (body.mode === 'exam_paper') {
        // Where the questions come from: the course's own professor sheets, the student's own solved
        // questions, or a description the student typed. Only what the writer is given changes; the
        // format, the rules and the checks after it are the same for all three.
        const sourceKey = String((body as any).source || '').toLowerCase();
        const source = sourceKey === 'history' || sourceKey === 'custom' ? sourceKey : 'courses';
        // A paper that is not tied to a course still needs a stable label, because the running-paper
        // check looks attempts up by it.
        const courseId = source === 'courses' ? String(body.courseId || '').trim() : 'exam-' + source;
        if (source === 'courses' && !courseId) return jsonResponse({ error: 'Pick a course first.', code: 'no_course' }, 400);
        // Warming a card on purpose: the cache is filled slowly, one question at a time, by a job
        // that is not a student. It builds a card with exactly the code a paper uses and stores it
        // through the same path, but it creates no attempt, spends nothing and is not gated by the
        // one-paper-at-a-time rule.
        const warmOnly = (body as any).warmOnly === true;
        let gate: any = null;
        if (!warmOnly) try {
          gate = asArray(await rpcAs('exam_can_start', { p_course: courseId }, false))[0];
        } catch (e) {
          return jsonResponse(
            { error: 'Could not start an exam right now.', code: 'exam_gate', detail: String((e as Error)?.message || e) },
            502,
          );
        }
        if (!warmOnly && !gate?.allowed) {
          return jsonResponse({ error: gate?.reason || 'An exam is not available right now.', code: 'exam_limit' });
        }
        // A paper that is still running is handed back instead of a new one, so a refresh does not
        // burn the day's exam.
        if (!warmOnly && gate?.attempt_id) {
          const existing = asArray(await rpcAs('exam_get', { p_id: gate.attempt_id }, false))[0];
          if (existing) {
            return jsonResponse({
              attemptId: existing.id,
              courseId: existing.course_id,
              expiresAt: existing.expires_at,
              questions: existing.questions,
              resumed: true,
            });
          }
        }
        // The balance is the only limit on how often an exam can be taken: there is no daily cap and
        // no per-course cap. The check comes before the paper is written, so a student who cannot pay
        // never spends a model call. A professor or an admin is not rationed, so their paper is free.
        let cost = EXAM_COST;
        // A practice pass the owner approved covers every paper started while it runs. The clock is
        // read from the database, not from the page, so an old tab cannot spend a pass that has
        // already run out, and the charge function reads the same row again when it writes.
        let passEndsAt: string | null = null;
        try {
          const live = await rpcAs('practice_pass_live', { p_user: examUser.id }, true);
          if (live) {
            passEndsAt = String(live);
            cost = 0;
          }
        } catch (_e) {
          // a failed pass read only means the paper is charged normally
        }
        try {
          const who = await checkUsage(examUser);
          if (isUnrationed(who?.role)) cost = 0;
          else if (cost > 0 && typeof who?.balance === 'number' && who.balance < EXAM_COST) return insufficient(who.balance);
        } catch (_e) {
          // a failed balance read is not a refusal: the atomic charge below is the real gate
        }
        let material = '';
        let customText = '';
        let historyRows: any[] = [];
        let historyKinds: ('copy' | 'new')[] = [];
        // The sheet source serves the professor's own stored questions word for word and only has the
        // four options written for them, so his wording is what reaches the card. A question that
        // carries a figure keeps it, and the figure travels with the question to the browser.
        let sheetRows: any[] = [];
        if (source === 'courses') {
          sheetRows = asArray(
            await rpcAs('exam_question_context', { p_course: courseId, p_limit: Math.max(want * 4, 24) }, false),
          ).filter((r: any) => String(r?.question || '').trim().length > 20);
          if (!sheetRows.length) {
            return jsonResponse(
              { error: 'This course has no indexed sheets yet, so an exam cannot be built from it.', code: 'no_sheets' },
              200,
            );
          }
          if (sheetRows.length < want) {
            return jsonResponse(
              {
                error: `This course has ${sheetRows.length} stored question${sheetRows.length === 1 ? '' : 's'} to build from, so this exam can have at most ${sheetRows.length}.`,
                code: 'history_short',
                available: sheetRows.length,
              },
              200,
            );
          }
        } else if (source === 'history') {
          // Their own rows, read with the service role: the exam is built from what this student has
          // actually solved, never from anyone else's history.
          let rows: any[] = [];
          try {
            const res = await fetchWithTimeout(
              SUPABASE_URL_ENV +
                '/rest/v1/solve_history?select=question,solution&user_id=eq.' +
                encodeURIComponent(examUser.id) +
                '&order=created_at.desc&limit=60',
              { headers: serverHeaders() },
              20000,
            );
            if (res.ok) rows = asArray(await res.json());
          } catch (_e) {
            rows = [];
          }
          // One row per distinct question: the same question solved twice is one question, and a paper
          // must not serve it twice.
          const seenQ = new Set<string>();
          const usable = rows.filter((r: any) => {
            const text = String(r?.question || '').trim();
            if (text.length < 16) return false;
            const key = text.toLowerCase().replace(/\s+/g, ' ').slice(0, 300);
            if (seenQ.has(key)) return false;
            seenQ.add(key);
            return true;
          });
          if (usable.length < want) {
            return jsonResponse(
              {
                error: usable.length
                  ? `You have ${usable.length} solved question${usable.length === 1 ? '' : 's'} to build from, so this exam can have at most ${usable.length}.`
                  : 'You have not solved any questions on this app yet, so an exam cannot be built from your history.',
                code: 'history_short',
                available: usable.length,
              },
              200,
            );
          }
          // Newest first, then a shuffled pick from that window, so a repeat exam is not the same paper.
          historyRows = usable.slice(0, Math.max(want * 3, 12)).sort(() => Math.random() - 0.5).slice(0, want);
          // Each question is its own coin: copied from the student's solved question as it was written, or
          // written fresh on the same material. The coin is per slot rather than a fixed split, and when
          // there is more than one question the paper is made to hold at least one of each, so a mix is
          // what a student actually gets.
          historyKinds = historyRows.map((r: any) => {
            // A stored question that came back mangled, with a broken character where the text was cut,
            // is never copied: copying it verbatim would hand the student the broken version.
            const clean = !String(r?.question || '').includes('\uFFFD');
            return clean && Math.random() < 0.5 ? 'copy' : 'new';
          });
          const cleanIdx = historyRows
            .map((r: any, i: number) => (String(r?.question || '').includes('\uFFFD') ? -1 : i))
            .filter((i: number) => i >= 0);
          if (want >= 2) {
            if (cleanIdx.length && historyKinds.every((k) => k === 'new')) {
              historyKinds[cleanIdx[Math.floor(Math.random() * cleanIdx.length)]] = 'copy';
            }
            if (historyKinds.every((k) => k === 'copy')) historyKinds[Math.floor(Math.random() * want)] = 'new';
          }
        } else {
          customText = String((body as any).prompt || '').trim().slice(0, 600);
          if (customText.length < 10) {
            return jsonResponse({ error: 'Describe the exam you want in a sentence first.', code: 'no_prompt' }, 400);
          }
        }
        const promptFor = (n: number, rows: any[] = [], kind: 'copy' | 'new' | null = null) => {
          const refs =
            kind === 'sheet'
              ? rows
                  .map((r: any, i: number) => {
                    const ans = String(r.answer || '').trim();
                    return `--- Sheet question ${i + 1}\n${String(r.question || '').slice(0, 900)}\n${
                      ans ? `Stored answer: ${ans.slice(0, 400)}` : 'No stored answer: solve it yourself to know which option is right.'
                    }`;
                  })
                  .join('\n\n')
              : rows.length
                ? rows
                    .map((r: any, i: number) => {
                      const sol = typeof r.solution === 'string' ? r.solution : JSON.stringify(r.solution || {});
                      return `--- Solved question ${i + 1}\n${String(r.question || '').slice(0, 900)}\nWorked solution: ${String(sol).slice(0, 1400)}`;
                    })
                    .join('\n\n')
                : material;
          const sample = Array.from({ length: Math.min(n, 2) }, (_, i) => {
            const k = i + 1;
            return `Q${k}: the question\nO1: first option\nO2: second option\nO3: third option\nO4: fourth option\nC${k}: the number of the correct option, 1 to 4\nT${k}: the topic in English, 1 to 4 words\nTA${k}: the same topic in Egyptian colloquial Arabic, 1 to 4 words\nW${k}: the first line of the worked solution\nW${k}: the next line, and the last W line states the final answer`;
          }).join('\n\n');
          const intro =
            source === 'courses'
              ? kind === 'sheet'
                ? `You are writing the four answer options for questions taken word for word from a professor's own sheet for this course.

Each question below is his, exactly as it is written. Keep every question exactly as it stands: do not reword it, shorten it, tidy its notation or add to it. Where a stored answer is given, the correct option must say that answer; the other three must be the answers a student reaches from common mistakes.`
                : `You are a university mathematics professor writing a multiple-choice practice exam for your own course.

Use ONLY the lecture sheet excerpts below. Every question must be answerable from this material, in the notation and method used there. If the material covers only part of a topic, stay inside what it covers.`
              : source === 'history'
                ? kind === 'copy'
                  ? `You are writing the four options for questions this student has already solved on this app.

Each question below is theirs, exactly as they asked it, with the worked solution that was given. Keep every question exactly as it stands: do not reword it, shorten it, tidy its notation or add to it. Take the correct option from its worked solution, and write the three wrong options as the answers a student reaches from common mistakes.`
                  : `You are a mathematics tutor writing new multiple-choice questions on the same material a student has already worked on.

Below are questions this student has solved on this app with their worked solutions. Write new questions on that material, at that level, without reusing their wording.`
                : `You are a mathematics tutor writing a multiple-choice practice exam from a student's own description of what they want to practise.

The student asked for: "${customText}"

Stay inside that request: the subject, the level and the style it names. If it names a course or a topic, use the standard university treatment of it.`;
          return `${intro}${refs ? '\n\n' + refs : ''}

Write exactly ${n} question${n === 1 ? '' : 's'}. ${EXAM_LEVELS[level]}

Rules:
- Each question must be solvable on paper in a couple of minutes at most and must have one definite answer.
- Four options per question, and exactly one of them is correct.
- The three wrong options must be the answers a student gets from common mistakes (a sign slip, a dropped constant, a swapped factor), never random numbers.
- Keep every option short: an expression or a short phrase, never a sentence.
- Write mathematics in plain notation, the way the sheets write it: no LaTeX commands, no dollar signs, no backslashes.
- Never use "all of the above", "none of the above" or "both A and B".
- Give each question a topic of 1 to 4 words in English, reusing the same wording when two questions are on the same topic.
- Follow every question with its worked solution as W lines: one short step per line, in the order it would be written on paper, starting from the question and ending on the marked option. Plain notation, no LaTeX. The last W line must state the final answer.

Return ONLY this plain-text format, one block per question, numbered 1 to ${n}, and nothing else:

${sample}

${n === 1 ? '' : '... and so on up to Q' + n + '.'}`;
        };

        // A model occasionally drops the backslash in front of a LaTeX command ("sqrt(2)" where the
        // card needs "\sqrt{2}"), and KaTeX then prints the letters instead of the radical. Repair the
        // unambiguous shapes here, and refuse any option still carrying a bare command name, so a
        // broken card never reaches a student.
        const BARE_CMDS = ['sqrt','frac','dfrac','int','sum','le','ge','ne','pi','theta','alpha','beta','lambda','mu','infty','cdot','times','partial','pm','to','in','left','right','sin','cos','tan','ln','lim'];
        const BARE_RE = new RegExp('(^|[^\\\\A-Za-z])(' + BARE_CMDS.join('|') + ')\\s*[\\(\\{_^]');
        const repairLatex = (input: string) => {
          let s = String(input ?? '');
          const B = '(?<![\\\\A-Za-z])';
          s = s.replace(new RegExp(B + 'd?frac\\s*\\(([^()]*)\\)\\s*\\(([^()]*)\\)', 'g'), (_m: string, a: string, b: string) => '\\frac{' + a + '}{' + b + '}');
          s = s.replace(new RegExp(B + 'd?frac\\s*\\{([^{}]*)\\}\\s*\\(([^()]*)\\)', 'g'), (_m: string, a: string, b: string) => '\\frac{' + a + '}{' + b + '}');
          s = s.replace(new RegExp(B + 'd?frac\\s*\\(([^()]*)\\)\\s*\\{([^{}]*)\\}', 'g'), (_m: string, a: string, b: string) => '\\frac{' + a + '}{' + b + '}');
          s = s.replace(new RegExp(B + 'sqrt\\s*\\(([^()]*)\\)', 'g'), (_m: string, a: string) => '\\sqrt{' + a + '}');
          s = s.replace(new RegExp(B + '(sqrt|frac|dfrac|int|sum|lim|partial|infty|cdot|times|pm|le|ge|ne|theta|alpha|beta|lambda|mu|pi|to|left|right)\\s*(?=[_^{])', 'g'), (_m: string, a: string) => '\\' + a);
          s = s.replace(new RegExp(B + '(sin|cos|tan|ln|lim|sqrt)\\b(?=\\s*[a-zA-Z(])', 'g'), (_m: string, a: string) => '\\' + a);
          // A caret written with parentheses ("e^(2x)") renders the brackets as visible text, so the
          // exponent is moved into braces where it belongs.
          s = s.replace(/\^\(([^()]*)\)/g, (_m: string, a: string) => '^{' + a + '}');
          s = s.replace(/_\(([^()]*)\)/g, (_m: string, a: string) => '_{' + a + '}');
          return s;
        };
        const hasBareCmd = (input: string) => BARE_RE.test(String(input ?? ''));
        // A card whose correct option is a number is checked without any symbol work: the stored
        // answer is read as a number, and exactly one option must read as the same number. A paper
        // shipped a sum whose true value was 42 with options 84, 63, 49 and 75; that class dies here.
        const numericValue = (input: string): number | null => {
          let s = String(input ?? '').replace(/\$/g, ' ').trim();
          if (!s) return null;
          s = s.replace(/\\left|\\right|\\!|\\,|\\;|\\ /g, ' ').trim();
          // "x = 42" and "y = -3/4" carry the number on the right.
          const eq = s.lastIndexOf('=');
          if (eq >= 0) s = s.slice(eq + 1).trim();
          s = s.replace(/\+\s*[cC]\s*$/, '').trim();
          for (let i = 0; i < 6; i += 1) {
            const before = s;
            s = s.replace(/\\[dt]?frac\s*\{\s*(-?[\d.]+)\s*\}\s*\{\s*(-?[\d.]+)\s*\}/g,
              (_m: string, a: string, b: string) => '(' + a + ')/(' + b + ')');
            s = s.replace(/\\sqrt\s*\{\s*([\d.]+)\s*\}/g, (_m: string, a: string) => 'sqrt(' + a + ')');
            if (s === before) break;
          }
          s = s.replace(/\\pi/g, String(Math.PI)).replace(/[{}]/g, ' ').replace(/\s+/g, ' ');
          if (!/^[-+*/^(). \d. e]+$/i.test(s) || !/\d/.test(s)) return null;
          const toks = s.match(/sqrt|\d+\.?\d*(?:e[-+]?\d+)?|[()+\-*/^]|\s+/gi) || [];
          const items: string[] = [];
          for (const t of toks) {
            const tt = t.trim();
            if (!tt) continue;
            if (!/^(sqrt|\d+\.?\d*(?:e[-+]?\d+)?|[()+\-*/^])$/i.test(tt)) return null;
            items.push(tt.toLowerCase());
          }
          let pos = 0;
          const peek = () => items[pos];
          const take = () => items[pos++];
          const factor = (): number => {
            const t = take();
            if (t === undefined) throw new Error('eof');
            if (t === '+') return factor();
            if (t === '-') return -factor();
            if (t === '(') {
              const v = expr();
              if (take() !== ')') throw new Error('paren');
              return v;
            }
            if (t === 'sqrt') {
              if (peek() !== '(') throw new Error('sqrt');
              take();
              const v = expr();
              if (take() !== ')') throw new Error('sqrt');
              return Math.sqrt(v);
            }
            const n = Number(t);
            if (!Number.isFinite(n)) throw new Error('num');
            return n;
          };
          const power = (): number => {
            const base = factor();
            if (peek() === '^') {
              take();
              return Math.pow(base, power());
            }
            return base;
          };
          const term = (): number => {
            let v = power();
            for (;;) {
              const t = peek();
              if (t === '*') { take(); v *= power(); } else if (t === '/') { take(); v /= power(); } else break;
            }
            return v;
          };
          const expr = (): number => {
            let v = term();
            for (;;) {
              const t = peek();
              if (t === '+') { take(); v += term(); } else if (t === '-') { take(); v -= term(); } else break;
            }
            return v;
          };
          try {
            const v = expr();
            if (pos !== items.length) return null;
            return Number.isFinite(v) ? v : null;
          } catch (_e) {
            return null;
          }
        };
        // Exactly one option must carry the stored number, or the question does not ship.
        // How the card check went, per paper, so a run can be counted instead of guessed at.
        const verifyCounts = { pass: 0, fail: 0, unchecked: 0, reused: 0 };
        const numericCardSound = (answer: string, options: string[]): boolean | null => {
          const want = numericValue(answer);
          if (want === null) return null;
          const hits = options.filter((o) => {
            const v = numericValue(o);
            return v !== null && Math.abs(v - want) <= 1e-9 * Math.max(1, Math.abs(want));
          }).length;
          return hits === 1;
        };
        // One reader for both shapes a model returns: the O/C block form asked for above, and JSON from
        // a model that ignores the format. A block is only accepted when it has four distinct options
        // and a marked correct one, so a half-written question never reaches a student.
        const parseMcq = (text: string, limit: number) => {
          const out: any[] = [];
          const blockRe = /Q\s*(\d+)\s*:\s*([\s\S]*?)(?=\n\s*O\s*1\s*:)/g;
          let bm: RegExpExecArray | null;
          while ((bm = blockRe.exec(text))) {
            const question = repairLatex(String(bm[2] || '').trim());
            const seg = text.slice(blockRe.lastIndex).split(/\n\s*Q\s*\d+\s*:/)[0];
            // A writer asked for a single question often compacts the block onto one line, so the
            // option markers are located wherever they sit rather than at the start of a line.
            const opts: string[] = ['', '', '', ''];
            const marks = [...seg.matchAll(/(?:^|[\s;])O\s*([1-4])\s*[:).]\s*/g)];
            for (let i = 0; i < marks.length; i++) {
              const mk = marks[i];
              const from = (mk.index || 0) + mk[0].length;
              const to = i + 1 < marks.length ? marks[i + 1].index || seg.length : seg.length;
              const body = seg
                .slice(from, to)
                .split(/\s+(?:C\s*\d*|Correct(?:\s*answer)?|T\s*\d+|TA\s*\d+|W\s*\d+|Q\s*\d+)\s*[:)]/)[0]
                .trim()
                .slice(0, 300);
              const slot = Number(mk[1]) - 1;
              if (slot >= 0 && slot < 4 && !opts[slot]) opts[slot] = repairLatex(body);
            }
            const cm = seg.match(/(?:^|[\s;])(?:C\s*\d*|Correct(?:\s*answer)?)\s*[:)]?\s*\**\s*([1-4])\b/);
            const tm = seg.match(/(?:^|\n)\s*T\s*\d+\s*:\s*([^\n]*)/);
            const tam = seg.match(/(?:^|\n)\s*TA\s*\d+\s*:\s*([^\n]*)/);
            const correct = Number(cm?.[1] || 0);
            // The worked solution travels with the question so the review can reveal the reasoning
            // behind the marked option instead of inventing one later. The paper sent to the browser
            // never carries it: only the attempt row does.
            const stepLines: string[] = [];
            for (const wm of seg.matchAll(/(?:^|\n)\s*W\s*\d+\s*:\s*([^\n]*)/g)) {
              const line = repairLatex(String(wm[1] || '').trim().slice(0, 400));
              if (line) stepLines.push(line);
            }
            const solution = stepLines.length
              ? { intro: '', steps: stepLines.slice(0, 14).map((text) => ({ text, math: '' })), closing: '', closingMath: '' }
              : null;
            if (!question) continue;
            if (opts.some((o) => !o)) continue;
            if (hasBareCmd(question) || opts.some(hasBareCmd)) continue;
            if (new Set(opts.map((o) => o.toLowerCase())).size < 4) continue;
            if (!(correct >= 1 && correct <= 4)) continue;
            out.push({
              n: out.length + 1,
              question: question.slice(0, 1200),
              options: opts,
              correct: correct - 1,
              topic: String(tm?.[1] || 'General').trim().slice(0, 60) || 'General',
              topicAr: String(tam?.[1] || '').trim().slice(0, 60),
              solution,
            });
            if (out.length >= limit) break;
          }
          if (out.length) return out;
          let pa: any = null;
          try {
            pa = parseJsonBlock(text);
          } catch (_e) {
            pa = null;
          }
          return (Array.isArray(pa?.questions) ? pa.questions : [])
            .map((q: any, i: number) => {
              const options = (Array.isArray(q?.options) ? q.options : []).map((o: any) => repairLatex(String(o ?? '').trim().slice(0, 300)));
              const correct = Number(q?.correct);
              return {
                n: i + 1,
                question: repairLatex(String(q?.question || '').slice(0, 1200)),
                options,
                correct: Number.isFinite(correct) ? correct : -1,
                topic: String(q?.topic || 'General').slice(0, 60),
                topicAr: String(q?.topicAr || '').slice(0, 60),
                solution: (() => {
                  const raw = Array.isArray(q?.solution?.steps) ? q.solution.steps : Array.isArray(q?.steps) ? q.steps : [];
                  const lines = raw
                    .map((st: any) => repairLatex(String(typeof st === 'string' ? st : st?.text || '').trim().slice(0, 400)))
                    .filter(Boolean);
                  return lines.length
                    ? { intro: '', steps: lines.slice(0, 14).map((text: string) => ({ text, math: '' })), closing: '', closingMath: '' }
                    : null;
                })(),
              };
            })
            .filter((q: any) => q.question && q.options.length === 4 && q.options.every(Boolean) && q.correct >= 0 && q.correct <= 3 && !hasBareCmd(q.question) && !q.options.some(hasBareCmd))
            .slice(0, limit);
        };

        // Every call asks for its own block of questions numbered from 1, so a top-up is the same
        // request as the first ask, only smaller.
        const writePaper = async (compact: boolean, need: number, budgetMs: number, kind: 'copy' | 'new' | null, rows: any[]) => {
          const ask = compact
            ? promptFor(need, rows, kind) +
              `\n\nIMPORTANT: exactly ${need} block${need === 1 ? '' : 's'}, Q1 to Q${need}, each with O1 to O4, a C line, a T line and a TA line, and no other text.`
            : promptFor(need, rows, kind);
          const out = await runChain(ask, [{ text: ask }], false, requestedModel, false, { budgetMs });
          if (!out.text) return { questions: [] as any[], failed: out };
          return { questions: parseMcq(out.text, need), failed: null as any };
        };
        // A paper is exactly the number of questions asked for, or nothing. A reply that comes back
        // short is topped up: the writer is asked again for just the missing questions and the sets are
        // joined, so a student never receives a short paper. The first ask keeps the full prompt, so a
        // quiet chain still gets the better paper. All of it runs under one wall clock, because a slow
        // chain must end in a refusal rather than in a page that waits forever.
        let pool: any[] = [];
        let lastFail: any = null;
        // Heads of the replies that produced no usable block, so a short paper can say why.
        const sheetDebug: string[] = [];
        const writeStarted = Date.now();
        const WRITE_BUDGET_MS = 120000;
        // Collect up to `target` questions of one kind, asking again for just the missing ones when a
        // reply comes back short. A copied question takes the student's own wording verbatim, whatever
        // the writer sent back, so a paraphrase can never reach the paper.
        // A writer that is handed a whole paper can answer the questions in its own order, and the
        // stored question text is forced onto whatever block comes back in that position, so a card
        // ends up carrying another question's options. One question per call removes the position:
        // there is nothing to rotate against. A block that does not echo its own question closely
        // enough is dropped, never shuffled.
        const echoTokens = (input: string) => String(input ?? '')
          .toLowerCase()
          .replace(/\\[a-zA-Z]+/g, ' ')
          .replace(/[^a-z0-9]+/g, ' ')
          .split(' ')
          .filter((w) => w.length > 1);
        const fitsQuestion = (stored: string, echoed: string) => {
          const want = echoTokens(stored);
          const gotW = echoTokens(echoed);
          if (!gotW.length) return true; // the writer sent options only; nothing to contradict
          if (want.length < 4) return true;
          const set = new Set(gotW);
          const hit = want.filter((w) => set.has(w)).length;
          // One question per call already makes a rotation impossible, so this only rejects a reply
          // that shares nothing at all with the question it was given.
          return hit > 0;
        };

        const collect = async (target: number, kind: 'copy' | 'new' | 'sheet' | null, rows: any[]): Promise<any[]> => {
          // One question per call, for the two sources whose wording is the stored row's own.
          // A lane that returns nothing costs one question, never the paper: three attempts with a
          // short backoff, then a second writer with a tighter instruction, then that question is
          // skipped and the paper is topped up from the rest of the pool.
          if (kind === 'sheet' || kind === 'copy') {
            const got: any[] = [];
            const tried = new Set<number>();
            // Cards already written and checked for these exact questions come first, so the writer
            // is only asked about the rows that have never been done.
            const cardCache = new Map<string, any>();
            const storeCard = (row: any, card: any, verdict: string) => {
              try {
                if (!row?.question) return;
                const body = JSON.stringify([{
                  question_hash: cardHash(String(row.question)),
                  course_id: courseId,
                  q_no: row?.q_no ? String(row.q_no) : null,
                  card: {
                    question: String(card.question || ''),
                    options: Array.isArray(card.options) ? card.options.map((o: any) => String(o)) : [],
                    correct: Number(card.correct),
                    topic: card.topic ?? null,
                    topic_ar: card.topic_ar ?? null,
                    why: card.why ?? null,
                  },
                  verdict,
                }]);
                fetchWithTimeout(
                  SUPABASE_URL_ENV + '/rest/v1/exam_card_cache?on_conflict=question_hash',
                  {
                    method: 'POST',
                    headers: { ...serverHeaders(), Prefer: 'resolution=merge-duplicates,return=minimal' },
                    body,
                  },
                  4000,
                ).catch(() => {});
              } catch (_e) {
                // a card that cannot be cached is still a card
              }
            };
            if (kind === 'sheet' && rows.length) {
              try {
                const cRes = await fetchWithTimeout(
                  SUPABASE_URL_ENV + '/rest/v1/exam_card_cache?select=question_hash,card&course_id=eq.' +
                    encodeURIComponent(String(courseId)) + '&limit=4000',
                  { headers: serverHeaders() },
                  4000,
                );
                if (cRes.ok) {
                  for (const r of (await cRes.json()) as any[]) {
                    if (r?.question_hash && r?.card) cardCache.set(String(r.question_hash), r.card);
                  }
                }
              } catch (_e) {
                // no cache this time; the paper is written the old way
              }
              rows.forEach((row: any, i: number) => {
                if (got.length >= target) return;
                const hit = cardCache.get(cardHash(String(row?.question || '')));
                if (!hit) return;
                const opts = Array.isArray(hit.options) ? hit.options.map((o: any) => String(o)) : [];
                const right = Number(hit.correct);
                if (opts.length !== 4 || !opts.every(Boolean) || !(right >= 0 && right <= 3)) return;
                tried.add(i);
                verifyCounts.reused += 1;
                got.push({
                  question: String(hit.question || row.question),
                  options: opts,
                  correct: right,
                  topic: hit.topic ?? null,
                  topic_ar: hit.topic_ar ?? null,
                  why: hit.why ?? null,
                  figure: row?.figure_path ? String(row.figure_path) : null,
                  storedAnswer: row?.answer ? String(row.answer) : '',
                });
              });
            }
            const askRow = async (row: any, compact: boolean) => {
              const left = WRITE_BUDGET_MS - (Date.now() - writeStarted);
              if (left < 9000) return null;
              const out = await writePaper(compact, 1, Math.max(8000, Math.min(left - 4000, CHAIN_BUDGET_MS)), kind, [row]);
              if (out.failed) lastFail = out.failed;
              const q: any = out.questions[0];
              if (!q) sheetDebug.push(String(out.text || 'EMPTY REPLY').replace(/\s+/g, ' ').slice(0, 160));
              return q || null;
            };
            const keep = (row: any, q: any) => {
              const stored = String(row?.question || '').trim();
              if (stored && !fitsQuestion(stored, String(q.question || ''))) return false;
              if (kind === 'sheet') {
                const sound = numericCardSound(String(row?.answer || ''), Array.isArray(q.options) ? q.options : []);
                if (sound === false) {
                  sheetDebug.push('numeric answer not in the options: ' + String(row?.answer || '').slice(0, 40));
                  return false;
                }
              }
              // The option the writer marked correct has to survive an independent check of the
              // question. A card that fails it is dropped like an unsound numeric one; a card the
              // check cannot judge is kept and counted, never guessed at.
              const marked = Number(q.correct);
              const chosen = Array.isArray(q.options) && Number.isFinite(marked) ? String(q.options[marked] || '') : '';
              let verdict = 'unchecked';
              if (chosen) {
                const v = verifyCardAnswer(String(stored || q.question || ''), chosen);
                verifyCounts[v.verdict] += 1;
                if (v.verdict === 'fail') {
                  sheetDebug.push('marked answer fails the check: ' + v.why.replace(/\s+/g, ' ').slice(0, 90));
                  return false;
                }
                verdict = v.verdict;
              }
              if (stored) q.question = stored.slice(0, 1200);
              if (kind === 'sheet') {
                q.figure = row?.figure_path ? String(row.figure_path) : null;
                q.storedAnswer = row?.answer ? String(row.answer) : '';
                storeCard(row, q, verdict);
              }
              return true;
            };
            // Three questions are written at once so a paper takes about two slow calls rather than
            // five, with the same retry ladder behind each one.
            let rowIdx = 0;
            const nextRow = () => {
              while (rowIdx < rows.length) {
                const i = rowIdx++;
                if (tried.has(i)) continue;
                tried.add(i);
                return i;
              }
              return -1;
            };
            const pass = async (limit: number) => {
              const worker = async () => {
                for (;;) {
                  if (got.length >= limit) return;
                  const i = nextRow();
                  if (i < 0) return;
                  const row = rows[i];
                  let q: any = null;
                  for (let attempt = 0; attempt < 3 && !q; attempt += 1) {
                    if (attempt) await sleepMs(600 * attempt);
                    q = await askRow(row, false);
                  }
                  if (!q) q = await askRow(row, true);
                  if (!q) continue;
                  if (!keep(row, q)) continue;
                  got.push(q);
                }
              };
              await Promise.all([worker(), worker(), worker()]);
            };
            await pass(target);
            // Anything the first pass could not fill comes from the rows it has not tried yet.
            if (got.length < target) await pass(target);
            return got.slice(0, target);
          }
          const got: any[] = [];
          let round = 0;
          while (got.length < target && round < 4) {
            const left = WRITE_BUDGET_MS - (Date.now() - writeStarted);
            if (left < 15000) break;
            const need = target - got.length;
            const batchRows = rows.slice(got.length, got.length + need);
            const out = await writePaper(round > 0, need, Math.min(left - 5000, CHAIN_BUDGET_MS), kind, batchRows);
            if (out.failed) lastFail = out.failed;
            out.questions.forEach((q: any, j: number) => {
              const row = batchRows[j];
              if (kind === 'copy' && row) q.question = String(row.question || '').trim().slice(0, 1200);
              // A sheet question is the professor's own wording, so the stored text always wins over
              // whatever the writer echoed back, and its figure rides along with it.
              if (kind === 'sheet' && row) {
                q.question = String(row.question || '').trim().slice(0, 1200);
                q.figure = row.figure_path ? String(row.figure_path) : null;
                q.storedAnswer = row.answer ? String(row.answer) : '';
              }
              got.push(q);
            });
            round++;
          }
          return got.slice(0, target);
        };
        if (warmOnly) {
          // The rows to warm come from the caller, exactly as the pool stores them, so the hash a
          // warmed card is filed under is the same hash a paper looks it up by.
          const asked = Array.isArray((body as any).warmRows) ? (body as any).warmRows : [];
          const rowsToWarm = asked.length ? asked : sheetRows.slice(0, 1);
          const out = rowsToWarm.length ? await collect(1, 'sheet', rowsToWarm) : [];
          // Awaited, not fired and forgotten: this function stops the moment the response goes out,
          // so a card that is only written in the background would be lost.
          if (out.length) {
            try {
              await fetchWithTimeout(
                SUPABASE_URL_ENV + '/rest/v1/exam_card_cache?on_conflict=question_hash',
                {
                  method: 'POST',
                  headers: { ...serverHeaders(), Prefer: 'resolution=merge-duplicates,return=minimal' },
                  body: cardCacheRow(courseId, rowsToWarm[0], out[0], verifyCounts.pass ? 'pass' : 'unchecked'),
                },
                8000,
              );
            } catch (_e) {
              // the card was built but could not be filed; the job will try it again
            }
          }
          return jsonResponse({
            warmed: out.length,
            card: out[0] || null,
            verify: verifyCounts,
            // Why nothing came back, so a warming job can tell a cooling lane from a bad row.
            detail: out.length ? undefined : sheetDebug.slice(0, 2).join(' || ') || 'EMPTY REPLY',
          });
        }
        if (source === 'history' && historyRows.length) {
          const copyRows = historyRows.filter((_: any, i: number) => historyKinds[i] === 'copy');
          const newRows = historyRows.filter((_: any, i: number) => historyKinds[i] !== 'copy');
          const copies = copyRows.length ? await collect(copyRows.length, 'copy', copyRows) : [];
          const fresh = newRows.length ? await collect(newRows.length, 'new', historyRows) : [];
          let ci = 0;
          let ni = 0;
          for (let i = 0; i < want; i++) {
            const kind = historyKinds[i];
            let q: any = null;
            if (kind === 'copy' && ci < copies.length) q = copies[ci++];
            else if (kind !== 'copy' && ni < fresh.length) q = fresh[ni++];
            // A shortfall on one side is filled from the other, so the count still holds.
            if (!q && ci < copies.length) q = copies[ci++];
            if (!q && ni < fresh.length) q = fresh[ni++];
            if (!q) break;
            pool.push(q);
          }
        } else {
          pool = await collect(want, source === 'courses' ? 'sheet' : null, source === 'courses' ? sheetRows : []);
        }
        // No lane answered at all, which is a busy chain rather than a bad paper.
        if (!pool.length && lastFail) return chainError(lastFail.attempts, lastFail.configured, Boolean((lastFail as any).unreachable));
        const paper = { questions: pool.map((q: any, i: number) => ({ ...q, n: i + 1 })) };
        // The model has a position habit: one paper came back with the right answer first every single
        // time. The options are shuffled here, so a student cannot learn to always pick the first one.
        const questions = paper.questions.map((q: any) => {
          const idx = [0, 1, 2, 3];
          for (let i = idx.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const tmp = idx[i];
            idx[i] = idx[j];
            idx[j] = tmp;
          }
          return { ...q, options: idx.map((k: number) => q.options[k]), correct: idx.indexOf(Number(q.correct)) };
        });
        // A short paper is refused rather than sold: the student is charged for the questions they
        // asked for, or for nothing at all.
        if (questions.length < want) {
          return jsonResponse(
            {
              error: 'The exam could not be written in time. Nothing was charged. Try again in a moment.',
              code: 'exam_no_questions',
              detail: sheetDebug.slice(0, 3).join(' || ') || undefined,
            },
            502,
          );
        }
        // One more call re-answers the paper from the questions alone, and any question where the
        // model does not land on the option it marked is dropped rather than sold. One paper shipped a
        // numeric question whose true answer was in none of the options. If this check fails for any
        // reason the paper is served exactly as written: a broken check must never cost an exam.
        // Two options that differ only in spacing, braces or a backslash read as the same answer on
        // the card, so a question carrying a pair like that is dropped rather than shipped.
        const optionKey = (o: any) =>
          String(o ?? '').toLowerCase().replace(/\\/g, '').replace(/[\s{}^_]/g, '');
        const distinctOptions = (q: any) => {
          const keys = (Array.isArray(q?.options) ? q.options : []).map(optionKey);
          return keys.length === 4 && keys.every(Boolean) && new Set(keys).size === 4;
        };
        let finalQuestions = questions.filter(distinctOptions).map((q: any, i: number) => ({ ...q, n: i + 1 }));
        try {
          const checkPrompt = `You are checking a multiple-choice paper before a student sees it. Solve each question yourself, from the question text and the options, and ignore any answer marked elsewhere.

For every question, list every option that is mathematically correct. Usually exactly one is; if two options are both right, list both. Where a stored answer is given, it is the answer the professor's sheet records, and you must say which option matches it.${source === 'courses' ? '\nA question marked [figure] depends on a drawing the student will see; judge it from the question text and the options as written.' : ''}

${questions
  .map(
    (q: any, i: number) =>
      `Question ${i + 1}${q.figure ? ' [figure]' : ''}: ${q.question}\n${q.options.map((o: string, k: number) => `${k + 1}) ${o}`).join('\n')}${
        q.storedAnswer ? `\nStored answer: ${String(q.storedAnswer).slice(0, 400)}` : ''
      }`,
  )
  .join('\n\n')}

Return ONLY valid JSON matching this schema:
{"given":"the paper","required":"for each question, every option number that is correct, and which option matches the stored answer","relevantFormula":"","stepByStep":["one line per question"],"finalAnswer":"one line per question, in exactly this form: ${questions
            .map((_: any, i: number) => `${i + 1}: correct=<comma separated option numbers>; stored=<option number or ->`)
            .join(' | ')}","additionalExplanation":""}`;
          const check = await runChain(checkPrompt, [{ text: checkPrompt }], true, '', false, { budgetMs: 40000 });
          const said = String(check?.parsed?.finalAnswer || '');
          const verdict = new Map<number, { correct: number[]; stored: number | null }>();
          for (const m of said.matchAll(
            /(\d+)\s*[:.\-]\s*correct\s*=\s*([0-9][0-9,\s]*)(?:[;,]?\s*stored\s*=\s*([0-9]+|-))?/gi,
          )) {
            const list = String(m[2] || '')
              .split(',')
              .map((x) => Number(x.trim()))
              .filter((x) => Number.isFinite(x) && x >= 1 && x <= 4);
            const storedRaw = String(m[3] || '').trim();
            verdict.set(Number(m[1]), {
              correct: list,
              stored: storedRaw && storedRaw !== '-' ? Number(storedRaw) : null,
            });
          }
          // A model that ignores the shape above still answers the old way, one option number per
          // question. That answer is read too, so the check never silently stops working.
          const saidByNumber = new Map<number, number>();
          if (!verdict.size) {
            for (const m of said.matchAll(/(\d+)\s*[:.\-]\s*([1-4])/g)) saidByNumber.set(Number(m[1]), Number(m[2]));
          }
          const floor = Math.min(3, questions.length);
          if (verdict.size >= floor || saidByNumber.size >= floor) {
            const kept = questions.filter((q: any, i: number) => {
              const v = verdict.get(i + 1);
              if (!v) {
                const saidOption = saidByNumber.get(i + 1);
                return saidOption === undefined || saidOption - 1 === q.correct;
              }
              // Exactly one option may be right, and it must be the marked one. A stored answer, where
              // the sheet has one, must be the marked one too, so a paper never contradicts the sheet.
              const exactlyOne = v.correct.length === 1;
              const markedIsRight = exactlyOne && v.correct[0] - 1 === q.correct;
              const storedAgrees = !q.storedAnswer || v.stored === null || v.stored - 1 === q.correct;
              return exactlyOne && markedIsRight && storedAgrees;
            });
            if (kept.length >= floor) finalQuestions = kept.map((q: any, i: number) => ({ ...q, n: i + 1 }));
          }
        } catch (_e) {
          // fail open: the paper is served as written
        }

        // The check can drop a question. The student asked for a number of questions, so a paper the
        // check shortened is topped back up rather than handed over short. The added questions are the
        // writer's own work and are not put through the check again: the check is a safety net, not the
        // source of truth. If the chain still cannot produce the whole paper it is refused, not sold.
        if (finalQuestions.length < want) {
          const extra =
            source === 'courses'
              ? await collect(want - finalQuestions.length, 'sheet', sheetRows.slice(want))
              : await collect(want - finalQuestions.length, source === 'history' ? 'new' : null, historyRows);
          finalQuestions = finalQuestions.concat(extra).slice(0, want).map((q: any, i: number) => ({ ...q, n: i + 1 }));
        }
        if (finalQuestions.length < want) {
          return jsonResponse(
            { error: 'The exam could not be written in time. Nothing was charged. Try again in a moment.', code: 'exam_no_questions' },
            502,
          );
        }

        // The paper is charged for what it actually contains: if the check dropped a question, the
        // student does not pay for it.
        if (cost > 0) cost = Math.min(cost, finalQuestions.length);

        // The charge and the attempt row are one statement, so the balance can never be spent twice
        // and a paper is never handed out without the solves leaving the account.
        let created: any = null;
        try {
          created = asArray(
            await rpcAs(
              'exam_create_charged',
              { p_user: examUser.id, p_course: courseId, p_questions: finalQuestions, p_minutes: examMinutes, p_cost: cost },
              true,
            ),
          )[0];
        } catch (e) {
          return jsonResponse(
            { error: 'Could not start the exam right now.', code: 'exam_charge', detail: String((e as Error)?.message || e) },
            502,
          );
        }
        if (!created?.attempt_id) {
          // The balance moved between the check and the charge: the atomic call is the authority.
          return insufficient(typeof created?.balance === 'number' ? created.balance : 0);
        }
        return jsonResponse({
          attemptId: created.attempt_id,
          courseId,
          expiresAt: created.expires_at,
          cost,
          balance: created.balance,
          passEndsAt,
          count: finalQuestions.length,
          requested: want,
          shortBy: Math.max(0, want - finalQuestions.length),
          verify: verifyCounts,
          difficulty: level,
          source,
          minutes: examMinutes,
          questions: finalQuestions.map((q: any) => ({
            n: q.n,
            question: q.question,
            options: q.options,
            figure: q.figure ? String(q.figure) : null,
          })),
        });
      }

      const attemptId = String(body.attemptId || '').trim();
      if (!attemptId) return jsonResponse({ error: 'No exam to grade.', code: 'no_exam' }, 400);
      const row = asArray(await rpcAs('exam_for_grading', { p_id: attemptId, p_user: examUser.id }, true))[0];
      if (!row) return jsonResponse({ error: 'That exam is not ready to grade.', code: 'no_exam' }, 404);
      const qs = Array.isArray(row.questions) ? row.questions : [];
      const ans = (Array.isArray(row.answers) ? row.answers : []).map((a: any, i: number) =>
        typeof a === 'string' ? { n: i + 1, answer: a } : a,
      );
      const answerFor = (n: number) =>
        String(ans.find((a: any) => Number(a?.n) === n)?.answer ?? '').slice(0, 2000);
      // A multiple-choice paper is graded here by comparing the chosen option with the key that never
      // left the server: no model call, so it is instant, free, and cannot pick up a stray LaTeX
      // command. A paper written before this switch has no options and falls through to the model
      // grader below.
      const isMcq =
        qs.length > 0 &&
        qs.every((q: any) => Array.isArray(q?.options) && q.options.length === 4 && Number.isFinite(Number(q?.correct)));
      if (isMcq) {
        const letters = examLang === 'ar' ? ['أ', 'ب', 'ج', 'د'] : ['A', 'B', 'C', 'D'];
        const choiceFor = (n: number) => {
          const got = ans.find((a: any) => Number(a?.n) === n) as any;
          const c = Number(got?.choice);
          return Number.isFinite(c) ? c : -1;
        };
        // Solutions for an older paper are written once, here, and saved with the attempt.
        const generated = await writeMissingSolutions(qs, attemptId, examUser.id);
        const results = qs.map((q: any) => {
          const right = Number(q.correct);
          const ok = choiceFor(Number(q.n)) === right;
          const shown = String(q.options?.[right] ?? '');
          const feedback = ok
            ? examLang === 'ar'
              ? 'إجابة صح.'
              : 'Correct.'
            : examLang === 'ar'
              ? `الإجابة الصح هي (${letters[right]}) ${shown}.`
              : `The correct answer is (${letters[right]}) ${shown}.`;
          const stored = Array.isArray(q?.solution?.steps) && q.solution.steps.length ? q.solution : null;
          return {
            n: Number(q.n),
            correct: ok,
            feedback: feedback.slice(0, 400),
            topic: String(q.topic || 'General').slice(0, 60),
            topicAr: String(q.topicAr || '').slice(0, 60),
            // The review reads these after submission: what was picked, the option that was marked,
            // and the reasoning that produced it. A paper that had none stored gets the one written
            // at submission, flagged so the page can say where it came from.
            picked: choiceFor(Number(q.n)),
            correctIndex: right,
            correctOption: String(q.options?.[right] ?? '').slice(0, 300),
            solution: stored || generated.get(Number(q.n)) || null,
            solutionSource: stored ? 'paper' : generated.has(Number(q.n)) ? 'submitted' : '',
          };
        });
        const score = results.filter((r) => r.correct).length;
        await rpcAs('exam_save_grade', { p_id: attemptId, p_user: examUser.id, p_results: results, p_score: score }, true);
        return jsonResponse({ score, total: results.length, results });
      }
      const paper = qs
        .map(
          (q: any) =>
            `Q${q.n}. ${q.question}\nReference answer: ${q.answer}\nTopic: ${q.topic}\nStudent answer: ${
              answerFor(Number(q.n)) || '(left blank)'
            }`,
        )
        .join('\n\n');
      const languageRule =
        examLang === 'ar'
          ? '\nWrite every feedback sentence in Egyptian colloquial Arabic (Masri), the way a friend would explain it to him. Keep numbers and mathematical symbols as they are.'
          : '';
      const gradePrompt = `You are grading a student's practice exam in mathematics. Be fair and exact.

${paper}

For each question decide whether the student's final answer is correct. Accept any mathematically equivalent form (a fraction and its decimal, a factored and an expanded expression, a different but valid method). A blank answer is wrong. If the student shows no working but the final answer is right, mark it correct.

Write feedback in at most two short sentences, addressed to the student, saying what was right or what went wrong. Keep the topic exactly as it was given for that question.${languageRule}

Return ONLY valid JSON:
{"results":[{"n":1,"correct":true,"feedback":"...","topic":"Linear systems"}]}`;
      const readGrade = async (ask: string) => {
        const out = await runChain(ask, [{ text: ask }], false, requestedModel, false);
        if (!out.text) return { byN: new Map<number, any>(), failed: out };
        let gp: any = null;
        try {
          gp = parseJsonBlock(out.text);
        } catch (_e) {
          gp = null;
        }
        const map = new Map<number, any>();
        for (const r of Array.isArray(gp?.results) ? gp.results : []) {
          const n = Number(r?.n);
          if (Number.isFinite(n)) map.set(n, r);
        }
        return { byN: map, failed: null as any };
      };
      let gradeRead = await readGrade(gradePrompt);
      if (gradeRead.byN.size === 0) {
        if (gradeRead.failed && !gradeRead.failed.text) return chainError(gradeRead.failed.attempts, gradeRead.failed.configured, Boolean((gradeRead.failed as any).unreachable));
        gradeRead = await readGrade(gradePrompt + '\n\nReturn ONLY the JSON object, no other text.');
      }
      // A grade with nothing in it is never saved: the attempt stays submitted so the student can
      // ask again without losing the exam.
      if (gradeRead.byN.size === 0) {
        return jsonResponse(
          { error: 'Your answers are saved, but the grading did not come back. Try submitting again.', code: 'grade_failed' },
          502,
        );
      }
      const byN = gradeRead.byN;
      const results = qs.map((q: any) => {
        const got = byN.get(Number(q.n));
        return {
          n: Number(q.n),
          correct: Boolean(got?.correct),
          feedback: String(got?.feedback || '').slice(0, 400),
          // The English topic stays the key the weak-topics report groups by; the Arabic label is
          // only what an Arabic student reads.
          topic: String(q.topic || got?.topic || 'General').slice(0, 60),
          topicAr: String(q.topicAr || '').slice(0, 60),
        };
      });
      const score = results.filter((r) => r.correct).length;
      await rpcAs(
        'exam_save_grade',
        { p_id: attemptId, p_user: examUser.id, p_results: results, p_score: score },
        true,
      );
      return jsonResponse({ score, total: results.length, results });
    }

    // 2a. The app asks for the current allowance before starting a multi-problem document.
    if (body.mode === 'usage') {
      const usageBearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      const usageUser = await authUser(usageBearer);
      if (!usageUser) {
        return jsonResponse(
          usageBearer
            ? { error: 'Your session expired. Sign in again.', code: 'session_expired' }
            : { error: 'Sign in to solve problems.', code: 'auth_required' },
          401,
        );
      }
      const u = await checkUsage(usageUser);
      // The tier table travels with the answer so the panel can name the current tier and the
      // next one without a second copy of those numbers in the frontend.
      let tiers: { name: string; label: string; daily_limit: number }[] = [];
      try {
        const tRes = await fetchWithTimeout(
          SUPABASE_URL_ENV + '/rest/v1/tiers?select=name,label,daily_limit&order=daily_limit.asc',
          { headers: serverHeaders() },
          4000,
        );
        if (tRes.ok) tiers = await tRes.json();
      } catch (_e) {
        // the panel still shows the live remaining count without the tier list
      }
      // The streak travels with the allowance so the home page can show it without a second call.
      let streak = 0;
      let todayDone = false;
      let claimDay = 0;
      let claimAvailable = false;
      let claimNextAmount = 1;
      let claimNextDay = 1;
      const yesterdayIso = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      try {
        const sRes = await fetchWithTimeout(
          SUPABASE_URL_ENV + '/rest/v1/profiles?user_id=eq.' + usageUser.id + '&select=streak_count,streak_last_day,claim_streak,claim_last_day',
          { headers: serverHeaders() },
          4000,
        );
        if (sRes.ok) {
          const rows = (await sRes.json()) as {
            streak_count: number | null;
            streak_last_day: string | null;
            claim_streak: number | null;
            claim_last_day: string | null;
          }[];
          const row = rows[0];
          const today = new Date().toISOString().slice(0, 10);
          streak = Number(row?.streak_count || 0);
          todayDone = row?.streak_last_day === today;
          claimDay = Number(row?.claim_streak || 0);
          claimAvailable = row?.claim_last_day !== today;
          // The day the next claim would land on, and what it pays: day 7 pays ten, then it wraps.
          const nextDay = claimAvailable ? (row?.claim_last_day === yesterdayIso ? (claimDay % 7) + 1 : 1) : (claimDay % 7) + 1;
          claimNextAmount = nextDay === 7 ? 10 : 1;
          claimNextDay = nextDay;
        }
      } catch (_e) {
        // the panel simply shows no streak
      }
      let laneChoices: { id: string; label: string }[] = [];
      if (rankOf(u.role) >= 3) {
        try {
          laneChoices = (await loadLanes())
            .filter((l) => l.enabled)
            .map((l) => ({ id: l.id + '::' + l.model, label: (l.label || l.id) + ' \u00b7 ' + l.model }));
        } catch (_e) {
          laneChoices = [];
        }
      }
      return jsonResponse({
        lanes: laneChoices,
        streak,
        todayDone,
        claimDay,
        claimAvailable,
        claimNextAmount,
        claimNextDay,
        tier: u.tier,
        role: u.role,
        used: u.used,
        limit: u.limit,
        balance: u.limit < 0 ? -1 : Math.max(0, u.limit - u.used),
        remaining: u.limit < 0 ? -1 : Math.max(0, u.limit - u.used),
        resetsAt: u.resetsAt,
        referralCode: (u as any).referralCode || '',
        tiers,
      });
    }

    // 2c. The daily claim: once per UTC day. Days 1-6 pay one solve, day 7 pays ten, then the cycle
    // starts again. A missed day restarts the cycle; solves already claimed are never taken away.
    if (modeParam === 'claim_daily') {
      const claimBearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      const claimUser = await authUser(claimBearer);
      if (!claimUser) {
        return jsonResponse({ error: 'Sign in to claim your daily solves.', code: 'auth_required' }, 401);
      }
      await ensureProfile(claimUser);
      let row: any = null;
      try {
        const cRes = await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/rpc/claim_daily', {
          method: 'POST',
          headers: serverHeaders(),
          body: JSON.stringify({ p_user_id: claimUser.id }),
        }, 6000);
        const rows = cRes.ok ? await cRes.json() : [];
        row = Array.isArray(rows) ? rows[0] : rows;
      } catch (_e) {
        row = null;
      }
      if (!row) return jsonResponse({ error: 'Could not claim right now. Try again in a minute.' }, 503);
      return jsonResponse({
        claimed: Boolean(row.ok),
        amount: Number(row.amount || 0),
        day: Number(row.day || 0),
        already: Boolean(row.already),
      });
    }

    // 2b-2. A new account arrives with an invite code from someone else's link. One credit per
    // person who actually signed up, never per click: the referee row is unique, so a second claim
    // from the same account cannot pay twice.
    if (modeParam === 'claim_referral') {
      const refBearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      const refUser = await authUser(refBearer);
      if (!refUser) {
        return jsonResponse({ error: 'Sign in to claim an invite.', code: 'auth_required' }, 401);
      }
      const code = String(body.code || '').trim().toLowerCase();
      if (!code) return jsonResponse({ error: 'An invite code is required.' }, 400);
      // The whole claim runs inside one database function: it resolves the code, inserts the
      // referral once (referee_id is unique), and credits the inviter in the same transaction.
      let claim: any = null;
      try {
        const res = await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/rpc/claim_referral', {
          method: 'POST',
          headers: serverHeaders(),
          body: JSON.stringify({ p_referee: refUser.id, p_code: code }),
        }, 6000);
        if (res.ok) claim = await res.json().catch(() => null);
      } catch (_e) {
        claim = null;
      }
      if (!claim || typeof claim !== 'object') {
        return jsonResponse({ error: 'Could not record the invite right now. Try again in a moment.' }, 503);
      }
      return jsonResponse(claim);
    }

    // 2c. Upstream quota state: read-only, admin only, safe to poll.
    if (modeParam === 'upstream_status') {
      const quotaBearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      const quotaUser = await authUser(quotaBearer);
      if (!quotaUser) {
        return jsonResponse(
          quotaBearer
            ? { error: 'Your session expired. Sign in again.', code: 'session_expired' }
            : { error: 'Sign in to view upstream status.', code: 'auth_required' },
          401,
        );
      }
      const quotaProfile = await ensureProfile(quotaUser);
      if (rankOf(quotaProfile.role) < MODE_MIN_RANK.upstream_status) {
        return rankRefusal('upstream_status', quotaProfile.role);
      }
      return jsonResponse(await upstreamStatus());
    }

    // 2d. Live provider/model status for the admin panel.
    if (modeParam === 'model_status') {
      const statusBearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      const statusUser = await authUser(statusBearer);
      if (!statusUser) {
        return jsonResponse(
          statusBearer
            ? { error: 'Your session expired. Sign in again.', code: 'session_expired' }
            : { error: 'Sign in to view model status.', code: 'auth_required' },
          401,
        );
      }
      const statusProfile = await ensureProfile(statusUser);
      if (rankOf(statusProfile.role) < MODE_MIN_RANK.model_status) {
        return rankRefusal('model_status', statusProfile.role);
      }
      const models = await modelStatus(Boolean(body.force));
      const upstream = await upstreamStatus();
      return jsonResponse({ models, checkedAt: new Date().toISOString(), upstream });
    }

    // 2e. Admin password reset. This sets a NEW password and returns it once; there is no way to
    // read an existing one, because Supabase stores only a hash.
    if (modeParam === 'admin_reset_password') {
      const resetBearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      const resetUser = await authUser(resetBearer);
      if (!resetUser) {
        return jsonResponse(
          resetBearer
            ? { error: 'Your session expired. Sign in again.', code: 'session_expired' }
            : { error: 'Sign in to reset a password.', code: 'auth_required' },
          401,
        );
      }
      const resetProfile = await ensureProfile(resetUser);
      if (rankOf(resetProfile.role) < MODE_MIN_RANK.admin_reset_password) {
        return rankRefusal('admin_reset_password', resetProfile.role);
      }
      // Discrete admin permissions: the owner always passes, an admin only when the owner has left
      // that permission on for them. Read per request, so a revocation lands on the next action.
      if (rankOf(resetProfile.role) < 4) {
        const permRes = await fetchWithTimeout(
          SUPABASE_URL_ENV + '/rest/v1/admin_permissions?user_id=eq.' + resetUser.id + '&select=can_reset_password',
          { headers: serverHeaders() },
          4000,
        );
        const permRows: any = permRes.ok ? await permRes.json().catch(() => null) : null;
        const allowed = Array.isArray(permRows) && permRows.length ? permRows[0].can_reset_password !== false : true;
        if (!allowed) {
          return jsonResponse(
            { error: 'Your admin permissions do not include resetting passwords.', code: 'permission_denied', permission: 'reset_password' },
            403,
          );
        }
      }
      const targetId = String(body.user_id || '').trim();
      if (!targetId) return jsonResponse({ error: 'user_id is required.' }, 400);
      // An admin cannot reset a password on an owner, on another admin, or on themselves through
      // this door: only a strictly higher role may act on an account.
      const targetRoleRes = await fetchWithTimeout(
        SUPABASE_URL_ENV + '/rest/v1/profiles?user_id=eq.' + targetId + '&select=role',
        { headers: serverHeaders() },
        4000,
      );
      const targetRole = targetRoleRes.ok ? ((await targetRoleRes.json())?.[0]?.role ?? 'student') : 'student';
      if (rankOf(targetRole) >= rankOf(resetProfile.role)) {
        return jsonResponse(
          { error: 'You cannot act on an account at or above your own role.', code: 'forbidden' },
          403,
        );
      }

      const password = newPassword();
      const res = await fetchWithTimeout(SUPABASE_URL_ENV + '/auth/v1/admin/users/' + targetId, {
        method: 'PUT',
        headers: serverHeaders(),
        body: JSON.stringify({ password }),
      }, 12000);
      const data: any = await res.json().catch(() => null);
      if (!res.ok || data?.error || data?.code) {
        const message = data?.msg || data?.error_description || data?.error?.message || data?.error || 'The password was not changed (' + res.status + ').';
        return jsonResponse({ error: String(message) }, 502);
      }
      try {
        await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/admin_audit', {
          method: 'POST',
          headers: { ...serverHeaders(), Prefer: 'return=minimal' },
          body: JSON.stringify({
            admin_user_id: resetUser.id,
            admin_email: resetUser.email,
            target_user_id: targetId,
            target_email: data?.email || '',
            action: 'reset_password',
            new_value: 'new password set, value not stored',
          }),
        }, 5000);
      } catch (_e) {
        // the reset itself already happened
      }
      return jsonResponse({ email: data?.email || '', password });
    }

    // 2b. Every solve is tied to a signed-in user with an allowance from the tiers table.
    const bearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    const user = await authUser(bearer);
    // Maintenance lock, before any allowance, any provider and any paper: while the switch is on,
    // everyone except the owner's own accounts is refused here.
    if (await maintenanceLockOn()) {
      const exempt = user ? await isOwnerAccount(user.id) : false;
      if (!exempt) return maintenanceRefusal();
    }
    // No token at all is a guest: two free solves before an account is needed. A token the server
    // rejects is an expired session, never a guest, so it can never reset the trial.
    const isGuest = !user && !bearer;
    if (!user && bearer) {
      return jsonResponse({ error: 'Your session expired. Sign in again.', code: 'session_expired' }, 401);
    }
    // The guest's own handle. The page keeps it in local storage; if it is missing we mint one and
    // hand it back, so the count follows the browser even when storage was cleared.
    const guestToken = isGuest
      ? String((body as any).guestToken || '').trim().slice(0, 64) || crypto.randomUUID()
      : '';
    // An unconfirmed email cannot solve. Supabase refuses the sign-in itself once confirmation is
    // required, so this is the second lock: a token for an unconfirmed account still gets nothing.
    if (user && !user.confirmed) {
      // An owner or admin can let a specific account through without confirming, from the Users page.
      let allowedIn = false;
      try {
        const ov = await fetchWithTimeout(
          SUPABASE_URL_ENV + '/rest/v1/profiles?user_id=eq.' + user.id + '&select=email_verified_override',
          { headers: serverHeaders() },
          4000,
        );
        if (ov.ok) {
          const rows = await ov.json();
          allowedIn = Boolean(rows && rows[0] && rows[0].email_verified_override);
        }
      } catch (_e) {
        allowedIn = false;
      }
      if (!allowedIn) {
        return jsonResponse(
          {
            error: 'Confirm your email address first: open the link we sent you, then sign in again.',
            code: 'email_unconfirmed',
          },
          403,
        );
      }
    }
    // Moderation gates, before any provider is touched: a banned address cannot reach a model at
    // all, and a banned account cannot solve even with a valid session.
    // A client can send any x-forwarded-for it likes, and a proxy appends rather than replaces, so
    // the last entry is the address our own edge saw and the first is whatever the caller chose to
    // write. Reading the first one let a caller pick a fresh fake address per request, which resets
    // the per-IP guest trial and steps around an IP ban.
    const forwardedFor = (req.headers.get('x-forwarded-for') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const clientIp = (
      forwardedFor.length
        ? forwardedFor[forwardedFor.length - 1]
        : req.headers.get('cf-connecting-ip') || ''
    ).trim();
    if (clientIp) {
      try {
        const banRes = await fetchWithTimeout(
          SUPABASE_URL_ENV + '/rest/v1/rpc/is_ip_banned',
          { method: 'POST', headers: serverHeaders(), body: JSON.stringify({ p_ip: clientIp }) },
          4000,
        );
        if (banRes.ok) {
          const banned = await banRes.json().catch(() => false);
          if (banned === true) {
            return jsonResponse({ error: 'This network is blocked from using MathMate.', code: 'ip_banned' }, 403);
          }
        }
      } catch (_e) {
        // A lookup failure must not lock out every student; the account check below still runs.
      }
    }
    if (user) try {
      // One switch for a solve block: profiles.solve_block_until. NULL means not blocked, the
      // database's infinity means blocked until an administrator lifts it, and anything else is
      // the moment the block ends. The old boolean is no longer read anywhere.
      const pRes = await fetchWithTimeout(
        SUPABASE_URL_ENV + '/rest/v1/profiles?select=solve_block_until&user_id=eq.' + encodeURIComponent(user.id) + '&limit=1',
        { headers: serverHeaders() },
        4000,
      );
      if (pRes.ok) {
        const rows = await pRes.json().catch(() => []);
        const rawUntil = Array.isArray(rows) && rows.length ? rows[0].solve_block_until : null;
        const untilText = rawUntil == null ? '' : String(rawUntil);
        const forever = untilText === 'infinity';
        const untilMs = forever ? Number.POSITIVE_INFINITY : untilText ? new Date(untilText).getTime() : NaN;
        if (forever || (Number.isFinite(untilMs) && Date.now() < untilMs)) {
          return jsonResponse(
            {
              error: forever
                ? 'Solving is unavailable until the administrator lifts it.'
                : 'Solving is unavailable until ' + new Date(untilMs).toISOString().replace('.000Z', 'Z') + '.',
              code: 'account_banned',
              until: forever ? null : untilText,
              indefinite: forever,
            },
            403,
          );
        }
      }
    } catch (_e) {
      // Same reasoning: never fail a solve because the moderation lookup hiccuped.
    }

    let gate: any;
    if (isGuest) {
      // The trial is counted on the server, so clearing the browser's storage does not hand out
      // two more. A per-address cap sits behind it so a script cannot farm fresh tokens.
      const qRes = await fetchWithTimeout(
        SUPABASE_URL_ENV + '/rest/v1/rpc/guest_quota',
        { method: 'POST', headers: serverHeaders(), body: JSON.stringify({ p_token: guestToken, p_ip: clientIp || null }) },
        5000,
      );
      const qJson = qRes.ok ? await qRes.json().catch(() => null) : null;
      const row = Array.isArray(qJson) ? qJson[0] : qJson;
      if (!row || typeof row.allowed !== 'boolean') {
        return jsonResponse(
          { error: 'The free trial is unavailable right now. Create a free account to keep solving.', code: 'guest_unavailable' },
          503,
        );
      }
      if (!row.allowed) {
        return jsonResponse(
          {
            error: `You have used your ${row.solve_limit} free solves. Create a free account to keep solving.`,
            code: 'guest_limit_reached',
            guest: { used: row.used, limit: row.solve_limit, remaining: 0, resetAt: row.reset_at },
          },
          429,
        );
      }
      gate = { allowed: true, tier: 'guest', used: row.used, limit: row.solve_limit, resetsAt: row.reset_at };
    } else {
      gate = await checkUsage(user!);
    }
    if (!gate.allowed) {
      return jsonResponse(
        {
          // The allowance is a running balance, so there is no reset hour to print: saying "your 0
          // solves, resets at ." told the student nothing. Name the daily amount they get instead.
          error: `You have used all ${gate.daily ?? gate.limit} of your solves for today. ${
            gate.daily ?? gate.limit
          } more arrive tomorrow, and anything you do not use stays in your balance.`,
          code: 'limit_reached',
          tier: gate.tier,
          used: gate.used,
          limit: gate.limit,
          resetsAt: gate.resetsAt,
        },
        429,
      );
    }

    // 2b-0. The owner and admins can pick which lane answers their own questions. The picker sends
    // "provider::model" from the list the usage reply hands it. The chosen lane goes to the front of
    // the chain and the rest still follow, so a pick that is parked or switched off falls through to
    // the normal order instead of failing the solve. Everyone else is unaffected: no field, no read.
    if (user) {
      const lanePick = String((body as any).laneId || '').trim();
      if (lanePick && lanePick !== 'auto') {
        let pickRole = '';
        try {
          const prLane = await fetchWithTimeout(
            SUPABASE_URL_ENV + '/rest/v1/profiles?user_id=eq.' + user.id + '&select=role',
            { headers: serverHeaders() },
            2500,
          );
          if (prLane.ok) {
            const rowsLane: any = await prLane.json().catch(() => null);
            pickRole = String((Array.isArray(rowsLane) ? rowsLane[0] : null)?.role || '');
          }
        } catch (_e) {
          pickRole = '';
        }
        if (rankOf(pickRole) >= 3) {
          const [pickId, pickModel] = lanePick.split('::');
          try {
            const allLanes = await loadLanes();
            const hit = allLanes.find(
              (l) => l.enabled && l.id === pickId && (!pickModel || l.model === pickModel),
            );
            if (hit) {
              // The chain is keyed by the lane's provider, not by the lane row's id.
              preferredId = hit.provider;
              requestedModel = hit.model;
            }
          } catch (_e) {
            // a lane list that cannot be read leaves the solve on the normal chain
          }
        }
      }
    }

    // 2b. Pace per account. A completed solve starts a one-minute cooldown; the next question from
    // the same account inside that minute is refused with the seconds left, not a bare error.
    // An exam never passes through here: exam_paper and exam_grade return further up, so a paper in
    // progress and its grading are never interrupted, and starting a paper does not set this clock.
    if (user) {
      const cooldownLang = String(body.language || 'en').toLowerCase() === 'ar' ? 'ar' : 'en';
      // The owner is not paced: he tests the site himself, and a minute between his own questions
      // would look like a broken site. Read from the account's role in profiles, so promoting
      // anyone else to owner or admin exempts them too, plus an email list for an account that
      // signs in before its role is set.
      let paced = true;
      try {
        const pr = await fetchWithTimeout(
          SUPABASE_URL_ENV + '/rest/v1/profiles?user_id=eq.' + user.id + '&select=role,email',
          { headers: serverHeaders() },
          2500,
        );
        if (pr.ok) {
          const prow: any = await pr.json().catch(() => null);
          const p = Array.isArray(prow) ? prow[0] : null;
          const role = String(p?.role || '').toLowerCase();
          const email = String(p?.email || '').toLowerCase();
          if (role === 'owner' || role === 'admin' || OWNER_EMAILS.indexOf(email) !== -1) paced = false;
        }
      } catch (_e) {
        // If the role cannot be read, pace the account like anyone else.
      }
      if (paced) try {
        const lr = await fetchWithTimeout(
          SUPABASE_URL_ENV +
            '/rest/v1/solve_history?user_id=eq.' +
            user.id +
            '&select=created_at&order=created_at.desc&limit=1',
          { headers: serverHeaders() },
          2500,
        );
        if (lr.ok) {
          const rows = await lr.json().catch(() => null);
          const lastAt = Array.isArray(rows) && rows[0] ? Date.parse(String(rows[0].created_at)) : 0;
          if (lastAt) {
            const left = Math.ceil(SOLVE_COOLDOWN_SECONDS - (Date.now() - lastAt) / 1000);
            if (left > 0) {
              return jsonResponse(
                {
                  error:
                    cooldownLang === 'ar'
                      ? `استنى ${left} ثانية بين كل سؤال والتاني، عشان كل الطلبة يلاقوا مكان.`
                      : `Give it ${left} more second${left === 1 ? '' : 's'} between questions, so everyone gets a turn.`,
                  code: 'cooldown',
                  retryAfter: left,
                },
                429,
              );
            }
          }
        }
      } catch (_e) {
        // A failed read must never cost a student their solve.
      }
    }

    // 3. Solve New Question with Professor RAG Style
    // The reference block is capped: three excerpts of 900 characters is enough to show the
    // professor's method, and an uncapped block was the bulk of a course solve's tokens (measured
    // average before this change: 3,370 tokens per course solve). This keeps that block under about
    // 700 tokens whatever the client sends.
    const REFERENCES_MAX = 3;
    const REFERENCE_CHARS = 900;
    const referencesText = openMath
      ? ''
      : (body.references || [])
          .slice(0, REFERENCES_MAX)
          .map(
            (r: any, idx: number) =>
              `[Reference ${idx + 1}: ${r.title}]\n${String(r.content || '').slice(0, REFERENCE_CHARS)}`,
          )
          .join('\n\n');


    // The operation the student picked on the page. It used to be only a LaTeX paste button, so
    // the model guessed from the wording and could answer a derivative question with an integral.
    // Each entry tells the model the one thing to do, and says plainly that it wins.
    const OPERATION_DIRECTIVES: Record<string, string> = {
      derivative:
        'DIFFERENTIATION. Differentiate the given expression with respect to x and simplify. Do NOT integrate, do NOT solve it as an equation, do NOT expand a series, do NOT evaluate a limit. The question text may be short or oddly worded ("equation x + 2"); treat what follows as the expression to differentiate. The derivative of x + 2 is 1.',
      integral:
        'INTEGRATION. Integrate the given expression with respect to the stated variable. Do NOT differentiate, do NOT solve it as an equation. For an indefinite integral add + C and say why; for a definite integral evaluate the bounds.',
      ode:
        'SOLVING A DIFFERENTIAL EQUATION. Treat the given relation as an ordinary differential equation: state its order and linearity, find the general solution with the standard method, and apply any initial conditions that are given. Do not merely differentiate or integrate the expression as the final answer.',
      matrix:
        'MATRIX WORK. Perform the matrix operation the question asks for (determinant, inverse, product, transpose, rank or eigenvalues/eigenvectors). Show the matrix arithmetic step by step, and state the answer as a matrix, determinant or scalar as appropriate.',
      limit:
        'LIMITS. Evaluate the limit as stated. Name the technique you use (direct substitution, factoring, rationalising, L\'Hopital, standard limits, squeeze). Do NOT integrate or differentiate as the goal; a derivative may appear only as part of the technique, never as the answer.',
      series:
        'SERIES. Work with the given series: decide convergence or divergence, or find its sum, and name the test you use (comparison, ratio, root, integral, alternating, p-series, geometric). State the conclusion clearly.',
    };

    const generalPrompt = `You are MathMate AI, a general mathematics tutor. Solve any mathematics problem from any level, with no course or professor context.
STRICT RULES:
1. Choose the most standard technique for the problem and name the rule or formula you use.
2. Show every intermediate step clearly. Use KaTeX ($...$ for inline, $$...$$ for display math).
3. Respond in ${body.language === 'ar' ? 'Arabic (keeping math symbols in LaTeX)' : 'English'}.
4. VERIFY BEFORE YOU RETURN. Substitute your final answer back into the original equation (or check it against the original conditions) and confirm both sides match.
5. Handle resonance explicitly. If the forcing term duplicates a homogeneous solution, the particular solution needs an extra factor of x. If your substitution does not balance, the factor is missing: fix it before returning.
6. Add a final entry to stepByStep that begins "Verification:" and states in one or two sentences what you substituted and what matched. If it does not match, do not return that answer.
7. Return ONLY valid JSON matching this schema:
{
  "given": "string",
  "required": "string",
  "relevantFormula": "string",
  "stepByStep": ["step 1", "step 2", "..."],
  "finalAnswer": "string",
  "additionalExplanation": "string"
}`;

    const operationKey = String((body as any).operation || '').toLowerCase();
    const operationDirective = OPERATION_DIRECTIVES[operationKey] || '';
    const operationBlock = operationDirective
      ? `SELECTED OPERATION - the student chose this on the page, and it overrides every other reading of the question:
${operationDirective}
If the wording seems to ask for something else, still perform the selected operation, and open stepByStep with one short line saying you followed the selected operation.

`
      : '';
    const basePrompt = openMath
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
5. VERIFY BEFORE YOU RETURN. Substitute your final answer back into the original equation (or check it against the original conditions) and confirm both sides match.
6. Handle resonance explicitly. If the forcing term duplicates a homogeneous solution, the particular solution needs an extra factor of x. If your substitution does not balance, the factor is missing: fix it before returning.
7. Add a final entry to stepByStep that begins "Verification:" and states in one or two sentences what you substituted and what matched. If it does not match, do not return that answer.
8. Return ONLY valid JSON matching this schema:
{
  "given": "string",
  "required": "string",
  "relevantFormula": "string",
  "stepByStep": ["step 1", "step 2", "..."],
  "finalAnswer": "string",
  "additionalExplanation": "string"
}`;

    const systemPrompt = `${operationBlock}${basePrompt}`;

    // Nothing here can be a problem, so refuse before any provider is touched: no tokens, no
    // quota, and the cheapest possible check (this is deliberately not a math classifier, which
    // would end up refusing real short questions like "integrate x^2").
    if (!String(body.question || '').trim()) {
      return jsonResponse(
        {
          error: 'Type the problem you want solved, for example: integrate x^2 sin(x) dx.',
          code: 'empty_question',
        },
        400,
      );
    }

    // Image upload was removed: pictures were misread often enough that a student could spend a
    // solve for nothing. Refuse it here too, so hiding the button is not the only guard.
    if (body.imageBase64) {
      return jsonResponse(
        {
          error: 'Image upload has been removed. Upload the exercise as a PDF, or paste the problem as text.',
          code: 'image_not_supported',
        },
        400,
      );
    }

    const parts: any[] = [{ text: `${systemPrompt}

Student Question:
${body.question || ''}` }];

    const solveModel = requestedModel;
    const questionText = `${systemPrompt}

Student Question:
${body.question || ''}`;

    // Nothing needs a vision model any more, so every lane is eligible for every request.
    const imageOnly = false;
    // One pass: the chain itself rejects any answer that fails verification and tries the next
    // provider, all inside the same 60s budget. One question asked = one solve on the allowance,
    // whether it ends in a delivered answer or the honest failure sentence.
    // Answer cache: an identical question in the same course, language and operation is served from
    // the stored copy instead of a provider. A guest neither reads nor writes it.
    const cacheKey = await answerCacheKey(
      String(body.question || ''),
      openMath ? '' : String((body.course && body.course.id) || ''),
      String(body.language || 'en'),
      String((body as any).operation || ''),
    );
    let cached: any = null;
    if (!isGuest) {
      try {
        const cr = await fetchWithTimeout(
          SUPABASE_URL_ENV + '/rest/v1/answer_cache?key=eq.' + cacheKey + '&select=solution',
          { headers: serverHeaders() },
          2500,
        );
        if (cr.ok) {
          const rows = await cr.json();
          cached = Array.isArray(rows) && rows[0] ? rows[0].solution : null;
        }
      } catch (_e) {
        // a failed cache read is just a miss
      }
    }
    let lastRes: any = null;
    let parsed: any = null;
    if (cached) {
      parsed = cached;
      lastRes = { spec: { id: 'cache', model: 'answer-cache', label: 'Answer cache' }, attempts: [], parsed: cached };
    } else {
      // The chain bounds itself, but one request in a burst of 30 never came back at all. This race
      // is the guarantee that the cap holds whatever a lane does.
      const hardStop = new Promise<any>((resolve) =>
        setTimeout(
          () =>
            resolve({
              parsed: null,
              configured: true,
              attempts: [{ provider: 'Deadline', error: 'stopped at the 30 second cap' }],
            }),
          SOLVE_DEADLINE_MS + 1500,
        ),
      );
      lastRes = await Promise.race([
        runChainUntilDeadline(questionText, parts, true, solveModel, imageOnly),
        hardStop,
      ]);
      parsed = lastRes.parsed || null;
    }
    if (!parsed) {
      // Nothing was delivered, so nothing is taken from the allowance and no cooldown starts: the
      // student can ask again immediately.
      if (!lastRes.configured) return chainError(lastRes.attempts, lastRes.configured, Boolean((lastRes as any).unreachable));
      return jsonResponse(
        {
          error:
            'This one did not finish within 30 seconds. Tap Solve again, or paste a shorter version of the question.',
          code: 'timed_out',
          attempts: lastRes.attempts,
        },
        504,
      );
    }
    if (!cached) {
      try {
        await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/answer_cache?on_conflict=key', {
          method: 'POST',
          headers: { ...serverHeaders(), Prefer: 'resolution=ignore-duplicates,return=minimal' },
          body: JSON.stringify({ key: cacheKey, question: String(body.question || '').slice(0, 500), solution: parsed }),
        }, 2500);
      } catch (_e) {
        // the answer is already in hand; storing it is a convenience for the next identical question
      }
    }
    if (user) {
      await recordSolve(user, gate.used, isUnrationed(gate.role));
    } else {
      // A guest's solve is counted against the trial, not against an account.
      try {
        await fetchWithTimeout(
          SUPABASE_URL_ENV + '/rest/v1/rpc/guest_record',
          { method: 'POST', headers: serverHeaders(), body: JSON.stringify({ p_token: guestToken, p_ip: clientIp || null, p_ua: (req.headers.get('user-agent') || '').slice(0, 300) }) },
          5000,
        );
      } catch (_e) {
        // Counting is best effort; the next request re-reads the stored number.
      }
    }

    // Per-lane daily usage: one row per lane per day, so the dashboard can show the true total
    // across every lane with the breakdown under it. The token figure is an estimate from the
    // characters sent and returned, because none of these providers hand back an exact count in a
    // way we keep; it is used for the monthly math, never for anything a student sees.
    if (!cached) try {
      const estimatedTokens = Math.ceil((String(questionText || '').length + JSON.stringify(parsed).length) / 4);
      await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/rpc/bump_lane_usage', {
        method: 'POST',
        headers: serverHeaders(),
        body: JSON.stringify({ p_provider: lastRes?.spec?.id || '', p_model: lastRes?.spec?.model || '', p_tokens: estimatedTokens }),
      }, 5000);
    } catch (_e) {
      // Counting usage must never cost the student their answer.
    }

    // Personal history is written here, server-side, with the owner's id. The table has row level
    // security on user_id = auth.uid(), so a client can only ever read back its own rows.
    if (user) try {
      await fetchWithTimeout(SUPABASE_URL_ENV + '/rest/v1/solve_history', {
        method: 'POST',
        headers: { ...serverHeaders(), Prefer: 'return=minimal' },
        body: JSON.stringify({
          user_id: user.id,
          question: String(body.question || '').slice(0, 2000),
          course_id: body.course && body.course.id ? String(body.course.id) : '',
          open_math: Boolean(body.openMath),
          solution: parsed,
          lane_provider: lastRes?.spec?.id || '',
          lane_model: lastRes?.spec?.model || '',
          ip: clientIp || null,
        }),
      }, 5000);
    } catch (_e) {
      // History is a convenience; a failed write must never cost the student their answer.
    }

    const normalized = normalizeMathDelimiters(parsed);

    return jsonResponse({
      usage: {
        tier: gate.tier,
        used: gate.used + 1,
        limit: gate.limit,
        remaining: gate.limit < 0 ? -1 : Math.max(0, gate.limit - gate.used - 1),
        resetsAt: gate.resetsAt,
      },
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
        guest: isGuest,
        cached: Boolean(cached),
      },
      ...(isGuest
        ? {
            guestToken,
            guest: {
              used: gate.used + 1,
              limit: gate.limit,
              remaining: Math.max(0, gate.limit - gate.used - 1),
              resetsAt: gate.resetsAt,
            },
          }
        : {}),
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
