// DreamClose single-writer (Leg E, P1) race tests.
// Drives the REAL worker fetch handler against an eventually-consistent KV
// shim (LaggyKV: writes become visible only after `lagMs`, reproducing the
// ~85 s Cloudflare KV propagation lag at small scale) and the REAL
// SingleWriter Durable Object class (backed by node:sqlite via a minimal
// DurableObjectState shim).
//
// Run: node test/single-writer.test.mjs [service-dir]
//   service-dir defaults to this repo. Point it at a pre-change copy to
//   reproduce the race (BEFORE): the rapid-sequential test FAILS there —
//   deposit_1 and build return ok:true but are silently overwritten
//   (audit §3 proof 2).
// No network, no secrets. Protected routes use a test-only bearer key.

import { execFileSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceDir = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '..');
const binName = process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild';
const ESBUILD =
  process.env.ESBUILD ||
  [
    path.join(serviceDir, 'node_modules', '.bin', binName),
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules', 'wrangler', 'node_modules', '.bin', binName) : '',
    '/home/hatch/workspace/dreamnet/cf-unused/node_modules/.bin/esbuild',
  ].find((p) => p && fs.existsSync(p)) ||
  'esbuild';
const tmpDir = os.tmpdir();
const BUNDLE = path.join(tmpDir, 'dc-single-writer-test.mjs');
const MASTERY_BUNDLE = path.join(tmpDir, 'dc-mastery-bundle.mjs');
const LAG_MS = 4000; // record-key lag; envelope keys propagate in 500 ms (see LaggyKV)
const TEST_KEY = 'test-key-123';

execFileSync(ESBUILD, ['--bundle', path.join(serviceDir, 'src', 'index.ts'), '--format=esm', `--outfile=${BUNDLE}`], { stdio: 'pipe', shell: process.platform === 'win32' && ESBUILD.endsWith('.cmd') });
const mod = await import(pathToFileURL(BUNDLE).href);
const worker = mod.default;
const { SingleWriter } = mod;
const HAS_DO = typeof SingleWriter === 'function';
console.log(`service dir: ${serviceDir} — SingleWriter ${HAS_DO ? 'present (P1 code)' : 'ABSENT (pre-P1 code)'}`);

// --- Eventually-consistent KV shim ------------------------------------------
// A put is invisible to get/list until its lag has passed — the audit's KV
// behavior (measured ~85 s live; seconds here keep the test fast).
// Two lags, deliberately: envelope keys (`env:`) propagate FAST (500 ms)
// while record keys (`close:`, `mastery`) propagate SLOW (4 s). That split
// is what makes the race real: DreamClose's buildResponse waits (via
// loadEnvelopes) for the just-written envelope to become visible, so with
// a single uniform lag the response-time wait also lets the record state
// propagate and the next step loads fresh state — the race hides. In
// production the envelope and the record are different keys on different
// replicas, so the envelope wait does NOT imply the record is visible; the
// next step loads stale state and its save clobbers the previous write
// (audit §3 proof 2). The split lag models that faithfully.
class LaggyKV {
  constructor(lagMs, envLagMs = 500) {
    this.lagMs = lagMs;
    this.envLagMs = envLagMs;
    this.versions = new Map();
  }
  visible(key, now = Date.now()) {
    const vers = this.versions.get(key) ?? [];
    let v = null;
    for (const ver of vers) {
      if (ver.visibleAt <= now) v = ver.value;
      else break;
    }
    return v;
  }
  async get(key) {
    return this.visible(key);
  }
  async put(key, value) {
    const lag = key.startsWith('env:') ? this.envLagMs : this.lagMs;
    const vers = this.versions.get(key) ?? [];
    vers.push({ value, visibleAt: Date.now() + lag });
    this.versions.set(key, vers);
  }
  async delete(key) {
    this.versions.delete(key);
  }
  async list({ prefix = '', cursor } = {}) {
    const keys = [];
    for (const k of this.versions.keys()) {
      if (k.startsWith(prefix) && this.visible(k) !== null) keys.push({ name: k });
    }
    return { keys, list_complete: true, cursor: '' };
  }
}

