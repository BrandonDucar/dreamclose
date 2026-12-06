# DreamClose v0.1

**Boardy opens, DreamClose closes, with receipts.**

A live close pipeline as a Cloudflare Worker: create a close, accept a
DreamTerms term sheet by digest, record $500/$500 deposits, walk the
checklist to handover — every step receipted as a SHA-256 GitRiver envelope
in KV, with a server-side chain verifier. The closer agent must be a
**master**: a seeded training corpus + graded scenarios gate close creation.

## Status

v0.1. Unsigned receipts (`signature: null`) — Ed25519 signing is a later
step, per the receipt-unification spec. Never faked.

Close #001 (Brian Chobot / Navy Blue Pool Service) is seeded as **HOLD**,
never a live close: NAVY BLUE POOL SERVICE, LLC is administratively
dissolved since 09/23/2022 (Sunbiz L12000102596). Hold until Boardy confirms
Brian's current operating name.

## Endpoints

All JSON unless noted. State in KV: envelopes under `env:<digest>`,
close state under `close:<id>`, mastery record under `mastery`.

| Method & path | What it does |
|---|---|
| `GET /` | Single-page HTML UI for the pipeline |
| `POST /closes` | Create a close `{ seller:{name,contact?}, buyer:{name,contact?}, scope, price, deposit1Amount?, deposit2Amount? }`. Defaults $500/$500 on a $1k job. **Gated:** mastery `qualified` or higher, else 409 `mastery-required` |
| `POST /closes/:id/terms` | Accept a DreamTerms term sheet by digest `{ termSheetDigest (64 hex), source? }`. Recorded honestly: `externalChainVerified:false` — the digest is cited, not verified; verification happens at the DreamTerms service |
| `POST /closes/:id/deposits` | Record a deposit `{ which:1\|2, amount, reference? }`. Amount must equal the configured split amount, else 400 |
| `POST /closes/:id/checklist` | Record a checklist step `{ step:'scope_signed'\|'deposit_1'\|'build'\|'deposit_2'\|'handover', note? }`. Order enforced: `deposit_1` needs deposit 1 recorded, `deposit_2` needs deposit 2, `handover` needs all prior steps + both deposits — otherwise 409 with the missing items |
| `GET /closes/:id` | Full close state + receipt chain |
| `GET /closes/:id/verify` | Re-verify server-side: re-derive every digest, walk parent links, plus semantic checks. Returns `{ verified, chainLength, checks:[{name,ok,detail}] }` |
| `POST /closes/seed-001` | Idempotent seed of Close #001 (Brian Chobot) as `hold`. Exempt from the mastery gate — it is a record, not a live close |
| `GET /mastery` | Corpus + scenarios (questions + options, **no correct answers**) + current mastery level |
| `POST /mastery/evaluate` | Grade server-side `{ answers:[{scenarioId, answer}] }`. Pass threshold 7/8. Stores mastery record: `master` requires a pass **plus** 3 completed closes — recorded honestly, never faked |
| `POST /voice/call` | Place a Twilio voice call `{ to:E.164, message, closeId }` via the `verity-twilio-caller` worker. Recipient must be a party to the close or Brandon (+15613378933), else 403. Records a `close.voice_call` receipt with the Twilio sid + status |
| `GET /voice/status/:sid` | Proxy to the Twilio worker's call status |
| `POST /voice/inbound` | Twilio inbound-call webhook: returns TwiML greeting + Gather |
| `POST /voice/sms` | Always 503 `sms-blocked-a2p-10dlc` — SMS is blocked (Twilio error 30034, A2P 10DLC registration needed). Never attempted |

## Receipts

Envelope conventions copied from DreamTerms (`dreamterms.receipt.v1` →
`dreamclose.receipt.v1`): canonical JSON (sorted keys), SHA-256 via
`crypto.subtle`, `inputHash` / `outputHash` / `priorReceiptHash` /
`parentDigest` / `envelopeDigest`, chassis literals
`appendOnly:true, authorityGranted:false, executionAllowed:false,
remoteDelivered:false, visibility:'PRIVATE'`, `signature:null`.

Receipt types: `close.created`, `close.terms_accepted`, `close.deposit`,
`close.checklist`, `close.seed`, `close.mastery`, `close.voice_call`.

## Voice / Twilio

- Number: +1 (561) 765-6601, via the `verity-twilio-caller` worker
  (`https://twilio.dreamnet.ink`).
- Secret `TWILIO_CALLER_KEY` (bearer key for that worker) is set via
  `wrangler secret put` — never in code. Until it is set, `/voice/call`
  returns 503 `voice not configured`.
- **Rule:** no real call to anyone but Brandon without his explicit go —
  product flows call only users who opted into the product. Never place a
  real call during testing; test the guards with invalid recipients instead.
- **SMS is blocked** (Twilio 30034, A2P 10DLC). Do not work around it.
- Pointing Twilio's voice webhook at `POST /voice/inbound` is a console
  step for Brandon.

## Deploy

```sh
cd ~/workspace/dreamnet/dreamclose-v01
python3 ~/workspace/dreamnet/cf-unused/run_cf.py wrangler deploy
# secret (stdin redirect only — never print the key):
python3 ~/workspace/dreamnet/cf-unused/run_cf.py wrangler secret put TWILIO_CALLER_KEY \
  < ~/workspace/dreamnet/twilio-caller/.caller-key
```

`wrangler.toml` carries no `[vars]` on purpose: `wrangler deploy` syncs
`[vars]` and would wipe dashboard variables not present locally. Secrets
only via `wrangler secret put`.

## KV eventual consistency

Cloudflare KV reads are eventually consistent across the edge: a write from
one request may not be visible to the very next request. **Measured live
Dec 6, 2026: a deposit write took ~85s to become visible to a checklist
call** (deposit 2 written 04:35:15 UTC, checklist 409'd on a stale replica
until 04:36:40). Worse, KV has no compare-and-swap, so a handler that loads
a stale close state and saves it blindly **erases newer writes** — observed
live the same night: a `scope_signed` save clobbered a just-recorded
deposit 1, which vanished from the chain (live TEST close c-9ba813d1).
The worker therefore:
- retries a failed precondition with backoff (~10s) before believing it,
  and retries missing envelope keys on the verify path;
- guards every close mutation with `guardSave`: the chain head is a
  freshness witness — the save lands only if the stored head still equals
  the parent the new envelope was built on (or already carries our
  envelope); otherwise the op is redone on the fresh state (`mutateClose`,
  up to 3 attempts). An orphaned envelope key from a rebased attempt stays
  in KV, unreferenced;
- the UI auto-retries 409s. Residual lag beyond the server window is a
  retryable 409 (the response names the missing items) — retry the step,
  do not treat it as a failed close.
Local `wrangler dev --local` is strongly consistent, so this only shows up
live.

```sh
node test/test.mjs   # node tests: canonicalize, sha256 vector, envelope
                     # round-trip, tamper failure, broken chain, mastery grading
```

E2E (local dev + curl): eval → create → terms → deposit 1 → scope_signed →
deposit_1 → build → deposit 2 → deposit_2 → handover → verify true;
handover-without-deposits → 409; seed-001 → hold.

## The close sequence (from the spec)

Note → call → scope + fixed quote → challenger check → sign + deposit
($500/$500) → build → handover. Every step leaves a receipt. A yes with
no money down is not a close. A decline is data: record the reason and the
step it broke at.
