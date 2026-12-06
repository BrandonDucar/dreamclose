// Single writer — Durable Object per record (Leg E, P1, Dec 6 2026).
//
// THE PROBLEM (audit §3, RUNTIME-VERIFIED twice): the KV guard
// (guardSave) does NOT close the race. KV is eventually consistent with
// ~85 s propagation lag on this account, so the guard's re-read hits the
// same stale replica as the load, the witness check passes spuriously, and
// the stale save lands — a concurrent double-accept returned 200 to both
// sides but lost side B's yes; rapid checklist steps returned ok:true but
// were silently overwritten. The guard narrows the race window; it does
// not close it. Guard port alone will not close these races — they need a
// strongly-consistent single writer. The guard STAYS as defense-in-depth
// (its re-read now goes through the DO-backed getState, so a spurious
// pass is impossible while the lock is held).
//
// DESIGN (chosen on evidence): a Durable Object per record — NOT D1.
// - The mutations here are whole-record state machines (negotiation /
//   close / intro / chat session) with an appended receipt chain: load
//   state, validate against it, append an envelope, save state. The
//   correctness unit is the whole record, not a counter. A DO serializes
//   ALL operations on one record through a single event loop with
//   synchronous SQLite transactions, so two concurrent mutations to the
//   same record cannot interleave at all.
// - D1 was considered and rejected for the record writes: D1 atomic ops
//   fit counters/lists (and the counters below DO use atomic DO ops for
//   the same reason), but a whole-record RMW in D1 would need a
//   transaction + row lock + JSON merge per mutation — re-implementing a
//   lock on top of a database, with a second store to keep in sync. The
//   DO is the lock and the store in one place.
// - The pattern is already proven on this account: 6 DO namespaces, all
//   SQLite-backed (audit §1).
// - Counters (DreamConnect caps/stats) are the one place D1-style atomic
//   ops fit — they live in the same DO class as atomic counter RPCs on a
//   single reserved `__counters__` instance, so a cap check + increment
//   is one atomic step instead of read-increment-write.
//
// PROTOCOL (per record key, e.g. `neg:<id>`):
// - lock: the DO grants a 30 s lease and returns the authoritative state
//   (its SQLite copy). 423 while another writer holds the lease; the
//   worker retries with backoff. The lease check + set is one synchronous
//   SQLite block, so it cannot interleave.
// - The worker runs the existing op on the locked state, then commit:
//   the DO verifies the lease, stores the new state in SQLite, clears
//   the lease, and writes the state through to KV (best-effort replica
//   for the legacy read paths — DO storage is authoritative, so a failed
//   KV put never fails the commit).
// - Reads go DO-first, KV-fallback: every live record today exists only
//   in KV, so the first lock on a record seeds the DO from KV. No
//   migration, no cutover, no data movement — pre-existing chains keep
//   verifying exactly as before.
// - A crashed holder's lease expires after 30 s; a stale commit with a
//   dead lease is rejected (409). Orphaned envelope keys (written before
//   a failed commit) stay unreferenced in KV, exactly as under guardSave.

export interface SingleWriterEnv {
  KV?: KVNamespace;
  CONNECT_KV?: KVNamespace;
  SINGLE_WRITER?: DurableObjectNamespace;
}

export interface WriterEnv {
  // Optional by design: when the binding is absent (unit tests, local dev
  // without the binding) the helpers below degrade to the old KV-guard
  // behavior instead of throwing — the guard is the defense-in-depth layer
  // and still applies. Production ALWAYS has the binding (wrangler.toml);
  // degraded mode is never the deployed behavior, and it logs a warning
  // on first use so a missing binding is visible, not silent.
  SINGLE_WRITER?: DurableObjectNamespace;
  KV?: KVNamespace;
  CONNECT_KV?: KVNamespace;
}

let degradedWarned = false;
function degradedWarn(): void {
  if (degradedWarned) return;
  degradedWarned = true;
  console.error('single-writer: SINGLE_WRITER binding absent — degraded to KV-guard mode (races NOT closed). Set the binding in wrangler.toml.');
}

const LEASE_TTL_MS = 30_000;
const COUNTERS_ID = '__counters__';

type SqlRow = Record<string, string | number | ArrayBuffer | null>;

export class SingleWriter {
  private ctx: DurableObjectState;
  private kv: KVNamespace | undefined;

