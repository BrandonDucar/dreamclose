// DreamClose v0.1 — node tests (pure core + mastery, no Worker APIs).
// Bundle src/core.ts + src/mastery.ts with the esbuild binary at
// ~/workspace/dreamnet/cf-unused/node_modules/.bin/esbuild, import the bundle,
// assert. Run: node test/test.mjs

import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const dir = dirname(fileURLToPath(import.meta.url));
const root = join(dir, '..');
const bundlePath = join(dir, '.bundle-test.mjs');
const entryPath = join(dir, '.entry-test.ts');

const ESBUILD = '/home/hatch/workspace/dreamnet/cf-unused/node_modules/.bin/esbuild';

writeFileSync(
  entryPath,
  `export * from '../src/core.ts';\nexport * as mastery from '../src/mastery.ts';\n`,
);

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

try {
  execFileSync(ESBUILD, [entryPath, '--bundle', '--format=esm', `--outfile=${bundlePath}`], {
    stdio: 'pipe',
  });
  const mod = await import(bundlePath);
  const { canonicalize, sha256Hex, createEnvelope, verifyEnvelope, verifyChain } = mod;
  const { SCENARIOS, gradeAnswers, publicScenarios, PRINCIPLES, PASS_THRESHOLD } = mod.mastery;

  // 1. canonicalize is deterministic (key order independent)
  const a = canonicalize({ b: 1, a: { d: 4, c: 3 } });
  const b = canonicalize({ a: { c: 3, d: 4 }, b: 1 });
  check('canonicalize deterministic (key order independent)', a === b, a);

  // 2. sha256 known vector: sha256("abc")
  const abc = await sha256Hex('abc');
  check(
    'sha256 known vector',
    abc === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    abc,
  );

  // 3. envelope create -> verify round-trips
  const actor = { id: 'dreamclose', role: 'closer' };
  const env1 = await createEnvelope({
    receiptType: 'close.created',
    input: { scope: 'test scope' },
    output: { id: 'c-test' },
    parentDigest: null,
    priorReceiptHash: null,
    actor,
    artifactType: 'dreamclose.close',
    host: 'test.local',
  });
  const v1 = await verifyEnvelope(env1);
  check('envelope create->verify round-trips', v1.every((c) => c.ok), v1.filter((c) => !c.ok).map((c) => c.name).join(','));

  // 4. tampering with a payload fails verification
  const tampered = { ...env1, payload: { ...env1.payload, output: { id: 'c-forged' } } };
  const v2 = await verifyEnvelope(tampered);
  check('tampered payload fails verification', v2.some((c) => !c.ok), 'all checks passed on tampered envelope');

  // 5. chain with a broken parent link fails
  const env2 = await createEnvelope({
    receiptType: 'close.deposit',
    input: { which: 1, amount: 500 },
    output: { closeId: 'c-test', which: 1 },
    parentDigest: env1.envelopeDigest,
    priorReceiptHash: env1.envelopeDigest,
    actor,
    artifactType: 'dreamclose.close',
    host: 'test.local',
  });
  const broken = { ...env2, parentDigest: '0'.repeat(64) };
  const chainChecks = await verifyChain([env1, broken]);
  check('chain with broken parent link fails', chainChecks.some((c) => !c.ok), 'broken chain verified clean');
  const goodChain = await verifyChain([env1, env2]);
  check('good chain verifies', goodChain.every((c) => c.ok), goodChain.filter((c) => !c.ok).map((c) => c.name).join(','));

  // 6. mastery: corpus + scenarios present
  check('mastery corpus >= 10 principles', PRINCIPLES.length >= 10, `${PRINCIPLES.length} principles`);
  check('mastery scenarios = 8', SCENARIOS.length === 8, `${SCENARIOS.length} scenarios`);

  // 7. mastery eval grades correctly: 7/8 passes, 6/8 fails
  const allCorrect = SCENARIOS.map((s) => ({ scenarioId: s.id, answer: s.correctIndex }));
  const seven = allCorrect.slice(0, 7).concat([{ scenarioId: SCENARIOS[7].id, answer: (SCENARIOS[7].correctIndex + 1) % 4 }]);
  const six = allCorrect.slice(0, 6).concat([
    { scenarioId: SCENARIOS[6].id, answer: (SCENARIOS[6].correctIndex + 1) % 4 },
    { scenarioId: SCENARIOS[7].id, answer: (SCENARIOS[7].correctIndex + 1) % 4 },
  ]);
  const g7 = gradeAnswers(seven);
  const g6 = gradeAnswers(six);
  check('mastery 7/8 passes', g7.passed && g7.score === 7, `score=${g7.score} passed=${g7.passed}`);
  check('mastery 6/8 fails', !g6.passed && g6.score === 6, `score=${g6.score} passed=${g6.passed}`);
  check('pass threshold is 7', PASS_THRESHOLD === 7);

  // 8. GET /mastery public view leaks no answers
  const pub = publicScenarios();
  const hasCorrect = pub.some((s) => 'correctIndex' in s || 'why' in s);
  const hasCorrectKeyString = JSON.stringify(pub).includes('"correctIndex"') || JSON.stringify(pub).includes('"why"');
  check('GET /mastery leaks no correct answers', !hasCorrect && !hasCorrectKeyString);
  // (The word "why" legitimately appears inside an option string — "record why" —
  // so the check looks for the JSON keys, not the substring.)
  check('public scenarios keep questions + options', pub.every((s) => s.question && s.options.length >= 3));
} finally {
  try {
    unlinkSync(bundlePath);
  } catch {}
  try {
    unlinkSync(entryPath);
  } catch {}
}

if (failures > 0) {
  console.error(`\n${failures} test(s) FAILED`);
  process.exit(1);
}
console.log('\nAll node tests passed.');
