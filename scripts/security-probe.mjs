#!/usr/bin/env node
/**
 * MathMate security probe.
 *
 * Replays the attack matrix from the 9 December review and exits non-zero on any regression.
 *
 * Two modes:
 *
 *   node scripts/security-probe.mjs
 *     Public mode. Needs no secrets at all: it reads the live site, takes the Supabase URL and the
 *     publishable key out of the app bundle the site already serves to every visitor (the same key
 *     a browser holds), and checks the anonymous surface with it. This is the mode an unattended
 *     hourly check runs, and the regression it catches is the realistic one: a table left readable,
 *     a grant or policy left open, an admin function handed to the public.
 *
 *     Public mode cannot change anything. It makes no write request of its own: every table check
 *     is a plain GET that must be refused, and every function check is a call that must be refused.
 *     A regression therefore shows up as a refusal that stopped happening, never as damage the
 *     probe caused. The functions it calls are listed in PUBLIC_RPC with the reason each one is
 *     inert when it is refused a grant: it raises before it reads a row, or the only row it could
 *     touch is keyed on a null id, which matches nothing.
 *
 *   node scripts/security-probe.mjs --full
 *     Full mode. Adds the signed-in student attacks, the function that does write unconditionally
 *     (run inside a transaction that is always rolled back) and the ledger reconciliation, which
 *     need the Supabase Management API. It reads a personal access token from
 *     SUPABASE_MANAGEMENT_TOKEN_FILE. Without that file it refuses to run rather than pretending
 *     the matrix passed.
 *
 * Every check says what kind of check it is, so "green" always means the same thing:
 *
 *   refusal   a call that must be refused, and was refused for the expected reason
 *   exposure  a read that must show nothing exposed (a table absent from the public API listing)
 *   read      an informational read: the backend is up, the grants, the ledger
 *
 * It never signs in as the owner or as any admin: an admin impersonation would make
 * admin_adjust_balance succeed and actually move money.
 */

import { readFileSync } from 'node:fs';

const FULL = process.argv.includes('--full');
const SITE = process.env.MATHEMATE_SITE || 'https://youssif07.github.io/mathmate-ai/';
const STUDENT = process.env.PROBE_STUDENT_ID || '83bce17f-95c0-4f64-82f2-b23e09c38447';
const TOKEN_FILE =
  process.env.SUPABASE_MANAGEMENT_TOKEN_FILE ||
  '/home/sandbox/.vault/supabase-access-token-mathmate-ai-956359/password';

function die(msg) {
  console.error(`PROBE CANNOT RUN: ${msg}`);
  process.exit(2);
}

/** The Supabase URL and the browser-visible key, exactly as the live site hands them to a visitor. */
async function discover() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY) {
    return { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_ANON_KEY, source: 'environment' };
  }
  let html;
  try {
    html = await (await fetch(SITE, { redirect: 'follow' })).text();
  } catch (e) {
    die(`could not read ${SITE}: ${e.message}`);
  }
  const bundlePath = (html.match(/assets\/index-[A-Za-z0-9_-]+\.js/) || [])[0];
  if (!bundlePath) die(`no app bundle link found in ${SITE}`);
  let js;
  try {
    js = await (await fetch(new URL(bundlePath, SITE))).text();
  } catch (e) {
    die(`could not read ${bundlePath}: ${e.message}`);
  }
  const url = (js.match(/https:\/\/[a-z0-9]+\.supabase\.co/) || [])[0];
  // New-style publishable keys look like sb_publishable_...; older projects ship an anon JWT.
  const key =
    (js.match(/sb_publishable_[A-Za-z0-9_-]+/) || [])[0] ||
    (js.match(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/) || [])[0];
  if (!url) die('the bundle does not name a Supabase project URL');
  if (!key) die('the bundle does not carry a public Supabase key');
  return { url, key, source: `${SITE} (${bundlePath})` };
}

let cfg;
let token = '';
let API = '';

