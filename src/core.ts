// DreamClose v0.1 — pure core.
// Canonical JSON + SHA-256 GitRiver envelopes, chain verification.
// Conventions copied from ~/workspace/dreamnet/dreamterms-v01/src/core.ts:
// canonical JSON (sorted keys), SHA-256 via crypto.subtle, envelope shape,
// verifyEnvelope/verifyChain, chassis literals appendOnly:true /
// authorityGranted:false / executionAllowed:false / remoteDelivered:false /
// visibility:'PRIVATE', signature:null.
// Receipt rules follow ~/workspace/dreamnet/university-repair-2026-12-05/receipt-unification-spec.md
// §2–§3. Ed25519 signing is a LATER step — v0.1 envelopes are explicitly
// unsigned (signature: null). Never fake a signature.

// ---------------------------------------------------------------------------
// Canonical JSON: object keys sorted lexicographically (recursive), no whitespace.
// This is NOT full RFC 8785 JCS (number serialization follows JSON.stringify);
// the canonicalization is pinned here and the verifier recomputes with the same rule.
// ---------------------------------------------------------------------------
export function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalize: non-finite number');
    return JSON.stringify(value);
  }
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(obj[k])).join(',') + '}';
  }
  throw new Error('canonicalize: unsupported value type ' + typeof value);
}

export async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------
export const RECEIPT_VERSION = 'dreamclose.receipt.v1';

export type ReceiptType =
  | 'close.created'
  | 'close.terms_accepted'
  | 'close.deposit'
  | 'close.checklist'
  | 'close.seed'
  | 'close.mastery'
  | 'close.voice_call';

export interface Envelope {
  receiptVersion: string;
  receiptType: ReceiptType;
  inputHash: string;
  outputHash: string;
  priorReceiptHash: string | null;
  envelopeDigest: string;
  parentDigest: string | null;
  timestamp: string;
  host: string;
  actor: { id: string; role: string };
  signature: null;
  appendOnly: true;
  authorityGranted: false;
  executionAllowed: false;
  remoteDelivered: false;
  visibility: 'PRIVATE';
  artifactType: string;
  payload: { input: unknown; output: unknown; [k: string]: unknown };
}

export interface CreateEnvelopeOpts {
  receiptType: ReceiptType;
  input: unknown;
  output: unknown;
  parentDigest: string | null;
  priorReceiptHash: string | null;
  actor: { id: string; role: string };
  artifactType: string;
  payloadExtra?: Record<string, unknown>;
  host: string;
  timestamp?: string;
}

export async function createEnvelope(opts: CreateEnvelopeOpts): Promise<Envelope> {
  const inputHash = await sha256Hex(canonicalize(opts.input));
  const outputHash = await sha256Hex(canonicalize(opts.output));
  const body = {
    receiptVersion: RECEIPT_VERSION,
    receiptType: opts.receiptType,
    inputHash,
    outputHash,
    priorReceiptHash: opts.priorReceiptHash,
    parentDigest: opts.parentDigest,
    timestamp: opts.timestamp ?? new Date().toISOString(),
    host: opts.host,
    actor: opts.actor,
    signature: null,
    appendOnly: true as const,
    authorityGranted: false as const,
    executionAllowed: false as const,
    remoteDelivered: false as const,
    visibility: 'PRIVATE' as const,
    artifactType: opts.artifactType,
    payload: { input: opts.input, output: opts.output, ...(opts.payloadExtra ?? {}) },
  };
  const envelopeDigest = await sha256Hex(canonicalize(body));
  return { ...body, envelopeDigest };
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const HEX64 = /^[a-f0-9]{64}$/;

export async function verifyEnvelope(env: Envelope): Promise<Check[]> {
  const checks: Check[] = [];
  const digestOk = HEX64.test(env.envelopeDigest);
  checks.push({ name: 'digest-format', ok: digestOk, detail: digestOk ? 'envelopeDigest is 64 lowercase hex' : 'envelopeDigest fails ^[a-f0-9]{64}$' });
  const inputHash = await sha256Hex(canonicalize(env.payload.input));
  checks.push({ name: 'input-hash', ok: inputHash === env.inputHash, detail: inputHash === env.inputHash ? 'inputHash re-derives from payload.input' : 'inputHash MISMATCH' });
  const outputHash = await sha256Hex(canonicalize(env.payload.output));
  checks.push({ name: 'output-hash', ok: outputHash === env.outputHash, detail: outputHash === env.outputHash ? 'outputHash re-derives from payload.output' : 'outputHash MISMATCH' });
  const { envelopeDigest: _d, ...rest } = env as Envelope & { envelopeDigest: string };
  void _d;
  const recomputed = await sha256Hex(canonicalize(rest));
  checks.push({ name: 'envelope-digest', ok: recomputed === env.envelopeDigest, detail: recomputed === env.envelopeDigest ? 'envelopeDigest re-derives from body' : 'envelopeDigest MISMATCH' });
  const literalsOk =
    env.appendOnly === true &&
    env.authorityGranted === false &&
    env.executionAllowed === false &&
    env.remoteDelivered === false &&
    env.visibility === 'PRIVATE';
  checks.push({ name: 'chassis-literals', ok: literalsOk, detail: literalsOk ? 'appendOnly/authorityGranted/executionAllowed/remoteDelivered/visibility literals hold' : 'chassis literal VIOLATED' });
  checks.push({
    name: 'signing',
    ok: env.signature === null,
    detail: env.signature === null ? 'unsigned v0.1 — Ed25519 signing is a later step, not faked' : 'unexpected signature value',
  });
  return checks;
}

// Verify an ordered chain: every envelope verifies, and each envelope's
// parentDigest / priorReceiptHash resolve to the previous envelope's digest.
export async function verifyChain(envelopes: Envelope[]): Promise<Check[]> {
  const checks: Check[] = [];
  for (let i = 0; i < envelopes.length; i++) {
    const env = envelopes[i];
    const per = await verifyEnvelope(env);
    for (const c of per) checks.push({ ...c, name: `env[${i}].${c.name}` });
    if (i === 0) {
      checks.push({
        name: 'env[0].genesis',
        ok: env.parentDigest === null && env.priorReceiptHash === null,
        detail: env.parentDigest === null && env.priorReceiptHash === null ? 'genesis envelope has null parent/prior' : 'first envelope is not a genesis (parent/prior non-null)',
      });
    } else {
      const prev = envelopes[i - 1];
      checks.push({
        name: `env[${i}].parent-link`,
        ok: env.parentDigest === prev.envelopeDigest,
        detail: env.parentDigest === prev.envelopeDigest ? 'parentDigest resolves to previous envelope' : 'parentDigest does NOT resolve to previous envelope',
      });
      checks.push({
        name: `env[${i}].prior-link`,
        ok: env.priorReceiptHash === prev.envelopeDigest,
        detail: env.priorReceiptHash === prev.envelopeDigest ? 'priorReceiptHash resolves to previous envelope' : 'priorReceiptHash does NOT resolve to previous envelope',
      });
    }
  }
  return checks;
}
