// DreamClose Leg F tests — inbound auth + rate limiting + Twilio webhook
// signature validation. Run with `npm test` (test.mjs + node --test).
// Bundles src/index.ts with esbuild and drives the real Worker fetch
// handler against an in-memory KV shim. No network, no secrets: fetch to
// the Twilio caller worker is stubbed.
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceDir = path.resolve(__dirname, '..');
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
const workerOut = path.join(tmpDir, 'dc-auth-worker.mjs');
const masteryOut = path.join(tmpDir, 'dc-auth-mastery.mjs');

execFileSync(ESBUILD, ['--bundle', path.join(serviceDir, 'src', 'index.ts'), '--format=esm', `--outfile=${workerOut}`], { stdio: 'pipe', shell: process.platform === 'win32' && ESBUILD.endsWith('.cmd') });
execFileSync(ESBUILD, ['--bundle', path.join(serviceDir, 'src', 'mastery.ts'), '--format=esm', `--outfile=${masteryOut}`], { stdio: 'pipe', shell: process.platform === 'win32' && ESBUILD.endsWith('.cmd') });

const worker = (await import(pathToFileURL(workerOut).href)).default;
const mastery = await import(pathToFileURL(masteryOut).href);

class FakeKV {
  constructor() {
    this.store = new Map();
  }
  async get(key) {
    const v = this.store.get(key);
    return v === undefined ? null : v;
  }
  async put(key, value) {
    this.store.set(key, value);
  }
  async delete(key) {
    this.store.delete(key);
  }
  async list({ prefix = '', cursor } = {}) {
    const keys = [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
    return { keys, list_complete: true, cursor: '' };
  }
}

const KEY = 'test-inbound-key-123';
const CALLER_KEY = 'test-caller-key';
const IP = (n) => `10.2.0.${n}`;

function makeEnv() {
  return { KV: new FakeKV(), TWILIO_CALLER_KEY: CALLER_KEY, INBOUND_API_KEY: KEY };
}

async function call(env, path, opts = {}) {
  const res = await worker.fetch(
    new Request(`https://dreamclose.test${path}`, {
      method: opts.method ?? 'GET',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': opts.ip ?? IP(1),
        ...(opts.auth === false ? {} : { Authorization: `Bearer ${KEY}` }),
        ...(opts.headers ?? {}),
      },
      body: opts.body !== undefined ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)) : undefined,
    }),
    env,
  );
  const text = await res.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body, text };
}