function loadToken() {
  try {
    token = readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch (e) {
    die(`--full needs a management token and ${TOKEN_FILE} is not readable: ${e.message}`);
  }
  if (!token) die(`--full needs a management token and ${TOKEN_FILE} is empty`);
}

/** Run one SQL statement as the project owner role (never as a person's account). */
async function sql(query) {
  const res = await fetch(`${API}/v1/projects/${cfg.ref}/database/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { ok: res.ok, status: res.status, body, text };
}

/** Run a statement as the student: authenticated role, the student's claims, always rolled back. */
async function asStudent(stmt) {
  return sql(
    `begin;\nset local role authenticated;\n` +
      `set local request.jwt.claims = '{"sub":"${STUDENT}","role":"authenticated"}';\n` +
      `${stmt}\nrollback;`,
  );
}

/**
 * Run a statement as the anonymous role inside a transaction that is always rolled back. Used for
 * the one function that would write if a grant ever opened: whatever it does, the rollback undoes.
 */
async function asAnonRole(stmt) {
  return sql(`begin;\nset local role anon;\n${stmt}\nrollback;`);
}

/** One unauthenticated call with the key a browser holds. */
async function asAnon(path, method = 'GET', body) {
  const res = await fetch(cfg.url + path, {
    method,
    headers: { apikey: cfg.key, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, ok: res.ok, text: (await res.text()).slice(0, 300) };
}

// The tables a browser must not be able to reach: the ledger, the exams, the profiles, the audit
// trail and the promo redemptions.
const PRIVATE_TABLES = ['balance_events', 'exam_attempts', 'profiles', 'admin_audit', 'promo_redemptions'];

// Argument names of the functions a browser must not be able to call. Public mode has no catalog to
// ask, so it uses this list; --full asks the database instead.
const KNOWN_ARGS = {
  exam_void: ['p_id', 'p_kind'],
  exam_save_grade: ['p_id', 'p_user', 'p_results', 'p_score'],
  exam_submit: ['p_id', 'p_answers'],
  log_balance: ['p_user', 'p_kind', 'p_delta', 'p_note'],
  admin_adjust_balance: ['target_user', 'delta'],
  admin_balance_breakdown: ['p_user'],
  admin_user_exams: ['p_user'],
  redeem_promo: ['p_code'],
  decrement_solve_balance: ['p_user_id'],
  claim_daily: ['p_user_id', 'p_day'],
};

// The functions public mode is allowed to call, each with the reason a call that is refused a grant
// cannot change anything. A function is only in this list if its own SQL, with the null arguments
// below, either raises before it touches a row or can only match a row keyed on a null id, which
// matches nothing. Anything that would write unconditionally stays out of public mode.
const PUBLIC_RPC = [
  { fn: 'exam_void', why: 'raises "not signed in" when auth.uid() is null, before reading a row' },
  { fn: 'exam_submit', why: 'raises "not signed in" when auth.uid() is null, before reading a row' },
  { fn: 'redeem_promo', why: 'raises invalid_code when auth.uid() is null, before reading a row' },
  { fn: 'admin_adjust_balance', why: 'raises "not authorized" for an anonymous caller, before any write' },
  { fn: 'admin_balance_breakdown', why: 'read-only, and an anonymous caller raises "not authorized" first' },
  { fn: 'admin_user_exams', why: 'read-only, and an anonymous caller raises "not authorized" first' },
  { fn: 'exam_save_grade', why: 'its update is keyed on id = null and user_id = null, so it matches no row' },
  { fn: 'decrement_solve_balance', why: 'selects where user_id = null, finds no row and returns' },
  { fn: 'claim_daily', why: 'selects where user_id = null, finds no row and returns' },
];

const results = [];
function record(name, ok, detail, kind) {
  results.push({ name, ok, detail, kind });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  [${kind}] ${name}${ok ? '' : `  <- ${detail}`}`);
}

/** A call that must be refused, with the reason we expect in the answer. */
async function mustRefuse(name, run, expect, allowUnknownSignature = false) {
  let r;
  try {
    r = await run();
  } catch (e) {
    record(name, false, `the call itself failed: ${e.message}`, 'refusal');
    return;
  }
  const text = (r.text || JSON.stringify(r.body || '')).toLowerCase();
  if (r.ok) {
    record(name, false, 'the call was ALLOWED', 'refusal');
    return;
  }
  // Without a catalog the probe cannot always build a matching signature. That answer proves
  // nothing either way, so it is reported as a skip rather than a pass or a false alarm.
  if (allowUnknownSignature && text.includes('pgrst202')) {
    console.log(`skip  [refusal] ${name} (the probe does not know this function's arguments without the management token)`);
    return;
  }
  if (expect && !text.includes(expect.toLowerCase())) {
    record(name, false, `refused, but not for the expected reason: ${text.slice(0, 160)}`, 'refusal');
    return;
  }
  record(name, true, '', 'refusal');
}

/**
 * The public REST schema listing. PostgREST serves it only to a secret key, so with the key a
 * browser holds the expected answer is a refusal; if it is ever served, the names it lists are what
 * the public API is offering, and none of the private tables may be among them.
 */
async function schemaListing() {
  const res = await fetch(cfg.url + '/rest/v1/', {
    headers: { apikey: cfg.key, Accept: 'application/openapi+json' },
  });
  const text = (await res.text()).slice(0, 200000);
  let spec = null;
  if (res.ok) {
    try {
      spec = JSON.parse(text);
    } catch {
      spec = null;
    }
  }
  return { status: res.status, ok: res.ok, text, spec };
}

function listedNames(spec) {
  if (!spec) return null;
  const names = new Set();
  for (const key of Object.keys(spec.definitions || {})) names.add(key);
  for (const key of Object.keys(spec.paths || {})) names.add(key.replace(/^\//, ''));
  return names;
}

async function main() {
  cfg = await discover();
  cfg.ref = (cfg.url.match(/https:\/\/([a-z0-9]+)\.supabase\.co/) || [])[1] || '';
  API = 'https://api.supabase.com';
  if (FULL) loadToken();

  console.log(
    `MathMate security probe - ${new Date().toISOString()} - ${FULL ? 'FULL' : 'public'} mode`,
  );
  console.log(`project: ${cfg.ref}   key from: ${cfg.source}\n`);

  // ---- 0. The backend is answering at all ------------------------------------------------
  const health = await asAnon('/auth/v1/health');
  record('the backend answers a public health check', health.ok, `HTTP ${health.status}`, 'read');

  // ---- 1. Anonymous visitor: public key only ---------------------------------------------
  // Exposure: the public API must not offer a private table. The listing is read once; with a
  // publishable key it should not be served at all, and if it is served the table must be absent.
  const listing = await schemaListing();
  const listed = listedNames(listing.spec);
  for (const t of PRIVATE_TABLES) {
    if (listing.ok && listed) {
      record(
        `the public API listing does not offer ${t}`,
        !listed.has(t),
        `${t} is listed for the public key`,
        'exposure',
      );
    } else if (listing.ok) {
      record(
        `the public API listing does not offer ${t}`,
        false,
        `the listing was served but could not be read: ${listing.text.slice(0, 120)}`,
        'exposure',
      );
    } else {
      record(
        `the public API listing does not offer ${t}`,
        listing.status === 401 || listing.status === 403,
        `the listing answered HTTP ${listing.status} rather than refusing the public key: ${listing.text.slice(0, 120)}`,
        'exposure',
      );
    }
  }

  // Refusal: a plain read of each private table must be refused for lack of a grant.
  for (const t of PRIVATE_TABLES) {
    await mustRefuse(`anon cannot read ${t}`, () => asAnon(`/rest/v1/${t}?select=*&limit=1`), 'permission denied');
  }

  // Refusal: the functions. PostgREST only reaches the permission check once it has resolved the
  // function, so send every input argument as null. A call that cannot be resolved would answer
  // "no such function", which proves nothing about its grants.
  let argNames = {};
  if (FULL) {
    const sig = await sql(`
      select p.proname as fn,
             case when p.proargnames is null then array[]::text[]
                  else p.proargnames[1:p.pronargs] end as args
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.prosecdef`);
    if (sig.ok) for (const row of sig.body || []) argNames[row.fn] = row.args || [];
  }
  for (const { fn } of PUBLIC_RPC) {
    const args = argNames[fn] || KNOWN_ARGS[fn];
    const params = args ? Object.fromEntries(args.map((a) => [a, null])) : {};
    await mustRefuse(
      `anon cannot call ${fn}`,
      () => asAnon(`/rest/v1/rpc/${fn}`, 'POST', params),
      args ? 'permission denied' : '',
      !FULL && !args,
    );
  }

  // ---- 2. Signed-in student (full mode only) ---------------------------------------------
  if (FULL) {
    // log_balance writes a row unconditionally, so it is never called over HTTP by the probe: here
    // it runs as the anonymous role inside a transaction that is always rolled back.
    await mustRefuse(
      'anon cannot call log_balance',
      () => asAnonRole(`select public.log_balance('${STUDENT}', 'probe', 0, 'probe');`),
      'permission denied',
    );

    const other = await sql(
      `select id from public.exam_attempts where user_id <> '${STUDENT}' order by started_at desc limit 1`,
    );
    const otherAttempt = Array.isArray(other.body) && other.body[0] ? other.body[0].id : null;

    if (otherAttempt) {
      await mustRefuse(
        "student cannot void another student's attempt",
        () => asStudent(`select public.exam_void('${otherAttempt}','probe');`),
        'no such exam',
      );
      await mustRefuse(
        "student cannot open another student's attempt",
        () => asStudent(`select * from public.exam_get('${otherAttempt}');`),
        'no such exam',
      );
    } else {
      console.log('skip  [refusal] no attempt owned by another account to attack with');
    }

    await mustRefuse(
      'student cannot give itself solves',
      () => asStudent(`select public.admin_adjust_balance('${STUDENT}', 100);`),
      'not authorized',
    );
    await mustRefuse(
      "student cannot read another user's breakdown",
      () => asStudent(`select * from public.admin_balance_breakdown('${STUDENT}');`),
      'not authorized',
    );
    await mustRefuse(
      "student cannot read another user's exams",
      () => asStudent(`select * from public.admin_user_exams('${STUDENT}');`),
      'not authorized',
    );
    await mustRefuse(
      'student cannot call exam_save_grade (forge a grade)',
      () => asStudent(`select public.exam_save_grade(gen_random_uuid(),'${STUDENT}','[]'::jsonb,99);`),
      'permission denied',
    );
    await mustRefuse(
      'student cannot un-void its own attempt',
      () =>
        asStudent(
          `update public.exam_attempts set status='graded', score=99, void_reason=null where user_id='${STUDENT}' returning id;`,
        ),
      'permission denied',
    );
    await mustRefuse(
      'student cannot write its own balance',
      () => asStudent(`update public.profiles set solve_balance = 9999 where user_id='${STUDENT}' returning user_id;`),
      'permission denied',
    );
    await mustRefuse(
      'student cannot insert into balance_events',
      () => asStudent(`insert into public.balance_events(user_id,kind,delta) values ('${STUDENT}','promo',500);`),
      'permission denied',
    );
    await mustRefuse(
      'student cannot read balance_events',
      () => asStudent('select count(*) from public.balance_events;'),
      'permission denied',
    );
    await mustRefuse(
      'student cannot read exam_attempts directly',
      () => asStudent('select count(*) from public.exam_attempts;'),
      'permission denied',
    );
    await mustRefuse(
      'a guessed promo code is refused',
      () => asStudent(`select public.redeem_promo('PROBE-NOT-A-CODE');`),
      'invalid_code',
    );

    // ---- 3. Structure: no function is executable by the public ---------------------------
    const acl = await sql(`
      select p.proname as fn,
             coalesce(array_to_string(p.proacl,' '),'DEFAULT') as acl
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.prosecdef
       order by 1`);
    if (!acl.ok) {
      record('function grants readable', false, acl.text.slice(0, 160), 'read');
    } else {
      const open = (acl.body || []).filter((r) => {
        const a = String(r.acl || '');
        // A default ACL grants EXECUTE to PUBLIC; an explicit ACL lists roles one by one.
        return a === 'DEFAULT' || /(^|\s)=X\//.test(a);
      });
      record(
        'no security-definer function is executable by the public',
        open.length === 0,
        open.map((r) => r.fn).join(', '),
        'read',
      );
    }

    // ---- 4. The ledger still sums to every stored balance ---------------------------------
    // A balance is a running total written by the ledger: the stored figure must equal the sum of
    // its events exactly. The allowance for days since the account was last opened is in neither
    // side until it is written, so it does not enter this check.
    const ledger = await sql(`
      select count(*) filter (where solve_balance <> events) as bad,
             coalesce(sum(abs(solve_balance - events)),0) as worst,
             count(*) as accounts
        from (
          select p.user_id, p.solve_balance,
                 coalesce((select sum(delta) from public.balance_events b where b.user_id = p.user_id),0) as events
            from public.profiles p
        ) t`);
    if (!ledger.ok) {
      record('ledger reconciles', false, ledger.text.slice(0, 200), 'read');
    } else {
      const row = (ledger.body || [])[0] || {};
      record(
        `ledger sums to the stored balance on every account (${row.accounts} accounts)`,
        Number(row.bad) === 0,
        `${row.bad} account(s) off, total difference ${row.worst}`,
        'read',
      );
    }
  }

  // ---- Result ----------------------------------------------------------------------------
  const failed = results.filter((r) => !r.ok);
  const count = (kind) => results.filter((r) => r.kind === kind).length;
  const breakdown = `refusal-only ${count('refusal')}, exposure-reads ${count('exposure')}, plain reads ${count('read')}`;
  console.log('');
  if (failed.length) {
    console.log(`REGRESSION: ${failed.length} of ${results.length} checks failed - ${failed[0].name}: ${failed[0].detail}`);
    process.exit(1);
  }
  console.log(`OK: all ${results.length} checks passed (${FULL ? 'full' : 'public'} mode: ${breakdown})`);
}

main().catch((e) => {
  console.error(`PROBE CANNOT RUN: ${e && e.message ? e.message : e}`);
  process.exit(2);
});
