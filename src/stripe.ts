// DreamClose Stripe Webhook Verification + Patch-Receipt-Compatible Deposit Receipts.
// Web Crypto HMAC-SHA256 verification of Stripe-Signature (`t=...,v1=...`)
// with fail-closed semantics:
//   - 503 if STRIPE_WEBHOOK_SECRET is unset
//   - 401 if Stripe-Signature is missing, malformed, forged, or stale (>300s)
//   - 400 on malformed JSON, unsupported event, missing metadata, or amount/currency mismatch
//   - 409 on replayed event.id (0 extra close DO mutations)
// Receipts follow patch-receipt.v1 canonical SHA-256 hashing (`receipt_id` is
// SHA-256 of canonical JSON excluding `receipt_id` and `signature`).

import { canonicalize, sha256Hex } from './core';

export const STRIPE_TOLERANCE_SECONDS = 300;
const HEX64 = /^[a-f0-9]{64}$/;

export interface ParsedStripeSignature {
  timestamp: number;
  v1Signatures: string[];
}

export function parseStripeSignatureHeader(header: string | null): ParsedStripeSignature | null {
  if (!header || typeof header !== 'string') return null;
  let timestamp: number | null = null;
  const v1Signatures: string[] = [];
  for (const rawPart of header.split(',')) {
    const idx = rawPart.indexOf('=');
    if (idx <= 0) continue;
    const key = rawPart.slice(0, idx).trim();
    const val = rawPart.slice(idx + 1).trim();
    if (!val) continue;
    if (key === 't') {
      if (!/^\d{9,12}$/.test(val)) return null;
      timestamp = Number(val);
    } else if (key === 'v1') {
      const lower = val.toLowerCase();
      if (HEX64.test(lower)) v1Signatures.push(lower);
    }
  }
  if (timestamp === null || !Number.isSafeInteger(timestamp) || v1Signatures.length === 0) {
    return null;
  }
  return { timestamp, v1Signatures };
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function computeStripeHmacHex(secret: string, signedPayload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(signedPayload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export type StripeVerifyResult =
  | { ok: true; timestamp: number }
  | { ok: false; status: 401 | 503; error: string; detail: string };

export async function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = STRIPE_TOLERANCE_SECONDS,
): Promise<StripeVerifyResult> {
  const cleanSecret = typeof secret === 'string' ? secret.trim() : '';
  if (!cleanSecret) {
    return {
      ok: false,
      status: 503,
      error: 'stripe-webhook-not-configured',
      detail: 'STRIPE_WEBHOOK_SECRET secret is not set on this worker',
    };
  }
  const parsed = parseStripeSignatureHeader(signatureHeader);
  if (!parsed) {
    return {
      ok: false,
      status: 401,
      error: 'invalid-stripe-signature',
      detail: 'Stripe-Signature header is missing or malformed (expected t=...,v1=...)',
    };
  }
  if (Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds) {
    return {
      ok: false,
      status: 401,
      error: 'stripe-signature-expired',
      detail: `Stripe-Signature timestamp outside ${toleranceSeconds}s tolerance window`,
    };
  }
  const expectedHex = await computeStripeHmacHex(cleanSecret, `${parsed.timestamp}.${rawBody}`);
  const matched = parsed.v1Signatures.some((sig) => constantTimeEqualHex(sig, expectedHex));
  if (!matched) {
    return {
      ok: false,
      status: 401,
      error: 'invalid-stripe-signature',
      detail: 'Stripe-Signature HMAC-SHA256 verification failed',
    };
  }
  return { ok: true, timestamp: parsed.timestamp };
}

export interface PatchReceiptCheck {
  name: string;
  pass: boolean;
  detail: string;
}

export interface DepositPatchReceipt {
  schema: 'patch-receipt.deposit.v1';
  compatible_with: 'patch-receipt.v1';
  status: 'issued';
  close_id: string;
  deposit_which: 1 | 2;
  amount: number;
  amount_cents: number;
  currency: 'usd';
  stripe_event_id: string;
  stripe_session_id: string | null;
  envelope_digest: string;
  prior_digest: string | null;
  checks: PatchReceiptCheck[];
  violations: string[];
  issued_at: string;
  issuer: string;
  signed: false;
  signature: null;
  signing: string;
  receipt_id: string;
}

export interface PostPurchaseUpsellPointer {
  id: string;
  title: string;
  url: string;
  secondaryUrl: string;
  note: string;
}

export function buildPostPurchaseUpsell(which: 1 | 2, closeId: string): PostPurchaseUpsellPointer {
  if (which === 1) {
    return {
      id: 'shovel-skills-pack-v1',
      title: 'Shovel Skills Pack v1.0.0 — Proof, QA & Metals Desk Tools',
      url: 'https://github.com/BrandonDucar/dreamnet-shovel-skills/releases/tag/v1.0.0',
      secondaryUrl: 'https://ducar-decision-audit.pages.dev',
      note: `Post-deposit next step for close ${closeId}; informational link only (zero automatic charge).`,
    };
  }
  return {
    id: 'dreamnet-connect-and-audit',
    title: 'DreamConnect Pricing & $750 Decision Cost Audit',
    url: 'https://dreamconnect.dreamnet-intel.workers.dev/pricing',
    secondaryUrl: 'https://ducar-decision-audit.pages.dev',
    note: `Post-final-deposit next step for close ${closeId}; informational link only (zero automatic charge).`,
  };
}

export async function createDepositPatchReceipt(opts: {
  closeId: string;
  which: 1 | 2;
  amount: number;
  amountCents: number;
  currency: 'usd';
  stripeEventId: string;
  stripeSessionId: string | null;
  envelopeDigest: string;
  priorDigest: string | null;
  issuedAt: string;
}): Promise<DepositPatchReceipt> {
  const body = {
    schema: 'patch-receipt.deposit.v1' as const,
    compatible_with: 'patch-receipt.v1' as const,
    status: 'issued' as const,
    close_id: opts.closeId,
    deposit_which: opts.which,
    amount: opts.amount,
    amount_cents: opts.amountCents,
    currency: opts.currency,
    stripe_event_id: opts.stripeEventId,
    stripe_session_id: opts.stripeSessionId,
    envelope_digest: opts.envelopeDigest,
    prior_digest: opts.priorDigest,
    checks: [
      {
        name: 'stripe_signature_hmac_sha256',
        pass: true,
        detail: `Stripe-Signature v1 HMAC-SHA256 verified within ${STRIPE_TOLERANCE_SECONDS}s window`,
      },
      {
        name: 'event_replay_absent',
        pass: true,
        detail: `Stripe event ${opts.stripeEventId} accepted once atomically`,
      },
      {
        name: 'amount_and_currency_match',
        pass: true,
        detail: `Verified ${opts.amountCents} cents (${opts.currency}) matches deposit${opts.which}Amount ($${opts.amount})`,
      },
      {
        name: 'single_writer_atomic_commit',
        pass: true,
        detail: `Committed close:${opts.closeId} deposit ${opts.which} through SingleWriter`,
      },
    ],
    violations: [] as string[],
    issued_at: opts.issuedAt,
    issuer: 'dreamclose@dreamnet',
    signed: false as const,
    signing: 'unsigned v0.1 — hash-only; Ed25519 signing hook pending node key custody',
  };
  // Match patch-receipt.v1 receipt_id rule: SHA-256 of canonical JSON excluding receipt_id and signature.
  const receipt_id = await sha256Hex(canonicalize(body));
  return {
    ...body,
    signature: null,
    receipt_id,
  };
}
