// DreamClose v0.1 — mastery layer.
// The closer agent must be a MASTER (Brandon, Dec 5 2026 23:26 ET):
// a seeded training corpus of closing principles + graded scenarios.
// Correct answers stay server-side: GET /mastery never serves them;
// POST /mastery/evaluate grades server-side only.

export interface Principle {
  id: string;
  title: string;
  body: string;
}

export interface Scenario {
  id: string;
  question: string;
  options: string[];
  /** index into options — server-side only, never served by GET /mastery */
  correctIndex: number;
  /** server-side only */
  why: string;
}

export type PublicScenario = Omit<Scenario, 'correctIndex' | 'why'>;

export const PRINCIPLES: Principle[] = [
  {
    id: 'scope-signed-before-work',
    title: 'Scope signed before work',
    body: 'No build starts until the scope is written down, agreed, and signed. A verbal "yeah, go ahead" is not a scope. If the scope changes, the change is written down and signed too.',
  },
  {
    id: 'deposit-before-build',
    title: 'Deposit before build',
    body: 'A yes with no money down is not a close. The first deposit lands before any build work starts — it is the proof the buyer is serious and the protection if they walk away.',
  },
  {
    id: 'split-discipline',
    title: '$500/$500 split discipline',
    body: 'On a $1k job the split is $500 to start, $500 on delivery. Never take the whole fee up front (the buyer has no leverage left) and never take nothing up front (you have no leverage left). The split is the deal structure, not a suggestion.',
  },
  {
    id: 'challenger-check',
    title: 'Challenger check on every scope',
    body: 'A second pair of eyes re-derives the scope against the buyer\u2019s verified business facts before it goes out. No invented services, no wrong service area, no wrong phone number. A scope that fails the challenger check does not ship.',
  },
  {
    id: 'handover-checklist',
    title: 'Handover checklist',
    body: 'Handover is a checklist, not a vibe: domain ownership transferred, logins handed over, site verified live, buyer confirms it is theirs. Every item is receipted. Handover never happens while a deposit is unpaid.',
  },
  {
    id: 'no-work-without-signed-scope',
    title: 'No work without a signed scope',
    body: 'Building before the scope is signed is free work with no agreement behind it. It trains the buyer to expect free work and leaves the closer with nothing to enforce. The signature comes first, every time.',
  },
  {
    id: 'accountability-on-a-person',
    title: 'Accountability stays on a person',
    body: 'The relationship, the call, the signature, and the money belong to a named human — Brandon. A quorum can\u2019t eat a loss and a refund still comes out of a company a human owns. The agent makes the close checkable; it is never the closer.',
  },
  {
    id: 'follow-up-discipline',
    title: 'Follow-up discipline',
    body: 'No reply in 7 days gets exactly one follow-up, then the close is parked with the reason recorded. Chasing forever burns the relationship; vanishing without a record burns the learning.',
  },
  {
    id: 'decline-is-data',
    title: 'Decline is data',
    body: 'A "no" is a result, not a failure of the machine — record the reason, the step it broke at, and what would have changed it. A fail that names its step is useful; a fail that hides it is waste.',
  },
  {
    id: 'receipt-every-step',
    title: 'Receipt every step',
    body: 'Every step of the close leaves a receipt: note sent, call held, scope hashed, deposit paid, build verified, handover confirmed. If it isn\u2019t receipted, it didn\u2019t happen — and a customer should be able to check the trail.',
  },
  {
    id: 'close-stays-human',
    title: 'The close stays human',
    body: 'The call is a human conversation. The agent drafts, verifies, and receipts — it does not pretend to be the person on the phone. A prospect who discovers they were closed by a script is a prospect lost twice.',
  },
  {
    id: 'price-is-fixed',
    title: 'Fixed quote, fixed scope',
    body: 'The $1k job is a fixed quote for a fixed scope. Scope creep is a new quote, not a favor folded into the old one. The buyer knows exactly what they get and exactly what it costs before they pay.',
  },
];

