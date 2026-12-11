// DreamClose Stripe Webhook Verification + Atomic Deposit Recording Tests.
// Exercises POST /webhooks/stripe against the real Worker fetch handler + real
// SingleWriter Durable Object (backed by node:sqlite) and in-memory KV.
// Mandatory negative + positive gates:
//   1. Missing STRIPE_WEBHOOK_SECRET -> 503 (0 DO mutations)
//   2. Missing/malformed/forged Stripe-Signature -> 401 (0 DO mutations)
//   3. Stale timestamp (>300s old or >300s future) -> 401 (0 DO mutations)
//   4. Wrong currency (!= usd) -> 400 (0 DO mutations)
//   5. Wrong amount (!= deposit1Amount / deposit2Amount) -> 400 (0 DO mutations)
//   6. Valid checkout.session.completed -> 200 recording deposit atomically in SingleWriter DO,
//      verifiable chain, deterministic SHA-256 patch-receipt-compatible depositReceipt, and upsell pointer
//   7. Replayed event.id -> 409 (0 extra DO mutations, chain unchanged)

import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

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
const workerOut = path.join(tmpDir, 'dc-stripe-worker.mjs');
const coreOut = path.join(tmpDir, 'dc-stripe-core.mjs');
const masteryOut = path.join(tmpDir, 'dc-stripe-mastery.mjs');

const runEsbuild = (entry, out) =>
  execFileSync(ESBUILD, ['--bundle', path.join(serviceDir, entry), '--format=esm', `--outfile=${out}`], {
    stdio: 'pipe',
    shell: process.platform === 'win32' && ESBUILD.endsWith('.cmd'),
  });

runEsbuild('src/index.ts', workerOut);
runEsbuild('src/core.ts', coreOut);
runEsbuild('src/mastery.ts', masteryOut);

const mod = await import(pathToFileURL(workerOut).href);
const worker = mod.default;
const { SingleWriter } = mod;
const core = await import(pathToFileURL(coreOut).href);
const mastery = await import(pathToFileURL(masteryOut).href);

