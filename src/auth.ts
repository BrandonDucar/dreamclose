// Inbound auth + rate limiting + Twilio webhook signature validation.
// Leg F (Dec 6, 2026) — Cloudflare audit P6: the services previously accepted
// unauthenticated inbound requests. DreamConnect's `approvedBy: 'brandon'`
// was a plain string compare on a request-body field, and DreamTerms /
// DreamClose `/voice/call` gated only on party contacts the same
// unauthenticated caller supplied at creation — an attacker could create a
// negotiation naming any E.164 number and place Twilio calls to it.
//
// DESIGN (chosen on evidence, not preference):
// - Caller auth is a shared bearer secret, `INBOUND_API_KEY` (one value,
//   set as a Worker secret on each of the three services via the Cloudflare
//   dashboard — never in code, never in chat). Signed requests were
//   considered and rejected: there is no signing-key infrastructure on this
//   account, and the services already use the bearer-secret pattern for
//   `TWILIO_CALLER_KEY`; reusing it keeps the diff minimal and rotation a
//   dashboard secret update. The secret is REQUIRED (fail closed): if it is
//   unset, protected routes answer 503 `auth-not-configured`, never fail open.
// - `approvedBy: 'brandon'` (DreamConnect) and the party-contact check
//   (DreamTerms/DreamClose) stay as a SECOND factor — the go on the exact
//   message + recipient — behind the bearer check. They were never the auth.
// - Rate limiting is an in-memory per-isolate sliding window. Workers
//   isolates do not share memory, so this is best-effort per-isolate
//   throttling, not a global cap — a durable cross-isolate limiter needs a
//   Durable Object and is out of scope for this leg. It still stops a
//   single-client flood and brute-force of the bearer key (failed-auth
//   bucket: 10/min/IP, then 429).
// - Twilio webhook signatures are validated, but the services do NOT hold
//   the Twilio Auth Token (by design — only the verity-twilio-caller worker
//   holds it). Validation is delegated to the caller worker's
//   POST /twilio/validate (Bearer CALLER_KEY). An API key pair CANNOT
//   validate Twilio signatures — only the Auth Token can — so the token
//   stays on the caller worker regardless of the Dec 6 API key pair.
//   Webhook routes fail closed (403/502/503) when validation fails or the
//   validator is unreachable/unconfigured.
// - Public read-only routes stay public: GET /, /health, GET /mastery,
//   public views, /verify, /stats, /persona, and DreamConnect's public
//   /chat interview (heavily rate-limited). Everything that writes state,
//   places a call, or sends queued mail requires the bearer key.

export type RateKind = 'read' | 'mutation' | 'voice' | 'chat' | 'webhook';

const LIMITS: Record<RateKind, { limit: number; windowMs: number }> = {
  read: { limit: 120, windowMs: 60_000 },
  mutation: { limit: 60, windowMs: 60_000 },
  voice: { limit: 5, windowMs: 60_000 },
  chat: { limit: 20, windowMs: 60_000 },
  webhook: { limit: 60, windowMs: 60_000 },
};
// Voice calls additionally capped per hour (a 5/min burst must not run all day).
const VOICE_HOUR = { limit: 30, windowMs: 3_600_000 };
// Failed bearer-auth attempts per IP, per minute — then 429, not 401.
const AUTH_FAIL = { limit: 10, windowMs: 60_000 };

const buckets = new Map<string, number[]>();

function hit(bucketKey: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const arr = buckets.get(bucketKey) ?? [];
  const fresh = arr.filter((t) => now - t < windowMs);
  if (fresh.length >= limit) {
    buckets.set(bucketKey, fresh);
    return false;
  }
  fresh.push(now);
  buckets.set(bucketKey, fresh);
  // Bound memory: drop buckets that have gone quiet (lazy, on each hit).
  if (buckets.size > 10_000) {
    for (const [k, v] of buckets) if (v.length === 0 || now - v[v.length - 1] > 3_600_000) buckets.delete(k);
  }
  return true;
}

export function clientIp(request: Request): string {
  return (
    request.headers.get('cf-connecting-ip') ||
    (request.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() ||
    'unknown'
  );
}

function rateLimitResponse(kind: RateKind): Response {
  return new Response(JSON.stringify({ ok: false, error: 'rate-limited', retryAfterSeconds: 60 }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '60' },
  });
}

// Returns a 429 Response when the caller is over the limit for this route
// class, else null. Call before authCheck so a flood cannot brute-force
// the key at full speed.
export function rateLimited(request: Request, kind: RateKind): Response | null {
  const ip = clientIp(request);
  const { limit, windowMs } = LIMITS[kind];
  if (!hit(`rl:${kind}:${ip}`, limit, windowMs)) return rateLimitResponse(kind);
  if (kind === 'voice' && !hit(`rl:voice-hour:${ip}`, VOICE_HOUR.limit, VOICE_HOUR.windowMs)) {
    return rateLimitResponse(kind);
  }
  return null;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Bearer check for protected routes. Returns null when authorized, else a
// 401 (or 503 when the secret is not configured — fail closed, never open).
export function authCheck(request: Request, apiKey: string | undefined): Response | null {
  if (!apiKey) {
    return new Response(JSON.stringify({ ok: false, error: 'auth-not-configured', detail: 'INBOUND_API_KEY secret not set on this worker' }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    });
  }
  const header = request.headers.get('Authorization') || '';
  const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  if (presented && constantTimeEqual(presented, apiKey)) return null;
  // Failed attempt: count it, then 429 past the brute-force budget.
  const ip = clientIp(request);
  if (!hit(`authfail:${ip}`, AUTH_FAIL.limit, AUTH_FAIL.windowMs)) {
    return new Response(JSON.stringify({ ok: false, error: 'rate-limited', retryAfterSeconds: 60 }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '60' },
    });
  }
  return new Response(JSON.stringify({ ok: false, error: 'unauthorized', detail: 'protected route requires Authorization: Bearer <INBOUND_API_KEY>' }), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  });
}

// Validate an inbound Twilio webhook (form POST) via the caller worker,
// which holds the Auth Token. Returns the parsed form + params on success,
// or a Response to return (403 bad signature, 502 validator unreachable,
// 503 validator/caller key not configured). The caller passes the returned
// form on — request.formData() is consumed by this call.
export async function validateTwilioWebhook(
  request: Request,
  callerKey: string | undefined,
  workerUrl: string | undefined,
): Promise<{ ok: true; form: FormData | null; params: Record<string, string> } | Response> {
  const fail = (status: number, error: string, detail?: string) =>
    new Response(JSON.stringify({ ok: false, error, ...(detail ? { detail } : {}) }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  if (!callerKey || !workerUrl) return fail(503, 'twilio-validation-not-configured', 'TWILIO_CALLER_KEY / TWILIO_WORKER_URL missing — cannot prove this webhook came from Twilio');
  const signature = request.headers.get('X-Twilio-Signature') || '';
  if (!signature) return fail(403, 'invalid-twilio-signature', 'missing X-Twilio-Signature header');
  const form = await request.formData().catch(() => null);
  const params: Record<string, string> = {};
  if (form) for (const [k, v] of form.entries()) params[k] = String(v);
  let res: globalThis.Response;
  try {
    res = await fetch(`${workerUrl.replace(/\/$/, '')}/twilio/validate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${callerKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ url: request.url, params, signature }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    return fail(502, 'twilio-validator-unreachable');
  }
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; valid?: boolean };
  if (!res.ok || !data.valid) return fail(403, 'invalid-twilio-signature', 'Twilio signature did not validate');
  return { ok: true, form, params };
}