  constructor(ctx: DurableObjectState, env: SingleWriterEnv) {
    this.ctx = ctx;
    this.kv = env.KV ?? env.CONNECT_KV;
    this.ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, value TEXT, lease TEXT, expires_ms INTEGER)',
    );
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }

  private recordRow(key: string): SqlRow | undefined {
    const rows = this.ctx.storage.sql
      .exec('SELECT value, lease, expires_ms FROM records WHERE key = ?', key)
      .toArray() as SqlRow[];
    return rows[0];
  }

  private counterRow(key: string): SqlRow | undefined {
    const rows = this.ctx.storage.sql.exec('SELECT value FROM counters WHERE key = ?', key).toArray() as SqlRow[];
    return rows[0];
  }

  private setCounter(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO counters (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      value,
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const now = Date.now();
    try {
      if (request.method === 'GET' && url.pathname === '/get') {
        const key = url.searchParams.get('key');
        if (!key) return Response.json({ ok: false, error: 'key is required' }, { status: 400 });
        const row = this.recordRow(key);
        const value = row?.value === undefined || row?.value === null ? null : String(row.value);
        return Response.json({ ok: true, value });
      }

      if (request.method === 'POST' && url.pathname === '/lock') {
        const body = (await request.json().catch(() => ({}))) as { key?: string; ttlMs?: number };
        if (!body.key) return Response.json({ ok: false, error: 'key is required' }, { status: 400 });
        const row = this.recordRow(body.key);
        if (row?.lease && row.expires_ms !== null && (row.expires_ms as number) > now) {
          return Response.json({ ok: false, error: 'locked' }, { status: 423 });
        }
        const lease = crypto.randomUUID();
        const expires = now + (body.ttlMs ?? LEASE_TTL_MS);
        // Synchronous check-and-set: no await between the lease check above
        // and this write, so two concurrent locks cannot both be granted.
        this.ctx.storage.sql.exec(
          'INSERT INTO records (key, value, lease, expires_ms) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET lease = excluded.lease, expires_ms = excluded.expires_ms',
          body.key,
          row?.value ?? null,
          lease,
          expires,
        );
        const value = row?.value === undefined || row?.value === null ? null : String(row.value);
        return Response.json({ ok: true, lease, value });
      }

      if (request.method === 'POST' && url.pathname === '/commit') {
        const body = (await request.json().catch(() => ({}))) as { key?: string; lease?: string; value?: string };
        if (!body.key || !body.lease || body.value === undefined) {
          return Response.json({ ok: false, error: 'key, lease and value are required' }, { status: 400 });
        }
        const row = this.recordRow(body.key);
        if (!row || row.lease !== body.lease) {
          return Response.json({ ok: false, error: 'lease-mismatch' }, { status: 409 });
        }
        if (row.expires_ms !== null && (row.expires_ms as number) <= now) {
          return Response.json({ ok: false, error: 'lease-expired' }, { status: 409 });
        }
        this.ctx.storage.sql.exec(
          'UPDATE records SET value = ?, lease = NULL, expires_ms = NULL WHERE key = ?',
          body.value,
          body.key,
        );
        // KV write-through: best-effort replica. DO storage is
        // authoritative, so a failed KV put never fails the commit.
        if (this.kv) {
          try {
            await this.kv.put(body.key, body.value);
          } catch (e) {
            console.error('single-writer: KV write-through failed (DO state is authoritative)', body.key, e);
          }
        }
        return Response.json({ ok: true });
      }

      if (request.method === 'POST' && url.pathname === '/unlock') {
        const body = (await request.json().catch(() => ({}))) as { key?: string; lease?: string };
        if (!body.key || !body.lease) return Response.json({ ok: false, error: 'key and lease are required' }, { status: 400 });
        const row = this.recordRow(body.key);
        if (!row || !row.lease || row.lease === body.lease || (row.expires_ms !== null && (row.expires_ms as number) <= now)) {
          this.ctx.storage.sql.exec('UPDATE records SET lease = NULL, expires_ms = NULL WHERE key = ?', body.key);
          return Response.json({ ok: true });
        }
        return Response.json({ ok: false, error: 'lease-mismatch' }, { status: 409 });
      }

      if (request.method === 'POST' && url.pathname === '/counter-incr') {
        const body = (await request.json().catch(() => ({}))) as { key?: string; field?: string; delta?: number; base?: unknown };
        if (!body.key || !body.field || typeof body.delta !== 'number') {
          return Response.json({ ok: false, error: 'key, field and numeric delta are required' }, { status: 400 });
        }
        const row = this.counterRow(body.key);
        const obj = (row ? JSON.parse(String(row.value)) : (body.base ?? {})) as Record<string, unknown>;
        obj[body.field] = (typeof obj[body.field] === 'number' ? (obj[body.field] as number) : 0) + body.delta;
        const value = JSON.stringify(obj);
        this.setCounter(body.key, value);
        if (this.kv) {
          try {
            await this.kv.put(body.key, value);
          } catch (e) {
            console.error('single-writer: counter KV write-through failed (DO state is authoritative)', body.key, e);
          }
        }
        return Response.json({ ok: true, value: obj });
      }

      if (request.method === 'POST' && url.pathname === '/counter-check-incr') {
        const body = (await request.json().catch(() => ({}))) as {
          dayKey?: string;
          agentKey?: string;
          dayCap?: number;
          agentCap?: number;
        };
        if (!body.dayKey || !body.agentKey || typeof body.dayCap !== 'number' || typeof body.agentCap !== 'number') {
          return Response.json({ ok: false, error: 'dayKey, agentKey, dayCap and agentCap are required' }, { status: 400 });
        }
        // One synchronous block: the check and both increments are atomic,
        // so two concurrent jobs cannot both read N and both write N+1.
        const dayRow = this.counterRow(body.dayKey);
        const agentRow = this.counterRow(body.agentKey);
        const introsToday = dayRow ? (JSON.parse(String(dayRow.value)) as number) : 0;
        const agentLifetime = agentRow ? (JSON.parse(String(agentRow.value)) as number) : 0;
        if (introsToday >= body.dayCap) {
          return Response.json({
            ok: true,
            allowed: false,
            reason: `user daily intro cap reached (${body.dayCap}/day)`,
            introsToday,
            agentLifetime,
          });
        }
        if (agentLifetime >= body.agentCap) {
          return Response.json({
            ok: true,
            allowed: false,
            reason: `agent lifetime customer-intro cap reached (${body.agentCap})`,
            introsToday,
            agentLifetime,
          });
        }
        const nextDay = introsToday + 1;
        const nextAgent = agentLifetime + 1;
        this.setCounter(body.dayKey, JSON.stringify(nextDay));
        this.setCounter(body.agentKey, JSON.stringify(nextAgent));
        if (this.kv) {
          try {
            await this.kv.put(body.dayKey, JSON.stringify(nextDay));
            await this.kv.put(body.agentKey, JSON.stringify(nextAgent));
          } catch (e) {
            console.error('single-writer: cap KV write-through failed (DO state is authoritative)', body.dayKey, e);
          }
        }
        return Response.json({ ok: true, allowed: true, reason: 'within caps', introsToday: nextDay, agentLifetime: nextAgent });
      }

      return Response.json({ ok: false, error: 'unknown single-writer route' }, { status: 404 });
    } catch (e) {
      return Response.json({ ok: false, error: e instanceof Error ? e.message : 'single-writer error' }, { status: 500 });
    }
  }
}

