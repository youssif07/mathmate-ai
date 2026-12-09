#!/usr/bin/env node
/**
 * MathMate security probe.
 *
 * Replays the attack matrix from the 9 December review, read-only, and exits non-zero on any
 * regression. Nothing here writes: every attack is expected to be refused by the database, and the
 * checks that call a function call one that raises before it touches a row.
 *
 * It never signs in as the owner or as any admin, and it never types a password. The student checks
 * run through the Supabase Management API inside a transaction that switches the role to
 * `authenticated` with the demo student's claims, then rolls back.
 *
 * Usage:
 *   node scripts/security-probe.mjs
 *
 * Environment:
 *   SUPABASE_PROJECT_REF            project ref (default fdgdpntrusmownweofpo)
 *   SUPABASE_ANON_KEY               the public anon key (required)
 *   SUPABASE_MANAGEMENT_TOKEN_FILE  file holding a Supabase personal access token (required);
 *                                   this is a server key, not the owner's login
 *   PROBE_STUDENT_ID                the student the checks impersonate (default: the demo account)
 *
 * Exit codes: 0 all checks passed, 1 a regression was found, 2 the probe could not run.
 */

import { readFileSync } from 'node:fs';

const REF = process.env.SUPABASE_PROJECT_REF || 'fdgdpntrusmownweofpo';
const ANON = process.env.SUPABASE_ANON_KEY || '';
const TOKEN_FILE =
  process.env.SUPABASE_MANAGEMENT_TOKEN_FILE ||
  '/home/sandbox/.vault/supabase-access-token-mathmate-ai-956359/password';
const STUDENT = process.env.PROBE_STUDENT_ID || '83bce17f-95c0-4f64-82f2-b23e09c38447';

const API = 'https://api.supabase.com';
const REST = `https://${REF}.supabase.co`;

function die(msg) {
  console.error(`PROBE CANNOT RUN: ${msg}`);
  process.exit(2);
}

let token = '';
try {
  token = readFileSync(TOKEN_FILE, 'utf8').trim();
} catch (e) {
  die(`cannot read the management token at ${TOKEN_FILE}: ${e.message}`);
}
if (!token) die(`the management token file ${TOKEN_FILE} is empty`);
if (!ANON) die('SUPABASE_ANON_KEY is not set');

/** Run one SQL statement as the project owner role (never as a person's account). */
async function sql(query) {
  const res = await fetch(`${API}/v1/projects/${REF}/database/query`, {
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

/** One unauthenticated call with the public anon key. */
async function asAnon(path, method = 'GET', body) {
  const res = await fetch(REST + path, {
    method,
    headers: {
      apikey: ANON,
      Authorization: `Bearer ${ANON}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, text: (await res.text()).slice(0, 300) };
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${ok ? '' : `  <- ${detail}`}`);
}

/** A call that must be refused, with the reason we expect in the answer. */
async function mustRefuse(name, run, expect) {
  let r;
  try {
    r = await run();
  } catch (e) {
    record(name, false, `the call itself failed: ${e.message}`);
    return;
  }
  const text = (r.text || JSON.stringify(r.body || '')).toLowerCase();
  if (r.ok) {
    record(name, false, 'the call was ALLOWED');
    return;
  }
  if (expect && !text.includes(expect.toLowerCase())) {
    record(name, false, `refused, but not for the expected reason: ${text.slice(0, 160)}`);
    return;
  }
  record(name, true, '');
}

async function main() {
  console.log(`MathMate security probe - ${new Date().toISOString()} - project ${REF}`);
  console.log(`student impersonated: ${STUDENT}\n`);

  // ---- 1. Anonymous visitor: no account, public key only --------------------------------
  const anonTables = ['balance_events', 'exam_attempts', 'profiles', 'admin_audit', 'promo_redemptions'];
  for (const t of anonTables) {
    await mustRefuse(`anon cannot read ${t}`, () => asAnon(`/rest/v1/${t}?select=*&limit=1`), 'permission denied');
  }
  await mustRefuse(
    'anon cannot insert into balance_events',
    () => asAnon('/rest/v1/balance_events', 'POST', { user_id: STUDENT, kind: 'promo', delta: 500 }),
    'permission denied',
  );
  const anonFns = [
    'exam_void',
    'exam_save_grade',
    'exam_submit',
    'log_balance',
    'admin_adjust_balance',
    'admin_balance_breakdown',
    'admin_user_exams',
    'redeem_promo',
    'decrement_solve_balance',
    'claim_daily',
  ];
  // PostgREST only reaches the permission check once it has resolved the function, so the probe asks
  // the catalog for each function's argument names and sends them as nulls. A call that cannot be
  // resolved would answer "no such function", which proves nothing about its grants.
  const sig = await sql(`
    select p.proname as fn,
             case when p.proargnames is null then array[]::text[]
                  else p.proargnames[1:p.pronargs] end as args
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prosecdef`);
  const argNames = {};
  for (const row of sig.ok ? sig.body || [] : []) argNames[row.fn] = row.args || [];

  for (const fn of anonFns) {
    const args = argNames[fn];
    if (!args) {
      console.log(`skip  ${fn} is not in this database`);
      continue;
    }
    const params = Object.fromEntries(args.map((a) => [a, null]));
    await mustRefuse(
      `anon cannot call ${fn}`,
      () => asAnon(`/rest/v1/rpc/${fn}`, 'POST', params),
      'permission denied',
    );
  }

  // ---- 2. Signed-in student ------------------------------------------------------------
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
    console.log('skip  no attempt owned by another account to attack with');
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

  // ---- 3. Structure: no function added is executable by the public ----------------------
  const acl = await sql(`
    select p.proname as fn,
           coalesce(array_to_string(p.proacl,' '),'DEFAULT') as acl
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prosecdef
     order by 1`);
  if (!acl.ok) {
    record('function grants readable', false, acl.text.slice(0, 160));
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
    );
  }

  // ---- 4. The ledger still sums to every stored balance --------------------------------
  // A balance is a running total written by the ledger: the stored figure must equal the sum of its
  // events exactly. The daily allowance for days since the account was last opened is not in either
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
    record('ledger reconciles', false, ledger.text.slice(0, 200));
  } else {
    const row = (ledger.body || [])[0] || {};
    record(
      `ledger sums to the stored balance on every account (${row.accounts} accounts)`,
      Number(row.bad) === 0,
      `${row.bad} account(s) off, total difference ${row.worst}`,
    );
  }

  // ---- Result --------------------------------------------------------------------------
  const failed = results.filter((r) => !r.ok);
  console.log('');
  if (failed.length) {
    console.log(`REGRESSION: ${failed.length} of ${results.length} checks failed - ${failed[0].name}: ${failed[0].detail}`);
    process.exit(1);
  }
  console.log(`OK: all ${results.length} checks passed`);
}

main().catch((e) => {
  console.error(`PROBE CANNOT RUN: ${e && e.message ? e.message : e}`);
  process.exit(2);
});
