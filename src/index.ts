// DreamClose v0.1 — Cloudflare Worker.
// Live close pipeline with receipts: create, terms, deposits, checklist,
// verify, seed-001, mastery gate, Twilio voice.
// All state in KV. Envelopes under env:<digest>, close state under close:<id>.
// No external sends except the Twilio voice forward (opted-in recipients only).
// No real call to anyone but Brandon without his explicit go — product flows
// call only users who opted into the product.

import { createEnvelope, verifyChain, RECEIPT_VERSION, type Envelope, type ReceiptType, type Check } from './core';
import { authCheck, rateLimited, validateTwilioWebhook, type RateKind } from './auth';
import {
  buildPostPurchaseUpsell,
  createDepositPatchReceipt,
  verifyStripeWebhookSignature,
} from './stripe';
// Leg E (P1): strongly-consistent single writer — one Durable Object per
// record key. See src/single-writer.ts for the design (DO vs D1) and the
// audit §3 finding: the guard alone does NOT close the race (KV lag makes
// the re-read hit the same stale replica as the load), so mutations run
// under a DO lease and commit through the DO. guardSave stays as
// defense-in-depth only. With no SINGLE_WRITER binding the helpers degrade
// to the old KV-guard behavior (unit tests, local dev) — never in production.
import {
  SingleWriter,
  acquireRecord,
  commitRecord,
  readRecord,
  releaseRecord,
} from './single-writer';
export { SingleWriter };
import {
  PRINCIPLES,
  publicScenarios,
  gradeAnswers,
  PASS_THRESHOLD,
  TOTAL_SCENARIOS,
  type MasteryRecord,
  type MasteryLevel,
} from './mastery';

interface Env {
  KV: KVNamespace;
  TWILIO_CALLER_KEY?: string;
  // Leg F: shared inbound bearer secret (dashboard Worker secret, never in
  // code). Required on every protected route — fail closed when unset.
  INBOUND_API_KEY?: string;
  // Stripe webhook signing secret (`whsec_...`, set via `wrangler secret put`).
  // Required on POST /webhooks/stripe — fail closed 503 when unset.
  STRIPE_WEBHOOK_SECRET?: string;
  // Leg E (P1): Durable Object single writer — one DO per record key.
  // Optional in the type so unit tests / local dev without the binding run
  // in degraded KV-guard mode (see single-writer.ts); production ALWAYS
  // has it (wrangler.toml declares the binding).
  SINGLE_WRITER?: DurableObjectNamespace;
}

const BRANDON_NUMBER = '+15613378933';
const TWILIO_WORKER_URL = 'https://twilio.dreamnet.ink';
const ACTOR = { id: 'dreamclose', role: 'closer' };
const ARTIFACT_TYPE = 'dreamclose.close';

type ChecklistStep = 'scope_signed' | 'deposit_1' | 'build' | 'deposit_2' | 'handover';
const CHECKLIST_STEPS: ChecklistStep[] = ['scope_signed', 'deposit_1', 'build', 'deposit_2', 'handover'];

interface DepositRecord {
  amount: number;
  reference: string | null;
  digest: string;
  at: string;
}