class FakeKV {
  constructor() {
    this.store = new Map();
    this.putCount = 0;
  }
  async get(key) {
    return this.store.has(key) ? this.store.get(key) : null;
  }
  async put(key, value) {
    this.putCount++;
    this.store.set(key, value);
  }
  async delete(key) {
    this.store.delete(key);
  }
  async list({ prefix = '' } = {}) {
    const keys = [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
    return { keys, list_complete: true, cursor: '' };
  }
}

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
          if (rows.length !== 1) throw new Error(`Expected 1 row, got ${rows.length}`);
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

class CountingSingleWriterNamespace {
  constructor(kv) {
    this.kv = kv;
    this.instances = new Map();
    this.commitCountByName = new Map();
  }
  idFromName(name) {
    return { name };
  }
  totalCommits(prefix = '') {
    let n = 0;
    for (const [k, v] of this.commitCountByName.entries()) {
      if (!prefix || k.startsWith(prefix)) n += v;
    }
    return n;
  }
  get(id) {
    if (!this.instances.has(id.name)) {
      this.instances.set(id.name, new SingleWriter(new FakeDOState(), { KV: this.kv }));
    }
    const inst = this.instances.get(id.name);
    return {
      fetch: async (url, init) => {
        const res = await inst.fetch(new Request(url, init));
        if (String(url).includes('/commit') && res.status === 200) {
          this.commitCountByName.set(id.name, (this.commitCountByName.get(id.name) || 0) + 1);
        }
        return res;
      },
    };
  }
}

const API_KEY = 'test-stripe-inbound-key';
const WEBHOOK_SECRET = 'whsec_test_dreamclose_rank1_0123456789abcdef';
let ipCounter = 1;
const nextIp = () => `10.42.0.${ipCounter++}`;

async function signStripeBody(secret, rawBody, timestampSec = Math.floor(Date.now() / 1000)) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestampSec}.${rawBody}`));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `t=${timestampSec},v1=${hex}`;
}

function makeEnv(overrides = {}) {
  const kv = new FakeKV();
  const sw = new CountingSingleWriterNamespace(kv);
  return {
    KV: kv,
    SINGLE_WRITER: sw,
    INBOUND_API_KEY: API_KEY,
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ...overrides,
  };
}

async function setupOpenClose(env, { price = 1000, deposit1Amount = 500, deposit2Amount = 500 } = {}) {
  const answers = mastery.SCENARIOS.map((s) => ({ scenarioId: s.id, answer: s.correctIndex }));
  const evalRes = await worker.fetch(
    new Request('https://dreamclose.test/mastery/evaluate', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${API_KEY}`,
        'cf-connecting-ip': nextIp(),
      },
      body: JSON.stringify({ answers }),
    }),
    env,
  );
  assert.equal(evalRes.status, 200);

  const createRes = await worker.fetch(
    new Request('https://dreamclose.test/closes', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${API_KEY}`,
        'cf-connecting-ip': nextIp(),
      },
      body: JSON.stringify({
        seller: { name: 'DreamNet / Brandon' },
        buyer: { name: 'Acme Test Buyer' },
        scope: 'Rank #1 Stripe Webhook Verification Test',
        price,
        deposit1Amount,
        deposit2Amount,
      }),
    }),
    env,
  );
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  return created.id;
}

function makeCheckoutEvent({ eventId, closeId, which, amountTotalCents, currency = 'usd', sessionId = 'cs_test_12345', paymentStatus = 'paid' }) {
  return JSON.stringify({
    id: eventId,
    object: 'event',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId,
        object: 'checkout.session',
        amount_total: amountTotalCents,
        currency,
        payment_status: paymentStatus,
        metadata: {
          closeId,
          which: String(which),
        },
      },
    },
  });
}

async function postStripeWebhook(env, rawBody, signatureHeader) {
  const headers = {
    'content-type': 'application/json',
    'cf-connecting-ip': nextIp(),
  };
  if (signatureHeader !== undefined) headers['Stripe-Signature'] = signatureHeader;
  const res = await worker.fetch(
    new Request('https://dreamclose.test/webhooks/stripe', {
      method: 'POST',
      headers,
      body: rawBody,
    }),
    env,
  );
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

test('negative: missing STRIPE_WEBHOOK_SECRET fails closed with 503 and 0 DO mutations', async () => {
  const env = makeEnv({ STRIPE_WEBHOOK_SECRET: undefined });
  const closeId = await setupOpenClose(env);
  const commitsBefore = env.SINGLE_WRITER.totalCommits();

  const rawBody = makeCheckoutEvent({ eventId: 'evt_no_secret_001', closeId, which: 1, amountTotalCents: 50000 });
  const sig = await signStripeBody(WEBHOOK_SECRET, rawBody);
  const res = await postStripeWebhook(env, rawBody, sig);

  assert.equal(res.status, 503);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error, 'stripe-webhook-not-configured');
  assert.equal(env.SINGLE_WRITER.totalCommits(), commitsBefore, '503 must perform 0 DO commits');
});

test('negative: forged or missing Stripe-Signature fails closed with 401 and 0 DO mutations', async () => {
  const env = makeEnv();
  const closeId = await setupOpenClose(env);
  const commitsBefore = env.SINGLE_WRITER.totalCommits();

  const rawBody = makeCheckoutEvent({ eventId: 'evt_forged_001', closeId, which: 1, amountTotalCents: 50000 });
  const forgedSig = await signStripeBody('whsec_wrong_secret_attacker', rawBody);
  const forgedRes = await postStripeWebhook(env, rawBody, forgedSig);
  assert.equal(forgedRes.status, 401);
  assert.equal(forgedRes.body.error, 'invalid-stripe-signature');

  const missingRes = await postStripeWebhook(env, rawBody, undefined);
  assert.equal(missingRes.status, 401);
  assert.equal(missingRes.body.error, 'invalid-stripe-signature');

  assert.equal(env.SINGLE_WRITER.totalCommits(), commitsBefore, '401 must perform 0 DO commits');
});

test('negative: stale Stripe-Signature timestamp (>300s) fails closed with 401 and 0 DO mutations', async () => {
  const env = makeEnv();
  const closeId = await setupOpenClose(env);
  const commitsBefore = env.SINGLE_WRITER.totalCommits();

  const rawBody = makeCheckoutEvent({ eventId: 'evt_stale_001', closeId, which: 1, amountTotalCents: 50000 });
  const staleTs = Math.floor(Date.now() / 1000) - 301;
  const staleSig = await signStripeBody(WEBHOOK_SECRET, rawBody, staleTs);
  const res = await postStripeWebhook(env, rawBody, staleSig);

  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'stripe-signature-expired');
  assert.equal(env.SINGLE_WRITER.totalCommits(), commitsBefore, 'stale 401 must perform 0 DO commits');
});

test('negative: wrong amount or wrong currency returns 400 with 0 DO mutations', async () => {
  const env = makeEnv();
  const closeId = await setupOpenClose(env, { price: 1000, deposit1Amount: 500, deposit2Amount: 500 });
  const commitsBefore = env.SINGLE_WRITER.totalCommits();
  const kvPutsBefore = env.KV.putCount;

  // Wrong amount: $499.00 instead of $500.00
  const badAmtBody = makeCheckoutEvent({ eventId: 'evt_bad_amt_001', closeId, which: 1, amountTotalCents: 49900, currency: 'usd' });
  const badAmtSig = await signStripeBody(WEBHOOK_SECRET, badAmtBody);
  const badAmtRes = await postStripeWebhook(env, badAmtBody, badAmtSig);
  assert.equal(badAmtRes.status, 400);
  assert.equal(badAmtRes.body.error, 'amount-mismatch');

  // Wrong currency: EUR instead of USD
  const badCurBody = makeCheckoutEvent({ eventId: 'evt_bad_cur_001', closeId, which: 1, amountTotalCents: 50000, currency: 'eur' });
  const badCurSig = await signStripeBody(WEBHOOK_SECRET, badCurBody);
  const badCurRes = await postStripeWebhook(env, badCurBody, badCurSig);
  assert.equal(badCurRes.status, 400);
  assert.equal(badCurRes.body.error, 'currency-mismatch');

  assert.equal(env.SINGLE_WRITER.totalCommits(), commitsBefore, '400 amount/currency mismatch must perform 0 DO commits');
  assert.equal(env.KV.putCount, kvPutsBefore, '400 amount/currency mismatch must perform 0 KV puts');
});

test('positive + replay negative: valid checkout.session.completed records deposit atomically with patch-receipt & upsell, and replayed event.id returns 409 with 0 extra mutations', async () => {
  const env = makeEnv();
  const closeId = await setupOpenClose(env, { price: 1000, deposit1Amount: 500, deposit2Amount: 500 });

  const rawBody = makeCheckoutEvent({
    eventId: 'evt_valid_dep1_001',
    closeId,
    which: 1,
    amountTotalCents: 50000,
    currency: 'usd',
    sessionId: 'cs_live_test_dep1_001',
  });
  const sig = await signStripeBody(WEBHOOK_SECRET, rawBody);
  const okRes = await postStripeWebhook(env, rawBody, sig);

  assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
  assert.equal(okRes.body.ok, true);
  assert.equal(okRes.body.eventId, 'evt_valid_dep1_001');
  assert.equal(okRes.body.closeId, closeId);
  assert.equal(okRes.body.which, 1);
  assert.equal(okRes.body.amount, 500);
  assert.equal(okRes.body.close.deposits['1'].amount, 500);
  assert.equal(okRes.body.close.deposits['1'].reference, 'evt_valid_dep1_001');

  // Verify deterministic SHA-256 patch-receipt-compatible depositReceipt
  const dr = okRes.body.depositReceipt;
  assert.equal(dr.schema, 'patch-receipt.deposit.v1');
  assert.equal(dr.compatible_with, 'patch-receipt.v1');
  assert.equal(dr.status, 'issued');
  assert.equal(dr.signed, false);
  assert.equal(dr.signature, null);
  assert.equal(dr.close_id, closeId);
  assert.equal(dr.stripe_event_id, 'evt_valid_dep1_001');
  assert.equal(dr.envelope_digest, okRes.body.receipt.envelopeDigest);
  const { receipt_id: claimedId, signature: _sig, ...receiptBody } = dr;
  void _sig;
  const recomputedReceiptId = await core.sha256Hex(core.canonicalize(receiptBody));
  assert.equal(claimedId, recomputedReceiptId, 'depositReceipt.receipt_id must match patch-receipt canonical SHA-256 rule');

  // Verify post-purchase upsell pointer
  assert.ok(okRes.body.upsell);
  assert.equal(okRes.body.upsell.id, 'shovel-skills-pack-v1');
  assert.equal(okRes.body.upsell.url, 'https://github.com/BrandonDucar/dreamnet-shovel-skills/releases/tag/v1.0.0');

  // Verify close chain passes full /verify
  const verifyRes = await worker.fetch(
    new Request(`https://dreamclose.test/closes/${closeId}/verify`, {
      headers: { 'cf-connecting-ip': nextIp() },
    }),
    env,
  );
  const verifyBody = await verifyRes.json();
  assert.equal(verifyBody.verified, true, JSON.stringify(verifyBody.checks));
  assert.equal(verifyBody.chainLength, 2);

  // Replay exact same event.id -> 409 with 0 extra DO commits or KV puts!
  const commitsAfterFirst = env.SINGLE_WRITER.totalCommits();
  const kvPutsAfterFirst = env.KV.putCount;
  const replayRes = await postStripeWebhook(env, rawBody, sig);
  assert.equal(replayRes.status, 409);
  assert.equal(replayRes.body.ok, false);
  assert.equal(replayRes.body.error, 'stripe-event-replayed');
  assert.equal(env.SINGLE_WRITER.totalCommits(), commitsAfterFirst, 'replayed event.id must perform 0 extra DO commits');
  assert.equal(env.KV.putCount, kvPutsAfterFirst, 'replayed event.id must perform 0 extra KV puts');

  // Verify /health exposes stripeWebhookConfigured: true
  const healthRes = await worker.fetch(
    new Request('https://dreamclose.test/health', { headers: { 'cf-connecting-ip': nextIp() } }),
    env,
  );
  const healthBody = await healthRes.json();
  assert.equal(healthBody.stripeWebhookConfigured, true);
});