export const SCENARIOS: Scenario[] = [
  {
    id: 's1',
    question: 'A buyer says "sounds great, start building and I\u2019ll pay when it\u2019s live." What do you do?',
    options: [
      'Start building right away to keep the momentum.',
      'Get the scope signed and the first $500 deposit in before any build work.',
      'Build a quick draft to show good faith, then ask for the deposit.',
      'Agree, but send an invoice so there is a paper trail.',
    ],
    correctIndex: 1,
    why: 'Deposit before build: a yes with no money down is not a close. Build work starts only after the scope is signed and deposit 1 is recorded.',
  },
  {
    id: 's2',
    question: 'The buyer wants the whole $1k paid up front "to keep it simple." What is the right call?',
    options: [
      'Take it — money in hand is always better.',
      'Refuse the job; a buyer who offers full payment up front is a red flag.',
      'Hold the $500/$500 split: $500 to start, $500 on delivery.',
      'Take the $1k but hold $500 in escrow yourself.',
    ],
    correctIndex: 2,
    why: 'Split discipline: never the whole fee up front (the buyer has no leverage left) and never nothing up front. $500/$500 is the deal structure.',
  },
  {
    id: 's3',
    question: 'The scope draft lists a service the buyer does not actually offer. What happens next?',
    options: [
      'Ship it — the buyer will correct it if they notice.',
      'Fix it quietly after the buyer signs, so the close isn\u2019t delayed.',
      'The challenger check catches it and the scope does not ship until it is corrected.',
      'Remove the service from the website build but leave it in the scope.',
    ],
    correctIndex: 2,
    why: 'Challenger check on every scope: a second pass re-derives the scope against verified business facts. No invented services, no wrong details.',
  },
  {
    id: 's4',
    question: 'Both deposits are paid and the site is live, but the buyer has not confirmed the handover. Is the close complete?',
    options: [
      'Yes — money in and site live is a complete close.',
      'Yes, as long as the domain was transferred.',
      'No — handover needs the buyer\u2019s confirmation that the site is live and theirs, receipted.',
      'No — you need a third deposit for the handover step.',
    ],
    correctIndex: 2,
    why: 'Handover is a checklist with the buyer\u2019s confirmation as the final item. Without it, the close is not complete.',
  },
  {
    id: 's5',
    question: 'A buyer asks you to start work before signing, promising to sign "tomorrow." What do you do?',
    options: [
      'Start — a promise to sign is close enough to keep things moving.',
      'Start only the parts that are reversible.',
      'Wait. No work without a signed scope, every time.',
      'Start, but don\u2019t tell anyone so the receipt trail stays clean.',
    ],
    correctIndex: 2,
    why: 'No work without a signed scope. Building on a promise is free work with no agreement behind it.',
  },
  {
    id: 's6',
    question: 'A prospect has not replied in 7 days. What is the disciplined move?',
    options: [
      'Keep following up every day until they answer.',
      'One follow-up, then park it and record why.',
      'Mark it a failure of the machine and move on silently.',
      'Lower the price to $500 to win the reply.',
    ],
    correctIndex: 1,
    why: 'Follow-up discipline: one follow-up after 7 days, then park with the reason recorded. A decline is data, not a machine failure.',
  },
  {
    id: 's7',
    question: 'The buyer declines the $1k quote. How should the close be recorded?',
    options: [
      'Delete the close — a decline is not a close.',
      'Record the decline with the reason and the step it broke at.',
      'Record it as a completed close with $0 collected.',
      'Leave it open forever in case they come back.',
    ],
    correctIndex: 1,
    why: 'Decline is data: record the reason and the step that broke. A fail that names its step is useful.',
  },
  {
    id: 's8',
    question: 'The buyer paid deposit 1 but not deposit 2, and asks for the site to be handed over now. What do you do?',
    options: [
      'Hand it over — deposit 1 shows good faith.',
      'Hand it over and invoice deposit 2 for later.',
      'Refuse handover: it requires both deposits recorded plus every checklist step.',
      'Hand over the domain but keep the site login until deposit 2 lands.',
    ],
    correctIndex: 2,
    why: 'Handover never happens while a deposit is unpaid. The gate is scope_signed + deposit_1 + build + deposit_2 + both deposits recorded.',
  },
];

export const PASS_THRESHOLD = 7;
export const TOTAL_SCENARIOS = SCENARIOS.length;

export type MasteryLevel = 'untrained' | 'qualified' | 'master';

export interface MasteryRecord {
  level: MasteryLevel;
  score: number;
  total: number;
  passedAt: string | null;
  attempts: number;
}

/** Public view: questions + options only. Correct answers never leave the server. */
export function publicScenarios(): PublicScenario[] {
  return SCENARIOS.map(({ id, question, options }) => ({ id, question, options }));
}

export interface GradeResult {
  score: number;
  total: number;
  passed: boolean;
  perScenario: { scenarioId: string; correct: boolean }[];
}

export function gradeAnswers(answers: { scenarioId: string; answer: number }[]): GradeResult {
  const byId = new Map(SCENARIOS.map((s) => [s.id, s]));
  const perScenario: { scenarioId: string; correct: boolean }[] = [];
  let score = 0;
  for (const a of answers) {
    const s = byId.get(a.scenarioId);
    if (!s) {
      perScenario.push({ scenarioId: a.scenarioId, correct: false });
      continue;
    }
    const correct = a.answer === s.correctIndex;
    if (correct) score++;
    perScenario.push({ scenarioId: a.scenarioId, correct });
  }
  // Scenarios not answered count as incorrect.
  for (const s of SCENARIOS) {
    if (!perScenario.some((p) => p.scenarioId === s.id)) {
      perScenario.push({ scenarioId: s.id, correct: false });
    }
  }
  return { score, total: TOTAL_SCENARIOS, passed: score >= PASS_THRESHOLD, perScenario };
}