interface CloseState {
  id: string;
  seller: { name: string; contact?: string };
  buyer: { name: string; contact?: string };
  scope: string;
  price: number;
  deposit1Amount: number;
  deposit2Amount: number;
  status: 'open' | 'hold' | 'complete';
  holdReason?: string;
  createdAt: string;
  headDigest: string | null;
  envelopes: string[];
  deposits: { '1': DepositRecord | null; '2': DepositRecord | null };
  checklist: Record<ChecklistStep, string | null>;
  termSheetDigest: string | null;
  termSheetSource: string | null;
  externalChainVerified: boolean;
  // Set only when the close was seeded by a DreamConnect handoff
  // (POST /handoff, FP-3): the intro it came from + its receipt digest.
  handoffIntroId: string | null;
  handoffDigest: string | null;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function err(error: string, status: number, extra?: Record<string, unknown>): Response {
  return json({ ok: false, error, ...extra }, status);
}

const HEX64 = /^[a-f0-9]{64}$/;
const E164 = /^\+\d{10,15}$/;

async function loadClose(env: Env, id: string): Promise<CloseState | null> {
  // Leg E (P1): DO-first, KV-fallback. The DO holds the authoritative
  // state once any mutation has committed through it; KV is the replica
  // (and the only copy for records created before the DO existed — the
  // first lock on a record seeds the DO from KV, so no migration).
  const v = await readRecord(env, `close:${id}`);
  if (v !== null) return JSON.parse(v) as CloseState;
  const raw = await env.KV.get(`close:${id}`);
  return raw ? (JSON.parse(raw) as CloseState) : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Cloudflare KV reads are eventually consistent across the edge: a write
// from one request may not be visible to the very next request. Measured
// live Dec 6: a deposit write took ~85s to become visible to a checklist
// call hitting a stale replica. The server therefore retries a failed
// precondition with backoff (~10s) before believing it; the residual lag
// is a retryable 409 — clients should retry the step.
const RETRY_DELAYS = [700, 700, 1500, 1500, 3000, 3000];

async function reloadCloseUntil(
  env: Env,
  id: string,
  ok: (s: CloseState) => boolean,
  delays: number[] = RETRY_DELAYS,
): Promise<CloseState | null> {
  let state = await loadClose(env, id);
  for (const d of delays) {
    if (!state || ok(state)) break;
    await sleep(d);
    const fresh = await loadClose(env, id);
    if (fresh) state = fresh;
  }
  return state;
}

async function saveClose(env: Env, state: CloseState): Promise<void> {
  await env.KV.put(`close:${state.id}`, JSON.stringify(state));
}

async function loadEnvelopes(env: Env, state: CloseState): Promise<Envelope[]> {
  const out: Envelope[] = [];
  let missing = [...state.envelopes];
  // Retry missing keys: KV propagation lag can hide just-written envelopes.
  for (let round = 0; round < RETRY_DELAYS.length + 1 && missing.length > 0; round++) {
    if (round > 0) await sleep(RETRY_DELAYS[round - 1]);
    const stillMissing: string[] = [];
    for (const d of missing) {
      const raw = await env.KV.get(`env:${d}`);
      if (raw) out.push(JSON.parse(raw) as Envelope);
      else stillMissing.push(d);
    }
    missing = stillMissing;
  }
  // Preserve chain order.
  const byDigest = new Map(out.map((e) => [e.envelopeDigest, e]));
  return state.envelopes.map((d) => byDigest.get(d)).filter((e): e is Envelope => e !== undefined);
}

async function appendEnvelope(
  env: Env,
  state: CloseState,
  host: string,
  receiptType: ReceiptType,
  input: unknown,
  output: unknown,
  payloadExtra?: Record<string, unknown>,
): Promise<Envelope> {
  const envlp = await createEnvelope({
    receiptType,
    input,
    output,
    parentDigest: state.headDigest,
    priorReceiptHash: state.headDigest,
    actor: ACTOR,
    artifactType: ARTIFACT_TYPE,
    payloadExtra,
    host,
  });
  await env.KV.put(`env:${envlp.envelopeDigest}`, JSON.stringify(envlp));
  state.envelopes.push(envlp.envelopeDigest);
  state.headDigest = envlp.envelopeDigest;
  return envlp;
}

async function getMastery(env: Env): Promise<MasteryRecord | null> {
  // Leg E (P1): DO-first, KV-fallback (same seeding rule as loadClose).
  const v = await readRecord(env, 'mastery');
  if (v !== null) return JSON.parse(v) as MasteryRecord;
  const raw = await env.KV.get('mastery');
  return raw ? (JSON.parse(raw) as MasteryRecord) : null;
}

// Same witness idea as guardSave, for the single `mastery` key (no chain
// head): the stored record's raw JSON is the witness. Save only if the
// stored JSON still equals what we read; if it already equals our record,
// our write landed; otherwise rebase and redo on the fresh record.
//
// Leg E (P1): defense-in-depth only — the guard's re-read hits the same
// stale KV replica as the load, so it cannot close the race (audit §3).
// Mutations run under a Durable Object lease; the guard's commit closure
// writes through the DO. With no SINGLE_WRITER binding the commit is a
// direct KV put (degraded mode — see single-writer.ts).
async function guardSaveMastery(
  env: Env,
  record: MasteryRecord,
  prevRaw: string | null,
  commit?: (raw: string) => Promise<boolean>,
): Promise<{ status: 'saved' | 'already' | 'rebase'; record?: MasteryRecord }> {
  const raw = await getMasteryRaw(env).then((r) => r.raw);
  if (raw === prevRaw) {
    const ok = commit ? await commit(JSON.stringify(record)) : await env.KV.put('mastery', JSON.stringify(record)).then(() => true);
    if (ok) return { status: 'saved' };
    return { status: 'rebase', record: (await getMasteryRaw(env)).record ?? undefined };
  }
  if (raw === JSON.stringify(record)) return { status: 'already', record: JSON.parse(raw) as MasteryRecord };
  return { status: 'rebase', record: raw ? (JSON.parse(raw) as MasteryRecord) : undefined };
}

async function getMasteryRaw(env: Env): Promise<{ raw: string | null; record: MasteryRecord | null }> {
  // Leg E (P1): DO-backed read — the re-read must see the authoritative
  // value, not a stale KV replica.
  const v = await readRecord(env, 'mastery');
  const raw = v !== null ? v : await env.KV.get('mastery');
  return { raw, record: raw ? (JSON.parse(raw) as MasteryRecord) : null };
}

// ---------------------------------------------------------------------------
// DreamConnect handoff (FP-3, 2026-12-06)
// POST /handoff accepts dreamconnect.handoff.v1 — the payload DreamConnect
// has sent since v0.1.0 to a receiver that did not exist (live 404s, still
// marked handed-off sender-side). Validation mirrors the sender's
// handoffPayload() shape (dreamconnect-v01/src/core.ts): public facts +
// scores only, never private positions or contacts. The handoff is recorded
// as a dreamclose.receipt.v1 envelope ('close.handoff_received', genesis of
// the new close's chain) AND seeds the close pipeline: the intro becomes an
// open close candidate (seller = agent, buyer = user, scope from the public
// facts), not a dead letter. Seeding deliberately bypasses the mastery gate
// — it is a system-seeded candidate, not a human-created close — and the
// close is marked by handoffIntroId/handoffDigest so its origin is visible.
// Price comes from agent.priceMin, else the user's budget; when neither
// exists the price is 0 with priceTbd: true (deposits cannot be recorded
// until a priced terms step lands — a follow-up, not papered over).
// Re-sending the same introId with the same introHeadDigest is idempotent.
// ---------------------------------------------------------------------------
const HANDOFF_VERSION = 'dreamconnect.handoff.v1';

interface HandoffPayload {
  product: string;
  handoffVersion: string;
  target: string;
  introId: string;
  introHeadDigest: string | null;
  agent: { id: string; name: string; offers: string[]; priceMin: number | null; priceModel: string | null };
  user: { id: string; name: string; needKeywords: string[]; budgetMin: number | null; budgetMax: number | null };
  scores: { preFilter: number; judgeAgent: number; judgeUser: number };
}

interface HandoffRecord {
  introId: string;
  target: 'dreamclose';
  closeId: string;
  payload: HandoffPayload;
  receiptDigest: string;
  receivedAt: string;
}

const handoffKey = (introId: string) => `handoff:${introId}`;

function validateHandoffPayload(body: unknown): { ok: true; payload: HandoffPayload } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') return { ok: false, error: 'need a dreamconnect.handoff.v1 JSON body' };
  const b = body as Record<string, unknown>;
  if (b.handoffVersion !== HANDOFF_VERSION) return { ok: false, error: `handoffVersion must be ${HANDOFF_VERSION}` };
  if (b.target !== 'dreamclose') return { ok: false, error: 'target must be "dreamclose" for this service' };
  if (!b.introId || typeof b.introId !== 'string' || !b.introId.trim()) return { ok: false, error: 'introId is required' };
  if (!(b.introHeadDigest === null || (typeof b.introHeadDigest === 'string' && HEX64.test(b.introHeadDigest)))) {
    return { ok: false, error: 'introHeadDigest must be 64 lowercase hex or null' };
  }
  const agent = b.agent as Record<string, unknown> | undefined;
  const user = b.user as Record<string, unknown> | undefined;
  if (!agent || typeof agent.id !== 'string' || !agent.id.trim() || typeof agent.name !== 'string' || !agent.name.trim()) return { ok: false, error: 'agent { id, name } is required' };
  if (!user || typeof user.id !== 'string' || !user.id.trim() || typeof user.name !== 'string' || !user.name.trim()) return { ok: false, error: 'user { id, name } is required' };
  const scores = b.scores as Record<string, unknown> | undefined;
  const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
  if (!scores || !num(scores.preFilter) || !num(scores.judgeAgent) || !num(scores.judgeUser)) {
    return { ok: false, error: 'scores { preFilter, judgeAgent, judgeUser } must all be numbers' };
  }
  const strArr = (x: unknown) => x === undefined || (Array.isArray(x) && x.every((i) => typeof i === 'string'));
  const numOrNull = (x: unknown) => x === undefined || x === null || num(x);
  if (!strArr(agent.offers) || !strArr(user.needKeywords) || !numOrNull(agent.priceMin) || !numOrNull(user.budgetMin) || !numOrNull(user.budgetMax)) {
    return { ok: false, error: 'agent.offers / user.needKeywords must be string arrays; price/budget fields must be numbers or null' };
  }
  return {
    ok: true,
    payload: {
      product: typeof b.product === 'string' ? b.product : 'dreamconnect',
      handoffVersion: HANDOFF_VERSION,
      target: 'dreamclose',
      introId: b.introId as string,
      introHeadDigest: b.introHeadDigest as string | null,
      agent: {
        id: agent.id as string,
        name: agent.name as string,
        offers: (agent.offers as string[] | undefined) ?? [],
        priceMin: (agent.priceMin as number | null | undefined) ?? null,
        priceModel: (agent.priceModel as string | null | undefined) ?? null,
      },
      user: {
        id: user.id as string,
        name: user.name as string,
        needKeywords: (user.needKeywords as string[] | undefined) ?? [],
        budgetMin: (user.budgetMin as number | null | undefined) ?? null,
        budgetMax: (user.budgetMax as number | null | undefined) ?? null,
      },
      scores: {
        preFilter: scores.preFilter as number,
        judgeAgent: scores.judgeAgent as number,
        judgeUser: scores.judgeUser as number,
      },
    },
  };
}

async function getHandoff(env: Env, introId: string): Promise<HandoffRecord | null> {
  const v = await readRecord(env, handoffKey(introId));
  if (v !== null) return JSON.parse(v) as HandoffRecord;
  const raw = await env.KV.get(handoffKey(introId));
  return raw ? (JSON.parse(raw) as HandoffRecord) : null;
}

async function countCompletedCloses(env: Env): Promise<number> {
  let count = 0;
  let cursor: string | undefined;
  do {
    const page = await env.KV.list({ prefix: 'close:', cursor });
    for (const key of page.keys) {
      const raw = await env.KV.get(key.name);
      if (!raw) continue;
      const s = JSON.parse(raw) as CloseState;
      if (s.status === 'complete') count++;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return count;
}

function checklistMissing(state: CloseState, step: ChecklistStep): string[] {
  const missing: string[] = [];
  if (step === 'deposit_1' && state.deposits['1'] === null) missing.push('deposit 1 not recorded');
  if (step === 'deposit_2' && state.deposits['2'] === null) missing.push('deposit 2 not recorded');
  if (step === 'handover') {
    if (state.checklist.scope_signed === null) missing.push('scope_signed not done');
    if (state.checklist.deposit_1 === null) missing.push('deposit_1 not done');
    if (state.checklist.build === null) missing.push('build not done');
    if (state.checklist.deposit_2 === null) missing.push('deposit_2 not done');
    if (state.deposits['1'] === null) missing.push('deposit 1 not recorded');
    if (state.deposits['2'] === null) missing.push('deposit 2 not recorded');
  }
  return missing;
}

// Guarded save against KV lost updates.
//
// KV has no compare-and-swap: a handler that loads a stale close state and
// saves it blindly ERASES newer writes (observed live Dec 6: a scope_signed
// save clobbered a just-recorded deposit 1 — the deposit vanished from the
// chain). Every close mutation appends an envelope, so the chain head is a
// freshness witness: if the stored head still equals the parent our envelope
// was built on, nothing advanced and the save is safe. If the stored head
// already carries our envelope, our save already landed. Otherwise the
// chain advanced under us — do not save; the caller redoes the op on the
// fresh state (the orphaned envelope key stays in KV, unreferenced).
//
// Leg E (P1): defense-in-depth ONLY — the guard does NOT close the race.
// Its re-read hits the same stale KV replica as the load, so the witness
// check passes spuriously (audit §3: deposit_1 and build returned ok:true
// and were silently overwritten). Mutations run under a Durable Object
// lease (mutateClose); the guard's commit closure writes through the DO.
// With no SINGLE_WRITER binding the commit is a direct KV put (degraded).
async function guardSave(
  env: Env,
  state: CloseState,
  parentDigest: string | null,
  ourDigest: string,
  commit?: (state: CloseState) => Promise<boolean>,
): Promise<{ status: 'saved' | 'already' | 'rebase'; state?: CloseState }> {
  const fresh = await loadClose(env, state.id);
  if (!fresh) {
    const ok = commit ? await commit(state) : await saveClose(env, state).then(() => true);
    if (ok) return { status: 'saved' };
    return { status: 'rebase' };
  }
  if (fresh.envelopes.includes(ourDigest)) return { status: 'already', state: fresh };
  if (fresh.headDigest === parentDigest) {
    const ok = commit ? await commit(state) : await saveClose(env, state).then(() => true);
    if (ok) return { status: 'saved' };
    return { status: 'rebase', state: fresh };
  }
  return { status: 'rebase', state: fresh };
}

type OpResult =
  | { error: Response }
  | {
      state: CloseState;
      parentDigest: string | null;
      envlp: Envelope;
      buildResponse: (finalState: CloseState) => Promise<Response>;
      // Runs only after the guarded close save lands. A plain KV.put inside
      // the op fires before the guard decision — on a rebase the close save
      // is discarded but the put already happened. Anything that must only
      // happen when the close save lands belongs here.
      afterSave?: (finalState: CloseState) => Promise<void>;
    };

// Run a close mutation with a guarded save, redoing the op on fresh state
// when the chain advanced under us. Precondition errors (409/400) return
// as-is — only the save is retried.
//
// Leg E (P1): the mutation runs under the Durable Object single-writer
// lease for `close:<id>` (see src/single-writer.ts). The lock holder is
// the only writer for the record, so the state it seeded from the lock
// (DO value, or KV when the DO never held the record) cannot be clobbered
// by a concurrent mutation. The guard stays as defense-in-depth; a lock
// that cannot be acquired in 5 tries is a retryable 409. The lease is
// released in `finally` — including on rebase, so the next attempt
// re-acquires and re-seeds from the authoritative value.
async function mutateClose(
  env: Env,
  id: string,
  host: string,
  op: (state: CloseState, host: string) => Promise<OpResult>,
): Promise<Response> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const key = `close:${id}`;
    const lock = await acquireRecord(env, key);
    if (!lock) return err('close changed concurrently; retry the step', 409);
    try {
      const loaded = lock.value !== null ? (JSON.parse(lock.value) as CloseState) : await loadClose(env, id);
      if (!loaded) return err('close not found', 404);
      const out = await op(loaded, host);
      if ('error' in out) return out.error;
      const g = await guardSave(env, out.state, out.parentDigest, out.envlp.envelopeDigest, async (s) =>
        commitRecord(env, lock.stub, key, lock.lease, JSON.stringify(s)),
      );
      if (g.status === 'saved') {
        if (out.afterSave) await out.afterSave(out.state);
        return out.buildResponse(out.state);
      }
      if (g.status === 'already') return out.buildResponse(g.state!);
      // Rebase: loop and redo the op on the fresh state.
    } finally {
      await releaseRecord(env, lock.stub, key, lock.lease);
    }
  }
  return err('close changed concurrently; retry the step', 409);
}

function closePublicView(state: CloseState, chain: Envelope[]): Record<string, unknown> {
  // Contacts stay server-side (voice/call reads them from stored state):
  // the public view carries only whether a contact is on file — the
  // DreamTerms shape ({ name, hasContact }) — never the phone itself.
  return {
    ...state,
    seller: { name: state.seller.name, hasContact: !!state.seller.contact },
    buyer: { name: state.buyer.name, hasContact: !!state.buyer.contact },
    chain: chain.map((e) => ({
      digest: e.envelopeDigest,
      receiptType: e.receiptType,
      timestamp: e.timestamp,
      parentDigest: e.parentDigest,
    })),
  };
}

async function semanticChecks(env: Env, state: CloseState, chain: Envelope[]): Promise<Check[]> {
  const checks: Check[] = [];
  const byDigest = new Map(chain.map((e) => [e.envelopeDigest, e]));

  const handoverDone = state.checklist.handover !== null;
  const bothDeposits = state.deposits['1'] !== null && state.deposits['2'] !== null;
  checks.push({
    name: 'handover-never-without-both-deposits',
    ok: !handoverDone || bothDeposits,
    detail:
      !handoverDone
        ? 'no handover recorded — check not applicable'
        : bothDeposits
          ? 'handover recorded only after both deposits'
          : 'HANDOVER WITHOUT BOTH DEPOSITS',
  });

  const stepDigests = CHECKLIST_STEPS.map((s) => state.checklist[s]).filter((d): d is string => d !== null);
  const unresolved = stepDigests.filter((d) => !byDigest.has(d));
  checks.push({
    name: 'checklist-steps-resolve',
    ok: unresolved.length === 0,
    detail:
      unresolved.length === 0
        ? `${stepDigests.length} recorded checklist step(s) all resolve to envelopes`
        : `${unresolved.length} checklist step digest(s) do not resolve`,
  });

  const missing = state.envelopes.filter((d) => !byDigest.has(d));
  checks.push({
    name: 'state-envelopes-resolve',
    ok: missing.length === 0,
    detail: missing.length === 0 ? 'every envelope digest in state resolves' : `${missing.length} envelope digest(s) in state do not resolve`,
  });

  const d1 = state.deposits['1'];
  const d2 = state.deposits['2'];
  const amountsOk =
    (d1 === null || d1.amount === state.deposit1Amount) && (d2 === null || d2.amount === state.deposit2Amount);
  checks.push({
    name: 'deposit-amounts-match-split',
    ok: amountsOk,
    detail: amountsOk
      ? `recorded deposits match the configured split ($${state.deposit1Amount}/$${state.deposit2Amount})`
      : 'a recorded deposit amount does NOT match the configured split',
  });

  return checks;
}

const UI_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DreamClose v0.1</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:2rem auto;padding:0 1rem;line-height:1.5}
h1{font-size:1.4rem}section{border:1px solid #ccc;border-radius:8px;padding:1rem;margin:1rem 0}
label{display:block;margin:.4rem 0}input,textarea,select{width:100%;padding:.4rem;box-sizing:border-box}
button{padding:.5rem 1rem;margin-top:.5rem;cursor:pointer}pre{background:#f4f4f4;padding:.75rem;overflow:auto;white-space:pre-wrap}
.q{margin:.75rem 0}.q p{margin:.2rem 0}</style></head>
<body>
<h1>DreamClose v0.1 — Boardy opens, DreamClose closes, with receipts</h1>
<p>Close pipeline: mastery eval &rarr; create &rarr; terms &rarr; deposits &rarr; checklist &rarr; handover &rarr; verify. Every step receipted as a SHA-256 envelope. Unsigned v0.1 (Ed25519 signing is a later step).</p>
<p><label>Operator API key (INBOUND_API_KEY — required for evals, creates, terms, deposits, checklist and close reads; kept in this tab's session storage only) <input id="apiKey" type="password" placeholder="paste once per session"></label></p>

<section id="mastery"><h2>1. Mastery</h2>
<p id="mlevel">Loading mastery…</p>
<div id="mquiz"></div>
<button id="meval">Submit evaluation</button>
<pre id="mout"></pre></section>

<section><h2>2. Create a close</h2>
<p>Requires mastery level <b>qualified</b> or higher — do step 1 first.</p>
<label>Seller name <input id="seller" value="DreamNet / Brandon"></label>
<label>Buyer name <input id="buyer" placeholder="Buyer name"></label>
<label>Scope <textarea id="scope" rows="2"></textarea></label>
<label>Price <input id="price" type="number" value="1000"></label>
<label>Deposit 1 <input id="d1" type="number" value="500"></label>
<label>Deposit 2 <input id="d2" type="number" value="500"></label>
<button id="create">Create close</button>
<pre id="cout"></pre></section>

<section><h2>3. Terms / deposits / checklist</h2>
<label>Close ID <input id="cid" placeholder="close id from step 2"></label>
<label>Term sheet digest (64 hex) <input id="tsd" placeholder="DreamTerms term sheet digest"></label>
<button id="terms">Accept terms</button>
<label>Deposit which <select id="which"><option value="1">1</option><option value="2">2</option></select></label>
<label>Deposit amount <input id="damt" type="number" value="500"></label>
<label>Reference <input id="dref" placeholder="payment reference"></label>
<button id="deposit">Record deposit</button>
<label>Checklist step <select id="step"><option>scope_signed</option><option>deposit_1</option><option>build</option><option>deposit_2</option><option>handover</option></select></label>
<button id="check">Record checklist step</button>
<pre id="sout"></pre></section>

<section><h2>4. State &amp; verify</h2>
<button id="state">Get close state</button>
<button id="verify">Verify chain</button>
<pre id="vout"></pre></section>

<section><h2>5. Close #001 seed</h2>
<p>Seeds Brian Chobot / Navy Blue Pool Service as <b>HOLD</b> — the LLC is administratively dissolved (Sunbiz L12000102596, 09/23/2022). Not a live close. Idempotent.</p>
<button id="seed">Seed Close #001</button>
<pre id="seedout"></pre></section>

<script>
const $=id=>document.getElementById(id);
function apiKey(){const v=($('apiKey')&&$('apiKey').value)||sessionStorage.getItem('dc-api-key')||'';if(v)sessionStorage.setItem('dc-api-key',v);return v;}
const show=(el,v)=>{el.textContent=typeof v==='string'?v:JSON.stringify(v,null,2)};
async function call(path,method,body){
  const headers={'content-type':'application/json'};
  const k=apiKey(); if(k) headers['Authorization']='Bearer '+k;
  const r=await fetch(path,{method,headers,body:body?JSON.stringify(body):undefined});
  const t=await r.json().catch(()=>({raw:'non-json response',status:r.status}));
  return {status:r.status,...t};
}
// KV propagation lag can make a just-written deposit invisible to the next
// call for up to ~60s; a 409 with a "missing" list (or "close changed
// concurrently") is retryable. A duplicate 409 ("already recorded") is
// NOT retryable — retrying it just burns time.
function retryable409(res){
  return res.status===409 && (Array.isArray(res.missing) || (typeof res.error==='string' && res.error.indexOf('close changed concurrently')!==-1));
}
async function callRetry(path,method,body,tries=6,waitMs=5000){
  for(let i=0;i<tries;i++){
    const res=await call(path,method,body);
    if(!retryable409(res)||i===tries-1) return res;
    await new Promise(r=>setTimeout(r,waitMs));
  }
}
let scenarios=[];
async function loadMastery(){
  const m=await call('/mastery','GET');
  $('mlevel').textContent='Mastery level: '+(m.mastery?m.mastery.level:'untrained')+' (score '+(m.mastery?m.mastery.score:'—')+'/'+m.total+', pass at '+m.passThreshold+')';
  scenarios=m.scenarios||[];
  $('mquiz').innerHTML=scenarios.map((s,i)=>'<div class="q"><p><b>'+(i+1)+'. '+s.question+'</b></p>'+s.options.map((o,j)=>'<label><input type="radio" name="'+s.id+'" value="'+j+'"> '+o+'</label>').join('')+'</div>').join('');
}
$('meval').onclick=async()=>{
  const answers=scenarios.map(s=>{const c=document.querySelector('input[name="'+s.id+'"]:checked');return{scenarioId:s.id,answer:c?parseInt(c.value,10):-1}});
  show($('mout'),await call('/mastery/evaluate','POST',{answers}));
  loadMastery();
};
$('create').onclick=async()=>{show($('cout'),await call('/closes','POST',{seller:{name:$('seller').value},buyer:{name:$('buyer').value},scope:$('scope').value,price:parseFloat($('price').value),deposit1Amount:parseFloat($('d1').value),deposit2Amount:parseFloat($('d2').value)}))};
$('terms').onclick=async()=>{show($('sout'),await call('/closes/'+$('cid').value+'/terms','POST',{termSheetDigest:$('tsd').value.trim()}))};
$('deposit').onclick=async()=>{show($('sout'),await callRetry('/closes/'+$('cid').value+'/deposits','POST',{which:parseInt($('which').value,10),amount:parseFloat($('damt').value),reference:$('dref').value||undefined}))};
$('check').onclick=async()=>{show($('sout'),await callRetry('/closes/'+$('cid').value+'/checklist','POST',{step:$('step').value}))};
$('state').onclick=async()=>{show($('vout'),await call('/closes/'+$('cid').value,'GET'))};
$('verify').onclick=async()=>{show($('vout'),await call('/closes/'+$('cid').value+'/verify','GET'))};
$('seed').onclick=async()=>{show($('seedout'),await call('/closes/seed-001','POST'))};
if($('apiKey')) $('apiKey').value=sessionStorage.getItem('dc-api-key')||'';
loadMastery();
</script></body></html>`;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const host = url.host;

    try {
      // --- Inbound auth + rate limiting (Leg F, audit P6) -----------------
      // Protected = anything that writes state, places a call, or reads a
      // close (close reads stay key-gated as defense-in-depth even though
      // the public view no longer carries contacts) or a call status.
      // Public reads (UI, /health, /mastery GET, /verify) are
      // rate-limited only. /voice/inbound skips the bearer check — Twilio
      // cannot send one — and validates the Twilio signature inline below.
      const isVoiceCall = request.method === 'POST' && path === '/voice/call';
      const isVoiceStatus = request.method === 'GET' && path.startsWith('/voice/status/');
      const isWebhook = request.method === 'POST' && path === '/voice/inbound';
      const isStripeWebhook = request.method === 'POST' && path === '/webhooks/stripe';
      const isMasteryEval = request.method === 'POST' && path === '/mastery/evaluate';
      const isSeed = request.method === 'POST' && path === '/closes/seed-001';
      const isCreate = request.method === 'POST' && path === '/closes';
      const closeSub = path.match(/^\/closes\/[^/]+(?:\/(terms|deposits|checklist|verify))?$/);
      const isCloseWrite = !!closeSub && request.method === 'POST' && (closeSub[1] === 'terms' || closeSub[1] === 'deposits' || closeSub[1] === 'checklist');
      const isCloseRead = !!closeSub && request.method === 'GET' && !closeSub[1];
      // Merge leg (Dec 6): the DreamConnect handoff receiver writes state
      // (arrival record + seeds a close) — it is a protected route.
      // DreamConnect forwards env.INBOUND_API_KEY on the sibling POST.
      const isHandoff = request.method === 'POST' && path === '/handoff';
      const needsAuth = isVoiceCall || isVoiceStatus || isMasteryEval || isSeed || isCreate || isCloseWrite || isCloseRead || isHandoff;
      const kind: RateKind = isVoiceCall ? 'voice' : (isWebhook || isStripeWebhook) ? 'webhook' : isCloseRead || isVoiceStatus ? 'read' : needsAuth ? 'mutation' : 'read';
      const limited = rateLimited(request, kind);
      if (limited) return limited;
      if (needsAuth) {
        const unauth = authCheck(request, env.INBOUND_API_KEY);
        if (unauth) return unauth;
      }

      // --- UI + health ---
      if (request.method === 'GET' && path === '/') {
        return new Response(UI_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      if (request.method === 'GET' && path === '/health') {
        return json({
          ok: true,
          service: 'dreamclose',
          version: '0.1',
          receiptVersion: RECEIPT_VERSION,
          authConfigured: Boolean(env.INBOUND_API_KEY),
          stripeWebhookConfigured: Boolean(env.STRIPE_WEBHOOK_SECRET),
        });
      }

      // --- Stripe signature-verified deposit webhook ----------------------
      if (request.method === 'POST' && path === '/webhooks/stripe') {
        const rawBody = await request.text();
        const sigCheck = await verifyStripeWebhookSignature(
          rawBody,
          request.headers.get('Stripe-Signature'),
          env.STRIPE_WEBHOOK_SECRET,
        );
        if (!sigCheck.ok) {
          return err(sigCheck.error, sigCheck.status, { detail: sigCheck.detail });
        }

        let event: Record<string, unknown>;
        try {
          const parsed = JSON.parse(rawBody) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return err('invalid-stripe-payload', 400);
          }
          event = parsed as Record<string, unknown>;
        } catch {
          return err('invalid-stripe-payload', 400);
        }

        const eventId = typeof event.id === 'string' ? event.id.trim() : '';
        if (!eventId) return err('missing-stripe-event-id', 400);
        if (event.type !== 'checkout.session.completed') {
          return err('unsupported-stripe-event-type', 400, { eventType: event.type ?? null });
        }

        const dataObj = (event.data as Record<string, unknown> | undefined)?.object as Record<string, unknown> | undefined;
        if (!dataObj || typeof dataObj !== 'object') {
          return err('missing-checkout-session', 400);
        }
        if (dataObj.payment_status !== undefined && dataObj.payment_status !== 'paid') {
          return err('stripe-session-not-paid', 400, { paymentStatus: dataObj.payment_status });
        }

        const metadata = (dataObj.metadata && typeof dataObj.metadata === 'object'
          ? (dataObj.metadata as Record<string, unknown>)
          : {}) as Record<string, unknown>;
        const rawCloseId = metadata.closeId ?? metadata.close_id ?? dataObj.client_reference_id;
        const closeId = typeof rawCloseId === 'string' ? rawCloseId.trim() : '';
        if (!closeId) return err('missing-close-id', 400);

        const rawWhich = metadata.which ?? metadata.deposit ?? metadata.deposit_which;
        const parsedWhich = typeof rawWhich === 'number' ? rawWhich : Number(rawWhich);
        if (parsedWhich !== 1 && parsedWhich !== 2) {
          return err('invalid-deposit-which', 400, { detail: 'metadata.which must be 1 or 2' });
        }
        const which: 1 | 2 = parsedWhich;

        const currency = typeof dataObj.currency === 'string' ? dataObj.currency.trim().toLowerCase() : '';
        if (currency !== 'usd') {
          return err('currency-mismatch', 400, { expectedCurrency: 'usd', receivedCurrency: currency || null });
        }

        const amountTotalCents = dataObj.amount_total;
        if (typeof amountTotalCents !== 'number' || !Number.isSafeInteger(amountTotalCents) || amountTotalCents <= 0) {
          return err('invalid-amount-total', 400, { detail: 'checkout session amount_total must be a positive integer in cents' });
        }

        const sessionId = typeof dataObj.id === 'string' && dataObj.id.trim() ? dataObj.id.trim() : null;
        const eventKey = `stripe_event:${eventId}`;

        // Fast-path replay check before touching close state.
        const existingEventRaw = (await readRecord(env, eventKey)) ?? (await env.KV.get(eventKey));
        if (existingEventRaw !== null) {
          return err('stripe-event-replayed', 409, { eventId });
        }

        // Serialize replay guard through SingleWriter DO so concurrent duplicate deliveries cannot double-write.
        const eventLock = await acquireRecord(env, eventKey);
        if (!eventLock) {
          return err('stripe-event-in-flight', 409, { eventId });
        }
        try {
          if (eventLock.value !== null) {
            return err('stripe-event-replayed', 409, { eventId });
          }

          return await mutateClose(env, closeId, host, async (state, host) => {
            const expectedDollars = which === 1 ? state.deposit1Amount : state.deposit2Amount;
            const expectedCents = Math.round(expectedDollars * 100);
            if (amountTotalCents !== expectedCents) {
              return {
                error: err('amount-mismatch', 400, {
                  detail: `amount_total (${amountTotalCents} cents) does not match deposit ${which} ($${expectedDollars} = ${expectedCents} cents)`,
                  expectedCents,
                  receivedCents: amountTotalCents,
                  currency: 'usd',
                }),
              };
            }

            const depKey = String(which) as '1' | '2';
            if (state.deposits[depKey] !== null) {
              if (state.deposits[depKey]!.reference === eventId) {
                return { error: err('stripe-event-replayed', 409, { eventId, closeId, which }) };
              }
              return { error: err(`deposit ${which} already recorded`, 409, { closeId, which }) };
            }

            const parentDigest = state.headDigest;
            const upsell = buildPostPurchaseUpsell(which, closeId);
            const envlp = await appendEnvelope(
              env,
              state,
              host,
              'close.deposit',
              {
                which,
                amount: expectedDollars,
                amountCents: amountTotalCents,
                currency: 'usd',
                reference: eventId,
                source: 'stripe_webhook',
                stripeEventId: eventId,
                stripeSessionId: sessionId,
                signatureVerified: true,
              },
              {
                closeId,
                which,
                amount: expectedDollars,
                currency: 'usd',
                stripeEventId: eventId,
                upsellUrl: upsell.url,
              },
            );

            const depositReceipt = await createDepositPatchReceipt({
              closeId,
              which,
              amount: expectedDollars,
              amountCents: amountTotalCents,
              currency: 'usd',
              stripeEventId: eventId,
              stripeSessionId: sessionId,
              envelopeDigest: envlp.envelopeDigest,
              priorDigest: parentDigest,
              issuedAt: envlp.timestamp,
            });

            state.deposits[depKey] = {
              amount: expectedDollars,
              reference: eventId,
              digest: envlp.envelopeDigest,
              at: envlp.timestamp,
            };

            return {
              state,
              parentDigest,
              envlp,
              afterSave: async () => {
                const replayRecord = JSON.stringify({
                  eventId,
                  closeId,
                  which,
                  amount: expectedDollars,
                  amountCents: amountTotalCents,
                  currency: 'usd',
                  stripeSessionId: sessionId,
                  envelopeDigest: envlp.envelopeDigest,
                  depositReceiptId: depositReceipt.receipt_id,
                  upsell,
                  recordedAt: envlp.timestamp,
                });
                await commitRecord(env, eventLock.stub, eventKey, eventLock.lease, replayRecord);
              },
              buildResponse: async (s) =>
                json({
                  ok: true,
                  eventId,
                  closeId,
                  which,
                  amount: expectedDollars,
                  amountCents: amountTotalCents,
                  currency: 'usd',
                  close: closePublicView(s, await loadEnvelopes(env, s)),
                  receipt: envlp,
                  depositReceipt,
                  upsell,
                }),
            };
          });
        } finally {
          await releaseRecord(env, eventLock.stub, eventKey, eventLock.lease);
        }
      }

      // --- Mastery ---
      if (request.method === 'GET' && path === '/mastery') {
        const mastery = await getMastery(env);
        return json({
          ok: true,
          principles: PRINCIPLES,
          scenarios: publicScenarios(),
          total: TOTAL_SCENARIOS,
          passThreshold: PASS_THRESHOLD,
          mastery: mastery ?? { level: 'untrained', score: 0, total: TOTAL_SCENARIOS, passedAt: null, attempts: 0 },
        });
      }

      if (request.method === 'POST' && path === '/mastery/evaluate') {
        const body = (await request.json().catch(() => ({}))) as { answers?: { scenarioId: string; answer: number }[] };
        if (!Array.isArray(body.answers)) return err('need { answers: [{ scenarioId, answer }] }', 400);
        const result = gradeAnswers(body.answers);
        // Guarded mastery save: concurrent evaluations used to lose attempt
        // counts and clobber passedAt/score (blind get -> attempts+1 -> put).
        // Leg E (P1): the evaluate runs under the `mastery` DO lease — the
        // guard is defense-in-depth only (audit §3). A lock that cannot be
        // acquired in 5 tries is a retryable 409.
        for (let attempt = 0; attempt < 3; attempt++) {
          const mLock = await acquireRecord(env, 'mastery');
          if (!mLock) return err('mastery changed concurrently; retry the evaluation', 409);
          try {
            const { raw: prevRaw, record: prev } = await getMasteryRaw(env);
            const attempts = (prev?.attempts ?? 0) + 1;
          let level: MasteryLevel = 'untrained';
          let passedAt: string | null = prev?.passedAt ?? null;
          if (result.passed) {
            passedAt = new Date().toISOString();
            const completed = await countCompletedCloses(env);
            level = completed >= 3 ? 'master' : 'qualified';
          }
          const record: MasteryRecord = { level, score: result.score, total: result.total, passedAt, attempts };
          // Receipt the evaluation as an envelope (standalone chain, keyed by digest).
          const envlp = await createEnvelope({
            receiptType: 'close.mastery',
            input: { answers: body.answers },
            output: { score: result.score, total: result.total, passed: result.passed, level },
            parentDigest: null,
            priorReceiptHash: null,
            actor: ACTOR,
            artifactType: ARTIFACT_TYPE,
            host,
          });
          await env.KV.put(`env:${envlp.envelopeDigest}`, JSON.stringify(envlp));
          const g = await guardSaveMastery(env, record, prevRaw, async (s) =>
            commitRecord(env, mLock.stub, 'mastery', mLock.lease, s),
          );
          if (g.status === 'saved' || g.status === 'already') {
            const saved = g.status === 'already' ? g.record! : record;
            return json({ ok: true, ...result, level: saved.level, mastery: saved, receiptDigest: envlp.envelopeDigest });
          }
          // Rebase: redo the evaluation on the fresh record.
          } finally {
            await releaseRecord(env, mLock.stub, 'mastery', mLock.lease);
          }
        }
        return err('mastery changed concurrently; retry the evaluation', 409);
      }

      // --- Handoff receiver (DreamConnect -> DreamClose) ------------------
      if (request.method === 'POST' && path === '/handoff') {
        const body = (await request.json().catch(() => ({}))) as unknown;
        const v = validateHandoffPayload(body);
        if (!v.ok) return err(v.error, 400);
        const payload = v.payload;
        const existing = await getHandoff(env, payload.introId);
        if (existing) {
          if (existing.payload.introHeadDigest === payload.introHeadDigest) {
            return json({ ok: true, service: 'dreamclose', introId: payload.introId, closeId: existing.closeId, receiptDigest: existing.receiptDigest, receivedAt: existing.receivedAt, duplicate: true });
          }
          return err('handoff already recorded for this introId with a different introHeadDigest', 409, { receiptDigest: existing.receiptDigest });
        }
        // Seed the close pipeline from the public facts. Deterministic id
        // from the introId: a re-send maps to the same close, never a dup.
        const closeId = `c-handoff-${payload.introId}`;
        const price =
          payload.agent.priceMin !== null && payload.agent.priceMin > 0
            ? payload.agent.priceMin
            : payload.user.budgetMin !== null && payload.user.budgetMin > 0
              ? payload.user.budgetMin
              : payload.user.budgetMax !== null && payload.user.budgetMax > 0
                ? payload.user.budgetMax
                : 0;
        const priceTbd = price === 0;
        const scope = `DreamConnect intro ${payload.introId}: ${payload.agent.name} — ${(payload.agent.offers ?? []).join(', ') || 'services'} — for ${payload.user.name} (${(payload.user.needKeywords ?? []).join(', ') || 'unspecified need'})`;
        const state: CloseState = {
          id: closeId,
          seller: { name: payload.agent.name },
          buyer: { name: payload.user.name },
          scope,
          price,
          deposit1Amount: price / 2,
          deposit2Amount: price / 2,
          status: 'open',
          createdAt: new Date().toISOString(),
          headDigest: null,
          envelopes: [],
          deposits: { '1': null, '2': null },
          checklist: { scope_signed: null, deposit_1: null, build: null, deposit_2: null, handover: null },
          termSheetDigest: null,
          termSheetSource: null,
          externalChainVerified: false,
          handoffIntroId: payload.introId,
          handoffDigest: null,
        };
        const receivedAt = new Date().toISOString();
        const envlp = await appendEnvelope(
          env,
          state,
          host,
          'close.handoff_received',
          payload,
          { closeId, introId: payload.introId, status: 'open', price, priceTbd },
        );
        state.handoffDigest = envlp.envelopeDigest;
        const hSeedLock = await acquireRecord(env, `close:${state.id}`);
        if (!hSeedLock) {
          return err('handoff close seeding conflicted concurrently; retry', 409);
        }
        try {
          if (hSeedLock.value !== null) {
            const existingClose = JSON.parse(hSeedLock.value) as CloseState;
            return err('close already seeded for this introId', 409, { closeId: existingClose.id, receiptDigest: existingClose.handoffDigest });
          }
          await commitRecord(env, hSeedLock.stub, `close:${state.id}`, hSeedLock.lease, JSON.stringify(state));
        } finally {
          await releaseRecord(env, hSeedLock.stub, `close:${state.id}`, hSeedLock.lease);
        }
        const record: HandoffRecord = { introId: payload.introId, target: 'dreamclose', closeId, payload, receiptDigest: envlp.envelopeDigest, receivedAt };
        const hRecLock = await acquireRecord(env, handoffKey(payload.introId));
        if (hRecLock) {
          try {
            await commitRecord(env, hRecLock.stub, handoffKey(payload.introId), hRecLock.lease, JSON.stringify(record));
          } finally {
            await releaseRecord(env, hRecLock.stub, handoffKey(payload.introId), hRecLock.lease);
          }
        } else {
          await env.KV.put(handoffKey(payload.introId), JSON.stringify(record));
        }
        return json({ ok: true, service: 'dreamclose', introId: payload.introId, closeId, receiptDigest: envlp.envelopeDigest, receivedAt, priceTbd }, 200);
      }
      if (request.method === 'GET' && path.startsWith('/handoff/')) {
        const introId = decodeURIComponent(path.slice('/handoff/'.length));
        if (!introId || introId.includes('/')) return err('handoff not found', 404);
        const r = await getHandoff(env, introId);
        if (!r) return err('handoff not found', 404);
        return json({ ok: true, handoff: r });
      }

      // --- Seed Close #001 (exempt from the mastery gate: a record, not a live close) ---
      if (request.method === 'POST' && path === '/closes/seed-001') {
        // Guarded create: two concurrent seeds used to both see null and both
        // append distinct seed envelopes, the second save overwriting the
        // first. The seed envelope digest is the witness here.
        // Leg E (P1): the seed runs under the `close:close-001` DO lease —
        // the guard is defense-in-depth only (audit §3).
        for (let attempt = 0; attempt < 3; attempt++) {
          const seedKey = 'close:close-001';
          const seedLock = await acquireRecord(env, seedKey);
          if (!seedLock) return err('close changed concurrently; retry the step', 409);
          try {
            const existing = seedLock.value !== null ? (JSON.parse(seedLock.value) as CloseState) : await loadClose(env, 'close-001');
            if (existing) {
              const chain = await loadEnvelopes(env, existing);
              return json({ ok: true, seeded: false, close: closePublicView(existing, chain) });
            }
          const state: CloseState = {
            id: 'close-001',
            seller: { name: 'DreamNet / Brandon' },
            buyer: { name: 'Brian Chobot / Navy Blue Pool Service' },
            scope: '$1k website build — services, service area, quote form, click-to-call, reviews, hours; domain + handover',
            price: 1000,
            deposit1Amount: 500,
            deposit2Amount: 500,
            status: 'hold',
            holdReason:
              'Operating name unconfirmed — NAVY BLUE POOL SERVICE, LLC administratively dissolved 09/23/2022 (Sunbiz L12000102596). HOLD until Boardy confirms Brian\u2019s current operating name. NOT a live close.',
            createdAt: new Date().toISOString(),
            headDigest: null,
            envelopes: [],
            deposits: { '1': null, '2': null },
            checklist: { scope_signed: null, deposit_1: null, build: null, deposit_2: null, handover: null },
            termSheetDigest: null,
            termSheetSource: null,
            externalChainVerified: false,
            handoffIntroId: null,
            handoffDigest: null,
          };
          const envlp = await appendEnvelope(
            env,
            state,
            host,
            'close.seed',
            { closeId: 'close-001' },
            { id: state.id, status: state.status, holdReason: state.holdReason, price: state.price },
            { seeded: true },
          );
          const g = await guardSave(env, state, null, envlp.envelopeDigest, async (s) =>
            commitRecord(env, seedLock.stub, seedKey, seedLock.lease, JSON.stringify(s)),
          );
          if (g.status === 'saved') {
            return json({ ok: true, seeded: true, close: closePublicView(state, [envlp]) });
          }
          if (g.status === 'already') {
            const chain = await loadEnvelopes(env, g.state!);
            return json({ ok: true, seeded: false, close: closePublicView(g.state!, chain) });
          }
          // Rebase: another seed landed — loop and return it as existing.
          } finally {
            await releaseRecord(env, seedLock.stub, seedKey, seedLock.lease);
          }
        }
        return err('close changed concurrently; retry the step', 409);
      }

      // --- Create a close (mastery-gated) ---
      if (request.method === 'POST' && path === '/closes') {
        const mastery = await getMastery(env);
        if (!mastery || (mastery.level !== 'qualified' && mastery.level !== 'master')) {
          return err('mastery-required', 409, { evaluateAt: '/mastery/evaluate' });
        }
        const body = (await request.json().catch(() => ({}))) as {
          seller?: { name?: string; contact?: string };
          buyer?: { name?: string; contact?: string };
          scope?: string;
          price?: number;
          deposit1Amount?: number;
          deposit2Amount?: number;
        };
        if (!body.seller?.name || typeof body.seller.name !== 'string' || !body.seller.name.trim()) {
          return err('seller.name is required', 400);
        }
        if (!body.buyer?.name || typeof body.buyer.name !== 'string' || !body.buyer.name.trim()) {
          return err('buyer.name is required', 400);
        }
        if (!body.scope || typeof body.scope !== 'string' || !body.scope.trim()) {
          return err('scope is required', 400);
        }
        if (typeof body.price !== 'number' || !Number.isFinite(body.price) || body.price <= 0) {
          return err('price must be a positive number', 400);
        }
        const d1 = body.deposit1Amount ?? body.price / 2;
        const d2 = body.deposit2Amount ?? body.price / 2;
        if (typeof d1 !== 'number' || d1 <= 0 || typeof d2 !== 'number' || d2 <= 0) {
          return err('deposit amounts must be positive numbers', 400);
        }
        const id = `c-${crypto.randomUUID().slice(0, 8)}`;
        const state: CloseState = {
          id,
          seller: { name: body.seller.name.trim(), ...(body.seller.contact ? { contact: body.seller.contact } : {}) },
          buyer: { name: body.buyer.name.trim(), ...(body.buyer.contact ? { contact: body.buyer.contact } : {}) },
          scope: body.scope.trim(),
          price: body.price,
          deposit1Amount: d1,
          deposit2Amount: d2,
          status: 'open',
          createdAt: new Date().toISOString(),
          headDigest: null,
          envelopes: [],
          deposits: { '1': null, '2': null },
          checklist: { scope_signed: null, deposit_1: null, build: null, deposit_2: null, handover: null },
          termSheetDigest: null,
          termSheetSource: null,
          externalChainVerified: false,
          handoffIntroId: null,
          handoffDigest: null,
        };
        const envlp = await appendEnvelope(
          env,
          state,
          host,
          'close.created',
          { seller: { name: state.seller.name, hasContact: !!state.seller.contact }, buyer: { name: state.buyer.name, hasContact: !!state.buyer.contact }, scope: state.scope, price: state.price },
          { id, status: state.status, deposit1Amount: d1, deposit2Amount: d2 },
        );
        // Leg E (P1): seed the DO at create time so the first mutation's
        // lock finds the authoritative state immediately — this closes the
        // create→first-mutation KV-lag window. Fall back to the plain KV
        // put when the lease is unavailable (a new id has no prior state
        // to clobber, so the fallback is safe).
        const createLock = await acquireRecord(env, `close:${id}`);
        if (createLock) {
          try {
            const ok = await commitRecord(env, createLock.stub, `close:${id}`, createLock.lease, JSON.stringify(state));
            if (!ok) await saveClose(env, state);
          } finally {
            await releaseRecord(env, createLock.stub, `close:${id}`, createLock.lease);
          }
        } else {
          await saveClose(env, state);
        }
        return json({ ok: true, id, close: closePublicView(state, [envlp]), receipt: envlp }, 201);
      }

      // --- Close sub-routes ---
      const closeMatch = path.match(/^\/closes\/([^/]+)(?:\/(terms|deposits|checklist|verify))?$/);
      if (closeMatch) {
        const id = decodeURIComponent(closeMatch[1]);
        const sub = closeMatch[2];
        let state = await loadClose(env, id);
        if (!state) return err('close not found', 404);

        if (request.method === 'GET' && !sub) {
          const chain = await loadEnvelopes(env, state);
          return json({ ok: true, close: closePublicView(state, chain) });
        }

        if (request.method === 'GET' && sub === 'verify') {
          const chain = await loadEnvelopes(env, state);
          const chainChecks = await verifyChain(chain);
          const semChecks = await semanticChecks(env, state, chain);
          const checks = [...chainChecks, ...semChecks];
          const verified = checks.every((c) => c.ok);
          return json({ ok: true, verified, chainLength: chain.length, checks });
        }

        if (request.method === 'POST' && sub === 'terms') {
          const body = (await request.json().catch(() => ({}))) as { termSheetDigest?: string; source?: string };
          if (!body.termSheetDigest || !HEX64.test(body.termSheetDigest)) {
            return err('termSheetDigest must be 64 lowercase hex', 400);
          }
          const digest = body.termSheetDigest;
          const source = body.source ?? null;
          return mutateClose(env, id, host, async (state, host) => {
            state.termSheetDigest = digest;
            state.termSheetSource = source;
            // Honest record: the digest is cited, not verified. Verification
            // happens at the DreamTerms service.
            state.externalChainVerified = false;
            const parentDigest = state.headDigest;
            const envlp = await appendEnvelope(
              env,
              state,
              host,
              'close.terms_accepted',
              { termSheetDigest: digest, source },
              { closeId: id, termSheetDigest: digest, externalChainVerified: false },
            );
            return {
              state,
              parentDigest,
              envlp,
              buildResponse: async (s) =>
                json({ ok: true, close: closePublicView(s, await loadEnvelopes(env, s)), receipt: envlp }),
            };
          });
        }

        if (request.method === 'POST' && sub === 'deposits') {
          const body = (await request.json().catch(() => ({}))) as { which?: number; amount?: number; reference?: string };
          if (body.which !== 1 && body.which !== 2) return err('which must be 1 or 2', 400);
          if (typeof body.amount !== 'number' || !Number.isFinite(body.amount)) {
            return err('amount must be a number', 400);
          }
          const which = body.which;
          const amount = body.amount;
          const reference = body.reference ?? null;
          return mutateClose(env, id, host, async (state, host) => {
            const expected = which === 1 ? state.deposit1Amount : state.deposit2Amount;
            if (amount !== expected) {
              return { error: err(`amount must equal the configured split amount for deposit ${which}: $${expected}`, 400) };
            }
            const depKey = String(which) as '1' | '2';
            // Confirm the deposit really is unrecorded: a stale KV read can
            // hide a just-recorded deposit and cause a double record.
            if (state.deposits[depKey] === null) {
              const fresh = await reloadCloseUntil(env, id, (s) => s.deposits[depKey] !== null, [500, 500]);
              if (fresh) state = fresh;
            }
            if (state.deposits[depKey] !== null) {
              return { error: err(`deposit ${which} already recorded`, 409) };
            }
            const parentDigest = state.headDigest;
            const envlp = await appendEnvelope(
              env,
              state,
              host,
              'close.deposit',
              { which, amount, reference },
              { closeId: id, which, amount },
            );
            state.deposits[depKey] = {
              amount,
              reference,
              digest: envlp.envelopeDigest,
              at: envlp.timestamp,
            };
            return {
              state,
              parentDigest,
              envlp,
              buildResponse: async (s) =>
                json({ ok: true, close: closePublicView(s, await loadEnvelopes(env, s)), receipt: envlp }),
            };
          });
        }

        if (request.method === 'POST' && sub === 'checklist') {
          const body = (await request.json().catch(() => ({}))) as { step?: string; note?: string };
          if (!body.step || !CHECKLIST_STEPS.includes(body.step as ChecklistStep)) {
            return err(`step must be one of ${CHECKLIST_STEPS.join(', ')}`, 400);
          }
          const step = body.step as ChecklistStep;
          const note = body.note ?? null;
          return mutateClose(env, id, host, async (state, host) => {
            // Enforce order. If preconditions look unmet, reload a few times
            // first — a stale KV read can hide a just-recorded deposit/step.
            let missing = checklistMissing(state, step);
            if (missing.length > 0) {
              const fresh = await reloadCloseUntil(env, id, (s) => checklistMissing(s, step).length === 0);
              if (fresh) {
                state = fresh;
                missing = checklistMissing(state, step);
              }
            }
            if (missing.length > 0) {
              return { error: err(`cannot record ${step}: ${missing.join('; ')}`, 409, { missing }) };
            }
            const parentDigest = state.headDigest;
            const envlp = await appendEnvelope(
              env,
              state,
              host,
              'close.checklist',
              { step, note },
              { closeId: id, step },
            );
            state.checklist[step] = envlp.envelopeDigest;
            // Mastery upgrade, deferred to afterSave: the old code put the
            // mastery record inline, before the guard decision — on a rebase
            // the close save was discarded but the mastery write had already
            // fired. The upgrade is idempotent in value (level:'master')
            // and now only fires when the checklist save actually lands.
            // Leg E (P1): the upgrade itself runs under the `mastery` DO
            // lease (a different record key than the close lock, so no
            // lock-ordering hazard) with the guard as defense-in-depth.
            // If the mastery record advanced concurrently the upgrade is
            // skipped — a later evaluation sets master from the fresh count.
            let afterSave: ((finalState: CloseState) => Promise<void>) | undefined;
            if (step === 'handover') {
              state.status = 'complete';
              const mastery = await getMastery(env);
              if (mastery && mastery.passedAt) {
                const completed = await countCompletedCloses(env);
                if (completed >= 3 && mastery.level !== 'master') {
                  const upgraded: MasteryRecord = { ...mastery, level: 'master' as MasteryLevel };
                  afterSave = async () => {
                    const mLock = await acquireRecord(env, 'mastery');
                    if (!mLock) return;
                    try {
                      const { raw: prevRaw } = await getMasteryRaw(env);
                      await guardSaveMastery(env, upgraded, prevRaw, async (s) =>
                        commitRecord(env, mLock.stub, 'mastery', mLock.lease, s),
                      );
                    } finally {
                      await releaseRecord(env, mLock.stub, 'mastery', mLock.lease);
                    }
                  };
                }
              }
            }
            return {
              state,
              parentDigest,
              envlp,
              ...(afterSave ? { afterSave } : {}),
              buildResponse: async (s) =>
                json({ ok: true, close: closePublicView(s, await loadEnvelopes(env, s)), receipt: envlp }),
            };
          });
        }

        return err('not found', 404);
      }

      // --- Voice ---
      if (request.method === 'POST' && path === '/voice/call') {
        const body = (await request.json().catch(() => ({}))) as { to?: string; message?: string; closeId?: string };
        if (!body.to || !E164.test(body.to)) return err('to must be E.164', 400);
        if (!body.message || typeof body.message !== 'string' || !body.message.trim()) {
          return err('message must be a non-empty string', 400);
        }
        if (!body.closeId) return err('closeId is required', 400);
        const state = await loadClose(env, body.closeId);
        if (!state) return err('close not found', 404);
        const parties = [state.seller.contact, state.buyer.contact].filter(Boolean) as string[];
        if (body.to !== BRANDON_NUMBER && !parties.includes(body.to)) {
          return err('recipient is not a party to this close', 403);
        }
        if (!env.TWILIO_CALLER_KEY) {
          return err('voice not configured', 503, { detail: 'TWILIO_CALLER_KEY secret not set on this worker' });
        }
        const res = await fetch(`${TWILIO_WORKER_URL}/call`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${env.TWILIO_CALLER_KEY}`, 'content-type': 'application/json' },
          body: JSON.stringify({ to: body.to, message: body.message }),
        });
        const data = (await res.json().catch(() => ({}))) as { ok?: boolean; sid?: string; status?: string; error?: string };
        if (!res.ok || !data.sid) {
          return err(`twilio worker error: ${data.error ?? res.status}`, 502);
        }
        // The call is placed exactly once above. Only the receipt recording
        // retries, guarded against lost updates — never re-place the call.
        // Leg E (P1): the receipt loop runs under the close DO lease — the
        // guard is defense-in-depth only (audit §3).
        let receipt: Envelope | null = null;
        for (let attempt = 0; attempt < 3 && !receipt; attempt++) {
          const vLock = await acquireRecord(env, `close:${body.closeId}`);
          if (!vLock) continue;
          try {
            const s = vLock.value !== null ? (JSON.parse(vLock.value) as CloseState) : await loadClose(env, body.closeId);
            if (!s) break;
            const parentDigest = s.headDigest;
            const envlp = await appendEnvelope(
              env,
              s,
              host,
              'close.voice_call',
              { to: body.to, message: body.message },
              { closeId: s.id, sid: data.sid, status: data.status ?? null },
            );
            const g = await guardSave(env, s, parentDigest, envlp.envelopeDigest, async (st) =>
              commitRecord(env, vLock.stub, `close:${body.closeId}`, vLock.lease, JSON.stringify(st)),
            );
            if (g.status === 'saved' || g.status === 'already') receipt = envlp;
          } finally {
            await releaseRecord(env, vLock.stub, `close:${body.closeId}`, vLock.lease);
          }
        }
        if (receipt) return json({ ok: true, sid: data.sid, status: data.status ?? null, receipt });
        return json({
          ok: true,
          sid: data.sid,
          status: data.status ?? null,
          receiptRecorded: false,
          warning: 'call placed but receipt could not be recorded after 3 attempts; sid is in Twilio logs',
        });
      }

      if (request.method === 'GET' && path.startsWith('/voice/status/')) {
        const sid = decodeURIComponent(path.slice('/voice/status/'.length));
        if (!env.TWILIO_CALLER_KEY) {
          return err('voice not configured', 503, { detail: 'TWILIO_CALLER_KEY secret not set on this worker' });
        }
        const res = await fetch(`${TWILIO_WORKER_URL}/call/${encodeURIComponent(sid)}`, {
          headers: { Authorization: `Bearer ${env.TWILIO_CALLER_KEY}` },
        });
        const data = await res.json().catch(() => ({}));
        return json(data, res.status);
      }

      if (request.method === 'POST' && path === '/voice/inbound') {
        // Twilio-signed, not bearer-authed: validate via the caller worker
        // (which holds the Auth Token). Fail closed on a bad signature.
        const v = await validateTwilioWebhook(request, env.TWILIO_CALLER_KEY, TWILIO_WORKER_URL);
        if (v instanceof Response) return v;
        const twiml =
          `<Response><Say voice="alice">Hello, this is DreamClose calling about your website project.</Say>` +
          `<Gather numDigits="1" action="${TWILIO_WORKER_URL}/gather" method="POST" timeout="10">` +
          `<Say voice="alice">Press 1 if you would like the details texted to you, or just stay on the line.</Say>` +
          `</Gather><Say voice="alice">Thanks, goodbye.</Say></Response>`;
        return new Response(twiml, { headers: { 'content-type': 'text/xml' } });
      }

      if (request.method === 'POST' && path === '/voice/sms') {
        return json(
          {
            ok: false,
            error: 'sms-blocked-a2p-10dlc',
            detail: 'SMS is blocked: Twilio error 30034, A2P 10DLC registration needed — Brandon\u2019s console job. Do not work around it.',
          },
          503,
        );
      }

      return err('not found', 404);
    } catch (e) {
      return err(`internal error: ${e instanceof Error ? e.message : String(e)}`, 500);
    }
  },
};