// --- Minimal DurableObjectState shim over node:sqlite ------------------------
// Only the surface SingleWriter uses: storage.sql.exec with .toArray()/.one().
class FakeSql {
  constructor(db) {
    this.db = db;
  }
  exec(query, ...params) {
    const stmt = this.db.prepare(query);
    if (/^\s*SELECT/i.test(query)) {
      const rows = stmt.all(...params);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`Expected a single row, got ${rows.length}`);
          return rows[0];
        },
      };
    }
    stmt.run(...params);
    return { toArray: () => [], one: () => { throw new Error('No rows'); } };
  }
}

class FakeDOState {
  constructor() {
    this.storage = { sql: new FakeSql(new DatabaseSync(':memory:')) };
  }
}

// One real SingleWriter instance per DO id, exactly like the runtime.
class FakeSingleWriterNamespace {
  constructor(kv) {
    this.kv = kv;
    this.instances = new Map();
  }
  idFromName(name) {
    return { name };
  }
  get(id) {
    if (!this.instances.has(id.name)) {
      this.instances.set(id.name, new SingleWriter(new FakeDOState(), { KV: this.kv }));
    }
    const inst = this.instances.get(id.name);
    return { fetch: (url, init) => inst.fetch(new Request(url, init)) };
  }
}

function makeEnv() {
  const kv = new LaggyKV(LAG_MS);
  const env = { KV: kv, INBOUND_API_KEY: TEST_KEY, SINGLE_WRITER: null };
  env.SINGLE_WRITER = new FakeSingleWriterNamespace(kv);
  return env;
}