// The caller-worker stub: /twilio/validate answers from a flag, /call
// answers a queued call. Anything else throws (no live network in tests).
let validateValid = true;
const realFetch = globalThis.fetch;
function installFetchStub() {
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/twilio/validate')) {
      return new Response(JSON.stringify({ ok: true, valid: validateValid }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.endsWith('/call')) {
      const body = JSON.parse(init?.body ?? '{}');
      return new Response(JSON.stringify({ ok: true, sid: 'CAtest00000000000000000000000000', status: 'queued', to: body.to }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected live fetch in test: ${u}`);
  };
}
function uninstallFetchStub() {
  globalThis.fetch = realFetch;
}

async function passMastery(env, ip) {
  const answers = mastery.SCENARIOS.map((s) => ({ scenarioId: s.id, answer: s.correctIndex }));
  const r = await call(env, '/mastery/evaluate', { method: 'POST', body: { answers }, ip });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.passed, true);
}

async function makeClose(env, ip) {
  const r = await call(env, '/closes', {
    method: 'POST',
    ip,
    body: {
      seller: { name: 'DreamNet / Brandon' },
      buyer: { name: 'Buyer', contact: '+15610000001' },
      scope: 'Website build',
      price: 1000,
      deposit1Amount: 500,
      deposit2Amount: 500,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id;
}

test('handoff receiver requires the key (merge leg): 401 without, 200 + receipt with, 503 when unset', async () => {
  const env = makeEnv();
  const body = {
    handoffVersion: 'dreamconnect.handoff.v1',
    target: 'dreamclose',
    introId: 'test-intro-merge-001',
    introHeadDigest: 'a'.repeat(64),
    agent: { id: 'a1', name: 'Test Agent', offers: ['websites'] },
    user: { id: 'u1', name: 'Test User', needKeywords: ['website'] },
    scores: { preFilter: 0.9, judgeAgent: 0.9, judgeUser: 0.9 },
  };
  const noKey = await call(env, '/handoff', { method: 'POST', auth: false, ip: IP(2), body });
  assert.equal(noKey.status, 401, 'unauthenticated handoff must be rejected');
  const withKey = await call(env, '/handoff', { method: 'POST', ip: IP(2), body });
  assert.equal(withKey.status, 200, JSON.stringify(withKey.body));
  assert.match(withKey.body.receiptDigest, /^[a-f0-9]{64}$/, 'handoff must return a receipt digest');
  assert.equal(withKey.body.closeId, 'c-handoff-test-intro-merge-001', 'handoff seeds a deterministic close');
  const unset = makeEnv();
  delete unset.INBOUND_API_KEY;
  const noSecret = await call(unset, '/handoff', { method: 'POST', ip: IP(2), body: { ...body, introId: 'test-intro-merge-002' } });
  assert.equal(noSecret.status, 503, 'unset secret must fail closed on the handoff route too');
});

test('unauthenticated /voice/call naming an arbitrary number is rejected (401)', async () => {
  const env = makeEnv();
  const r = await call(env, '/voice/call', {
    method: 'POST',
    auth: false,
    ip: IP(2),
    body: { to: '+15551234567', message: 'attacker call', closeId: 'whatever' },
  });
  assert.equal(r.status, 401, 'unauthenticated voice call must be rejected');
});

test('mutations require the key: create 401 without, 409 mastery-required with', async () => {
  const env = makeEnv();
  const noKey = await call(env, '/closes', {
    method: 'POST',
    auth: false,
    ip: IP(3),
    body: { seller: { name: 'S' }, buyer: { name: 'B' }, scope: 'x', price: 100 },
  });
  assert.equal(noKey.status, 401);
  const withKey = await call(env, '/closes', {
    method: 'POST',
    ip: IP(3),
    body: { seller: { name: 'S' }, buyer: { name: 'B' }, scope: 'x', price: 100 },
  });
  assert.equal(withKey.status, 409, 'authenticated create reaches the mastery gate');
  assert.match(withKey.body.error, /mastery-required/);
});

test('auth fails closed when the secret is unset: 503, not open', async () => {
  const env = makeEnv();
  delete env.INBOUND_API_KEY;
  const r = await call(env, '/closes', {
    method: 'POST',
    ip: IP(4),
    body: { seller: { name: 'S' }, buyer: { name: 'B' }, scope: 'x', price: 100 },
  });
  assert.equal(r.status, 503, 'unset secret must fail closed');
});

test('close reads are gated; public view strips contacts to hasContact, verify stays public', async () => {
  const env = makeEnv();
  await passMastery(env, IP(5));
  const id = await makeClose(env, IP(5));
  const noKey = await call(env, `/closes/${id}`, { auth: false, ip: IP(5) });
  assert.equal(noKey.status, 401, 'close read must need the key');
  const ok = await call(env, `/closes/${id}`, { ip: IP(5) });
  assert.equal(ok.status, 200);
  // The public view serves hasContact booleans, never the phone itself —
  // DreamTerms shape. makeClose creates a buyer WITH a contact and a
  // seller WITHOUT one.
  assert.deepEqual(ok.body.close.seller, { name: 'DreamNet / Brandon', hasContact: false });
  assert.deepEqual(ok.body.close.buyer, { name: 'Buyer', hasContact: true });
  assert.equal(JSON.stringify(ok.body).includes('+15610000001'), false, 'buyer phone must not appear anywhere in the public view');
  const verify = await call(env, `/closes/${id}/verify`, { auth: false, ip: IP(5) });
  assert.equal(verify.status, 200, 'verify returns checks only and stays public');
});

test('create response strips contacts from the view AND the receipt envelope', async () => {
  const env = makeEnv();
  await passMastery(env, IP(5));
  const r = await call(env, '/closes', {
    method: 'POST',
    ip: IP(5),
    body: {
      seller: { name: 'Seller Co', contact: '+15610000002' },
      buyer: { name: 'Buyer', contact: '+15610000001' },
      scope: 'Website build',
      price: 1000,
      deposit1Amount: 500,
      deposit2Amount: 500,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(r.body.close.seller, { name: 'Seller Co', hasContact: true });
  assert.deepEqual(r.body.close.buyer, { name: 'Buyer', hasContact: true });
  // The close.created receipt is served in the same response: its input
  // must carry hasContact booleans, never the phones.
  const input = r.body.receipt.payload.input;
  assert.deepEqual(input.seller, { name: 'Seller Co', hasContact: true });
  assert.deepEqual(input.buyer, { name: 'Buyer', hasContact: true });
  assert.equal(JSON.stringify(r.body).includes('+15610000001'), false, 'buyer phone must not appear anywhere in the create response');
  assert.equal(JSON.stringify(r.body).includes('+15610000002'), false, 'seller phone must not appear anywhere in the create response');
  // Stored state keeps the real contacts server-side (voice/call needs them).
  const read = await call(env, `/closes/${r.body.id}`, { ip: IP(5) });
  assert.equal(read.status, 200);
  assert.equal(JSON.stringify(read.body).includes('+15610000001'), false);
});

test('authenticated voice call works end to end (mastery -> create -> call)', async () => {
  const env = makeEnv();
  installFetchStub();
  try {
    await passMastery(env, IP(6));
    const id = await makeClose(env, IP(6));
    const stranger = await call(env, '/voice/call', {
      method: 'POST',
      ip: IP(6),
      body: { to: '+15551234567', message: 'hi', closeId: id },
    });
    assert.equal(stranger.status, 403, 'non-party recipient must stay refused');
    const ok = await call(env, '/voice/call', {
      method: 'POST',
      ip: IP(6),
      body: { to: '+15610000001', message: 'Hello, this is DreamClose with an update on your close.', closeId: id },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.sid, 'CAtest00000000000000000000000000');
  } finally {
    uninstallFetchStub();
  }
});

test('voice rate limit: 6th call in a minute is 429', async () => {
  const env = makeEnv();
  installFetchStub();
  try {
    await passMastery(env, IP(7));
    const id = await makeClose(env, IP(7));
    let last = 0;
    for (let i = 0; i < 6; i++) {
      const r = await call(env, '/voice/call', {
        method: 'POST',
        ip: IP(7),
        body: { to: '+15610000001', message: `call ${i}`, closeId: id },
      });
      last = r.status;
    }
    assert.equal(last, 429, '6th voice call in a minute must be rate-limited');
  } finally {
    uninstallFetchStub();
  }
});

test('voice inbound webhook: valid Twilio signature -> TwiML; bad/missing -> 403', async () => {
  const env = makeEnv();
  installFetchStub();
  try {
    const form = (sig) =>
      new Request('https://dreamclose.test/voice/inbound', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': IP(8), ...(sig ? { 'X-Twilio-Signature': sig } : {}) },
        body: new URLSearchParams({ From: '+15613378933', To: '+15617656601', CallSid: 'CA1' }),
      });
    validateValid = true;
    let r = await worker.fetch(form('dummysig=='), env);
    assert.equal(r.status, 200, 'valid signature must answer TwiML');
    assert.match(await r.text(), /DreamClose/);
    validateValid = false;
    r = await worker.fetch(form('dummysig=='), env);
    assert.equal(r.status, 403, 'invalid signature must be rejected');
    r = await worker.fetch(form(null), env);
    assert.equal(r.status, 403, 'missing signature must be rejected');
  } finally {
    uninstallFetchStub();
  }
});

test('health stays public and reports authConfigured', async () => {
  const env = makeEnv();
  const h = await call(env, '/health', { auth: false, ip: IP(9) });
  assert.equal(h.status, 200);
  assert.equal(h.body.authConfigured, true);
});

test('POST /handoff requires auth, rejects bad target/version, stays idempotent on replay, and 409s on moved headDigest', async () => {
  const env = makeEnv();
  const payload = {
    product: 'dreamconnect',
    handoffVersion: 'dreamconnect.handoff.v1',
    target: 'dreamclose',
    introId: 'intro-handoff-test-1',
    introHeadDigest: 'a'.repeat(64),
    agent: { id: 'ag-1', name: 'Auditor', offers: ['receipts'], priceMin: 500, priceModel: 'fixed' },
    user: { id: 'us-1', name: 'Dana', needKeywords: ['audit'], budgetMin: 500, budgetMax: 1000 },
    scores: { preFilter: 0.9, judgeAgent: 85, judgeUser: 88 },
  };
  const unauth = await call(env, '/handoff', { method: 'POST', auth: false, ip: IP(10), body: payload });
  assert.equal(unauth.status, 401);
  const badTarget = await call(env, '/handoff', { method: 'POST', ip: IP(10), body: { ...payload, target: 'dreamterms' } });
  assert.equal(badTarget.status, 400);
  const badVer = await call(env, '/handoff', { method: 'POST', ip: IP(10), body: { ...payload, handoffVersion: 'bad.v0' } });
  assert.equal(badVer.status, 400);
  const first = await call(env, '/handoff', { method: 'POST', ip: IP(10), body: payload });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.closeId, 'c-handoff-intro-handoff-test-1');
  const dup = await call(env, '/handoff', { method: 'POST', ip: IP(10), body: payload });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true);
  const moved = await call(env, '/handoff', { method: 'POST', ip: IP(10), body: { ...payload, introHeadDigest: 'b'.repeat(64) } });
  assert.equal(moved.status, 409);
});