// ---------------------------------------------------------------------------
// Worker-side client helpers (one DO stub per record key).
// ---------------------------------------------------------------------------

function stubFor(env: WriterEnv, key: string): DurableObjectStub {
  return env.SINGLE_WRITER!.get(env.SINGLE_WRITER!.idFromName(key));
}

function kvOf(env: WriterEnv): KVNamespace | undefined {
  return env.KV ?? env.CONNECT_KV;
}

async function rpc(stub: DurableObjectStub, path: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await stub.fetch(`https://single-writer${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Strongly-consistent read of a record's authoritative DO value (null if the DO never held it, or the binding is absent). */
export async function readRecord(env: WriterEnv, key: string): Promise<string | null> {
  if (!env.SINGLE_WRITER) {
    degradedWarn();
    return null;
  }
  const { status, data } = await rpc(stubFor(env, key), `/get?key=${encodeURIComponent(key)}`);
  if (status !== 200) return null;
  return (data.value as string | null) ?? null;
}

export interface AcquiredRecord {
  /** Null in degraded mode (no binding): commit/release become direct KV ops / no-ops. */
  stub: DurableObjectStub | null;
  lease: string;
  /** Authoritative DO value, or null when the DO never held this record (seed from KV). */
  value: string | null;
}

/**
 * Acquire the single-writer lease for a record key, retrying 423s with
 * backoff. Returns null when the lease could not be acquired (caller
 * answers a retryable 409 — the record changed concurrently). With no
 * binding, returns a degraded lock (stub null) so the caller proceeds
 * under the KV guard only.
 */
export async function acquireRecord(env: WriterEnv, key: string, attempts = 5): Promise<AcquiredRecord | null> {
  if (!env.SINGLE_WRITER) {
    degradedWarn();
    return { stub: null, lease: '', value: null };
  }
  const stub = stubFor(env, key);
  const delays = [100, 300, 700, 1500];
  for (let attempt = 0; attempt < attempts; attempt++) {
    const { status, data } = await rpc(stub, '/lock', { key });
    if (status === 200) {
      return { stub, lease: data.lease as string, value: (data.value as string | null) ?? null };
    }
    if (status !== 423) return null;
    if (attempt < attempts - 1) await sleep(delays[Math.min(attempt, delays.length - 1)]);
  }
  return null;
}

/** Commit a new record value under the lease. False when the lease is dead (caller must rebase). Degraded (no stub): direct KV put. */
export async function commitRecord(env: WriterEnv, stub: DurableObjectStub | null, key: string, lease: string, value: string): Promise<boolean> {
  if (!stub) {
    const kv = kvOf(env);
    if (!kv) return false;
    await kv.put(key, value);
    return true;
  }
  void env;
  const { status, data } = await rpc(stub, '/commit', { key, lease, value });
  return status === 200 && data.ok === true;
}

/** Release a lease without committing (op error / rebase / done-without-write). Never throws. Degraded: no-op. */
export async function releaseRecord(env: WriterEnv, stub: DurableObjectStub | null, key: string, lease: string): Promise<void> {
  void env;
  if (!stub) return;
  try {
    await rpc(stub, '/unlock', { key, lease });
  } catch {
    // A dead lease expires on its own; release is best-effort.
  }
}

/** Atomically increment a numeric field of a JSON-object counter (stats). Returns the object after the increment. Degraded (no binding): KV read-increment-write (racy — the old behavior). */
export async function counterIncr(
  env: WriterEnv,
  key: string,
  field: string,
  delta = 1,
  base?: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  if (!env.SINGLE_WRITER) {
    degradedWarn();
    const kv = kvOf(env);
    if (!kv) return null;
    const raw = await kv.get(key);
    const obj = (raw ? JSON.parse(raw) : (base ?? {})) as Record<string, unknown>;
    obj[field] = (typeof obj[field] === 'number' ? (obj[field] as number) : 0) + delta;
    await kv.put(key, JSON.stringify(obj));
    return obj;
  }
  const stub = stubFor(env, COUNTERS_ID);
  const { status, data } = await rpc(stub, '/counter-incr', { key, field, delta, base });
  if (status !== 200) return null;
  return data.value as Record<string, unknown>;
}

/**
 * Atomically check both cap counters and increment them when allowed.
 * Returns null only on a transport failure (caller treats it as blocked
 * and retries — never as allowed). Degraded (no binding): KV
 * read-check-write (racy — the old behavior).
 */
export async function counterCheckIncr(
  env: WriterEnv,
  dayKey: string,
  agentKey: string,
  dayCap: number,
  agentCap: number,
): Promise<{ allowed: boolean; reason: string; introsToday: number; agentLifetime: number } | null> {
  if (!env.SINGLE_WRITER) {
    degradedWarn();
    const kv = kvOf(env);
    if (!kv) return null;
    const introsToday = Number(JSON.parse((await kv.get(dayKey)) ?? '0'));
    const agentLifetime = Number(JSON.parse((await kv.get(agentKey)) ?? '0'));
    if (introsToday >= dayCap) {
      return { allowed: false, reason: `user daily intro cap reached (${dayCap}/day)`, introsToday, agentLifetime };
    }
    if (agentLifetime >= agentCap) {
      return { allowed: false, reason: `agent lifetime customer-intro cap reached (${agentCap})`, introsToday, agentLifetime };
    }
    await kv.put(dayKey, JSON.stringify(introsToday + 1));
    await kv.put(agentKey, JSON.stringify(agentLifetime + 1));
    return { allowed: true, reason: 'within caps', introsToday: introsToday + 1, agentLifetime: agentLifetime + 1 };
  }
  const stub = stubFor(env, COUNTERS_ID);
  const { status, data } = await rpc(stub, '/counter-check-incr', { dayKey, agentKey, dayCap, agentCap });
  if (status !== 200) return null;
  return {
    allowed: data.allowed as boolean,
    reason: data.reason as string,
    introsToday: data.introsToday as number,
    agentLifetime: data.agentLifetime as number,
  };
}