async function call(env, path, opts = {}) {
  const res = await worker.fetch(
    new Request(`https://dreamclose.test${path}`, {
      method: opts.method ?? 'GET',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${TEST_KEY}`, ...(opts.headers ?? {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    }),
    env,
  );
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}: ${e.message}`);
  }
}

// --- Full-flow setup: mastery -> create --------------------------------------
async function passMastery(env) {
  // Grade via the worker's own scenarios: the correct answer index is not
  // public, so answer from the bundled mastery module (test-only import).
  const bundle = MASTERY_BUNDLE;
  execFileSync(ESBUILD, ['--bundle', path.join(serviceDir, 'src', 'mastery.ts'), '--format=esm', `--outfile=${bundle}`], { stdio: 'pipe', shell: process.platform === 'win32' && ESBUILD.endsWith('.cmd') });
  const mastery = await import(pathToFileURL(bundle).href);
  const answers = mastery.SCENARIOS.map((s) => ({ scenarioId: s.id, answer: s.correctIndex }));
  const ev = await call(env, '/mastery/evaluate', { method: 'POST', body: { answers } });
  assert.equal(ev.status, 200, JSON.stringify(ev.body));
  assert.equal(ev.body.passed, true, JSON.stringify(ev.body));
  // Settle: let the evaluate's KV put propagate, so the pre-P1 (BEFORE) run
  // reaches the create stage instead of failing the mastery gate on a
  // stale read. The P1 code does not need this (DO-backed reads are fresh),
  // but the wait is harmless there and keeps before/after comparable.
  await sleep(LAG_MS + 200);
}

async function createClose(env) {
  const c = await call(env, '/closes', {
    method: 'POST',
    body: { seller: { name: 'DreamNet' }, buyer: { name: 'Buyer Co' }, scope: 'website build', price: 1000 },
  });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  // Settle after create (same reason as in passMastery): the pre-P1 run
  // reads the new close from KV, which lags the create's put.
  await sleep(LAG_MS + 200);
  return c.body.id;
}

// --- The race tests -----------------------------------------------------------

await check('P1: rapid sequential writes lose none (audit §3 proof 2)', async () => {
  const env = makeEnv();
  await passMastery(env);
  const id = await createClose(env);
  // No settling waits between steps — the audit's loss happened at ~5-10 s
  // spacing; here the steps fire back-to-back inside the lag window.
  // Terms + scope_signed have no precondition reload, so on pre-P1 code
  // they load stale state and clobber the deposit; the build step then
  // clobbers the deposit_1 step the same way.
  const d1 = await call(env, `/closes/${id}/deposits`, { method: 'POST', body: { which: 1, amount: 500 } });
  assert.equal(d1.status, 200, JSON.stringify(d1.body));
  const tm = await call(env, `/closes/${id}/terms`, { method: 'POST', body: { termSheetDigest: 'a'.repeat(64), source: 'dreamterms' } });
  assert.equal(tm.status, 200, JSON.stringify(tm.body));
  const s1 = await call(env, `/closes/${id}/checklist`, { method: 'POST', body: { step: 'scope_signed' } });
  assert.equal(s1.status, 200, JSON.stringify(s1.body));
  const s2 = await call(env, `/closes/${id}/checklist`, { method: 'POST', body: { step: 'deposit_1' } });
  assert.equal(s2.status, 200, JSON.stringify(s2.body));
  const s3 = await call(env, `/closes/${id}/checklist`, { method: 'POST', body: { step: 'build' } });
  assert.equal(s3.status, 200, JSON.stringify(s3.body));
  await sleep(LAG_MS + 200);
  const state = await call(env, `/closes/${id}`);
  assert.equal(state.status, 200, JSON.stringify(state.body));
  const close = state.body.close;
  assert.notEqual(close.deposits['1'], null, 'deposit 1 lost');
  assert.notEqual(close.termSheetDigest, null, 'terms lost');
  assert.notEqual(close.checklist.scope_signed, null, 'scope_signed lost');
  assert.notEqual(close.checklist.deposit_1, null, 'deposit_1 step lost');
  assert.notEqual(close.checklist.build, null, 'build step lost');
  const v = await call(env, `/closes/${id}/verify`);
  assert.equal(v.body.verified, true, JSON.stringify(v.body.checks.filter((c) => !c.ok)));
  assert.equal(v.body.chainLength, 6, `chainLength: ${v.body.chainLength}`);
});

await check('P1: concurrent deposit-2 + checklist step both land', async () => {
  const env = makeEnv();
  await passMastery(env);
  const id = await createClose(env);
  const d1 = await call(env, `/closes/${id}/deposits`, { method: 'POST', body: { which: 1, amount: 500 } });
  assert.equal(d1.status, 200, JSON.stringify(d1.body));
  await sleep(LAG_MS + 200);
  const [dep2, chk] = await Promise.all([
    call(env, `/closes/${id}/deposits`, { method: 'POST', body: { which: 2, amount: 500 } }),
    call(env, `/closes/${id}/checklist`, { method: 'POST', body: { step: 'scope_signed' } }),
  ]);
  assert.equal(dep2.status, 200, `deposit 2: ${JSON.stringify(dep2.body)}`);
  assert.equal(chk.status, 200, `scope_signed: ${JSON.stringify(chk.body)}`);
  await sleep(LAG_MS + 200);
  const state = await call(env, `/closes/${id}`);
  assert.notEqual(state.body.close.deposits['2'], null, 'deposit 2 lost');
  assert.notEqual(state.body.close.checklist.scope_signed, null, 'scope_signed lost');
});

await check('P1: concurrent mastery evaluations lose no attempts', async () => {
  const env = makeEnv();
  const mastery = await import(pathToFileURL(MASTERY_BUNDLE).href);
  const answers = mastery.SCENARIOS.map((s) => ({ scenarioId: s.id, answer: s.correctIndex }));
  const results = await Promise.all([
    call(env, '/mastery/evaluate', { method: 'POST', body: { answers } }),
    call(env, '/mastery/evaluate', { method: 'POST', body: { answers } }),
    call(env, '/mastery/evaluate', { method: 'POST', body: { answers } }),
  ]);
  for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
  await sleep(LAG_MS + 200);
  const m = await call(env, '/mastery');
  assert.equal(m.body.mastery.attempts, 3, `attempts lost: ${m.body.mastery.attempts}`);
});

await check('P1: concurrent seed-001 calls seed exactly once', async () => {
  const env = makeEnv();
  const [s1, s2] = await Promise.all([
    call(env, '/closes/seed-001', { method: 'POST' }),
    call(env, '/closes/seed-001', { method: 'POST' }),
  ]);
  assert.equal(s1.status, 200, JSON.stringify(s1.body));
  assert.equal(s2.status, 200, JSON.stringify(s2.body));
  const seeded = [s1.body.seeded, s2.body.seeded].filter(Boolean).length;
  assert.equal(seeded, 1, `seeded twice: ${JSON.stringify([s1.body.seeded, s2.body.seeded])}`);
  await sleep(LAG_MS + 200);
  const state = await call(env, '/closes/close-001');
  assert.equal(state.body.close.chain.length, 1, `seed chain: ${state.body.close.chain.length} envelopes`);
});

if (HAS_DO) {
  await check('P1: /handoff atomically seeds DO close so immediate terms/deposits/checklist succeed inside KV lag', async () => {
    const env = makeEnv();
    const ho = await call(env, '/handoff', {
      method: 'POST',
      body: {
        product: 'dreamconnect',
        handoffVersion: 'dreamconnect.handoff.v1',
        target: 'dreamclose',
        introId: 'lag-handoff-001',
        introHeadDigest: 'a'.repeat(64),
        agent: { id: 'ag-lag', name: 'Auditor', offers: ['receipts'], priceMin: 1000, priceModel: 'fixed' },
        user: { id: 'us-lag', name: 'Dana', needKeywords: ['audit'], budgetMin: 1000, budgetMax: 1500 },
        scores: { preFilter: 0.9, judgeAgent: 90, judgeUser: 90 },
      },
    });
    assert.equal(ho.status, 200, JSON.stringify(ho.body));
    const closeId = ho.body.closeId;
    assert.equal(closeId, 'c-handoff-lag-handoff-001');
    // Immediately hit terms + deposit 1 + checklist WITHOUT waiting LAG_MS!
    const tm = await call(env, `/closes/${closeId}/terms`, { method: 'POST', body: { termSheetDigest: 'b'.repeat(64), source: 'dreamterms' } });
    assert.equal(tm.status, 200, JSON.stringify(tm.body));
    const badDep = await call(env, `/closes/${closeId}/deposits`, { method: 'POST', body: { which: 1, amount: 123 } });
    assert.equal(badDep.status, 400, 'mismatched deposit split must fail 400');
    const badHandover = await call(env, `/closes/${closeId}/checklist`, { method: 'POST', body: { step: 'handover' } });
    assert.equal(badHandover.status, 409, 'out-of-order handover must fail 409');
    const d1 = await call(env, `/closes/${closeId}/deposits`, { method: 'POST', body: { which: 1, amount: 500 } });
    assert.equal(d1.status, 200, JSON.stringify(d1.body));
    const s1 = await call(env, `/closes/${closeId}/checklist`, { method: 'POST', body: { step: 'scope_signed' } });
    assert.equal(s1.status, 200, JSON.stringify(s1.body));
    const s2 = await call(env, `/closes/${closeId}/checklist`, { method: 'POST', body: { step: 'deposit_1' } });
    assert.equal(s2.status, 200, JSON.stringify(s2.body));
    await sleep(LAG_MS + 200);
    const v = await call(env, `/closes/${closeId}/verify`);
    assert.equal(v.body.verified, true, JSON.stringify(v.body.checks));
  });

  await check('P1: DO lock — second holder gets 423, then succeeds after release', async () => {
    const env = makeEnv();
    const stub = env.SINGLE_WRITER.get(env.SINGLE_WRITER.idFromName('close:test-lock'));
    const first = await stub.fetch('https://single-writer/lock', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'close:test-lock' }) });
    assert.equal(first.status, 200, 'first lock must grant');
    const firstBody = await first.json();
    const second = await stub.fetch('https://single-writer/lock', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'close:test-lock' }) });
    assert.equal(second.status, 423, 'second lock while held must 423');
    const commit = await stub.fetch('https://single-writer/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'close:test-lock', lease: firstBody.lease, value: '{"held":true}' }),
    });
    assert.equal(commit.status, 200, 'commit under the lease must land');
    const third = await stub.fetch('https://single-writer/lock', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'close:test-lock' }) });
    assert.equal(third.status, 200, 'lock after commit (lease cleared) must grant');
    const thirdBody = await third.json();
    assert.equal(thirdBody.value, '{"held":true}', 'committed value must be the authoritative state');
    const stale = await stub.fetch('https://single-writer/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'close:test-lock', lease: firstBody.lease, value: '{"held":false}' }),
    });
    assert.equal(stale.status, 409, 'commit with a dead lease must 409');
  });
} else {
  console.log('  SKIP DO lock unit test (no SingleWriter in this bundle — pre-P1 code)');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
