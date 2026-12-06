// DreamClose v0.1 — Cloudflare Worker.
// Live close pipeline with receipts: create, terms, deposits, checklist,
// verify, seed-001, mastery gate, Twilio voice.
// All state in KV. Envelopes under env:<digest>, close state under close:<id>.
// No external sends except the Twilio voice forward (opted-in recipients only).
// No real call to anyone but Brandon without his explicit go — product flows
// call only users who opted into the product.

import { createEnvelope, verifyChain, type Envelope, type ReceiptType, type Check } from './core';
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
  const raw = await env.KV.get('mastery');
  return raw ? (JSON.parse(raw) as MasteryRecord) : null;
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
async function guardSave(
  env: Env,
  state: CloseState,
  parentDigest: string | null,
  ourDigest: string,
): Promise<{ status: 'saved' | 'already' | 'rebase'; state?: CloseState }> {
  const fresh = await loadClose(env, state.id);
  if (!fresh) {
    await saveClose(env, state);
    return { status: 'saved' };
  }
  if (fresh.envelopes.includes(ourDigest)) return { status: 'already', state: fresh };
  if (fresh.headDigest === parentDigest) {
    await saveClose(env, state);
    return { status: 'saved' };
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
    };

// Run a close mutation with a guarded save, redoing the op on fresh state
// when the chain advanced under us. Precondition errors (409/400) return
// as-is — only the save is retried.
async function mutateClose(
  env: Env,
  id: string,
  host: string,
  op: (state: CloseState, host: string) => Promise<OpResult>,
): Promise<Response> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const loaded = await loadClose(env, id);
    if (!loaded) return err('close not found', 404);
    const out = await op(loaded, host);
    if ('error' in out) return out.error;
    const g = await guardSave(env, out.state, out.parentDigest, out.envlp.envelopeDigest);
    if (g.status === 'saved') return out.buildResponse(out.state);
    if (g.status === 'already') return out.buildResponse(g.state!);
    // Rebase: loop and redo the op on the fresh state.
  }
  return err('close changed concurrently; retry the step', 409);
}

function closePublicView(state: CloseState, chain: Envelope[]): Record<string, unknown> {
  return {
    ...state,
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
const show=(el,v)=>{el.textContent=typeof v==='string'?v:JSON.stringify(v,null,2)};
async function call(path,method,body){
  const r=await fetch(path,{method,headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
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
loadMastery();
</script></body></html>`;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const host = url.host;

    try {
      // --- UI ---
      if (request.method === 'GET' && path === '/') {
        return new Response(UI_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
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
        const prev = await getMastery(env);
        const attempts = (prev?.attempts ?? 0) + 1;
        let level: MasteryLevel = 'untrained';
        let passedAt: string | null = prev?.passedAt ?? null;
        if (result.passed) {
          passedAt = new Date().toISOString();
          const completed = await countCompletedCloses(env);
          level = completed >= 3 ? 'master' : 'qualified';
        }
        const record: MasteryRecord = { level, score: result.score, total: result.total, passedAt, attempts };
        await env.KV.put('mastery', JSON.stringify(record));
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
        return json({ ok: true, ...result, level, mastery: record, receiptDigest: envlp.envelopeDigest });
      }

      // --- Seed Close #001 (exempt from the mastery gate: a record, not a live close) ---
      if (request.method === 'POST' && path === '/closes/seed-001') {
        const existing = await loadClose(env, 'close-001');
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
        await saveClose(env, state);
        return json({ ok: true, seeded: true, close: closePublicView(state, [envlp]) });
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
        };
        const envlp = await appendEnvelope(
          env,
          state,
          host,
          'close.created',
          { seller: state.seller, buyer: state.buyer, scope: state.scope, price: state.price },
          { id, status: state.status, deposit1Amount: d1, deposit2Amount: d2 },
        );
        await saveClose(env, state);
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
            if (step === 'handover') {
              state.status = 'complete';
              // Mastery upgrade: a passed closer with 3 completed closes is a master.
              const mastery = await getMastery(env);
              if (mastery && mastery.passedAt) {
                const completed = await countCompletedCloses(env);
                if (completed >= 3 && mastery.level !== 'master') {
                  await env.KV.put('mastery', JSON.stringify({ ...mastery, level: 'master' as MasteryLevel }));
                }
              }
            }
            return {
              state,
              parentDigest,
              envlp,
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
        let receipt: Envelope | null = null;
        for (let attempt = 0; attempt < 3 && !receipt; attempt++) {
          const s = await loadClose(env, body.closeId);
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
          const g = await guardSave(env, s, parentDigest, envlp.envelopeDigest);
          if (g.status === 'saved' || g.status === 'already') receipt = envlp;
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
        const form = await request.formData();
        const from = String(form.get('From') ?? '');
        const to = String(form.get('To') ?? '');
        const callSid = String(form.get('CallSid') ?? '');
        const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const twiml =
          `<Response><Say voice="alice">Hello, this is DreamClose calling about your website project.</Say>` +
          `<Gather numDigits="1" action="${TWILIO_WORKER_URL}/gather" method="POST" timeout="10">` +
          `<Say voice="alice">Press 1 if you would like the details texted to you, or just stay on the line.</Say>` +
          `</Gather><Say voice="alice">Thanks, goodbye.</Say></Response>`;
        void from;
        void to;
        void callSid;
        void esc;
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
