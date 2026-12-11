// DreamClose v0.1 — node tests (pure core + mastery, no Worker APIs).
// Bundle src/core.ts + src/mastery.ts with the esbuild binary at
// ~/workspace/dreamnet/cf-unused/node_modules/.bin/esbuild, import the bundle,
// assert. Run: node test/test.mjs

import { execFileSync } from 'node:child_process';
import fs, { writeFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const dir = dirname(fileURLToPath(import.meta.url));
const root = join(dir, '..');
const bundlePath = join(dir, '.bundle-test.mjs');
const entryPath = join(dir, '.entry-test.ts');

const binName = process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild';
const ESBUILD =
  process.env.ESBUILD ||
  [
    join(root, 'node_modules', '.bin', binName),
    process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'node_modules', 'wrangler', 'node_modules', '.bin', binName) : '',
    '/home/hatch/workspace/dreamnet/cf-unused/node_modules/.bin/esbuild',
  ].find((p) => p && fs.existsSync(p)) ||
  'esbuild';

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
    shell: process.platform === 'win32' && ESBUILD.endsWith('.cmd'),
  });
  const mod = await import(pathToFileURL(bundlePath).href);
  const { canonicalize, sha256Hex, createEnvelope, verifyEnvelope, verifyChain } = mod;
  const { SCENARIOS, gradeAnswers, publicScenarios, PRINCIPLES, PASS_THRESHOLD } = mod.mastery;

  // 1. canonicalize is deterministic (key order independent)
  const a = canonicalize({ b: 1, a: { d: 4, c: 3 } });
  const b = canonicalize({ a: { c: 3, d: 4 }, b: 1 });
  check('canonicalize deterministic (key order independent)', a === b, a);

  // 2b. P7: one canonical JSON (dreamnet.canonical-json.v1) — pinned vector.
  check('P7: canonical JSON version is pinned', mod.CANONICAL_JSON_VERSION === 'dreamnet.canonical-json.v1', String(mod.CANONICAL_JSON_VERSION));
  check(
    'P7: pinned test vector, both lines',
    canonicalize({ b: 1, a: { d: 4, c: 3 } }) === '{"a":{"c":3,"d":4},"b":1}' &&
      canonicalize({ z: [1, undefined, { b: 2, a: 1 }], a: undefined, n: 1.5, s: 'x' }) ===
        '{"n":1.5,"s":"x","z":[1,null,{"a":1,"b":2}]}',
  );
  check(
    'P7: canonicalize drops undefined like JSON.stringify (unified rule)',
    canonicalize({ a: 1, b: undefined }) === '{"a":1}' && canonicalize([1, undefined, 3]) === '[1,null,3]',
  );

  // 2c. P7: legacy chain (pre-unification fixture) still verifies.
  const { readFileSync } = await import('node:fs');
  const legacyFixture = JSON.parse(readFileSync(join(dir, 'legacy-chain.fixture.json'), 'utf8'));
  const legacyChecks = await verifyChain(legacyFixture.chain);
  check(
    'P7: legacy chain (pre-unification fixture) still verifies',
    legacyFixture.service === 'dreamclose' && legacyChecks.every((c) => c.ok),
    legacyChecks.filter((c) => !c.ok).map((c) => c.name).join(','),
  );

  // 2d. P7: FNV-1a re-hash envelope (spec §5; envelope only, no migration).
  // FNV-1a test helper (offset basis 2166136261, prime 16777619). The
  // envelope code never computes FNV-1a — it records the digest verbatim.
  const fnv1a = (str) => {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'fnv1a-' + (h >>> 0).toString(16).padStart(8, '0');
  };
  const legacyBytes = JSON.stringify({ input: { scope: 'old close' }, output: { id: 'old-c1' } });
  const rehashSource = {
    originalReceiptDigest: fnv1a(legacyBytes),
    originalReceiptHashAlgorithm: 'FNV-1a',
    originalReceiptLocation: 'cas:legacy/old-c1',
    originalReceiptBytes: legacyBytes,
    originalInput: { scope: 'old close' },
    originalOutput: { id: 'old-c1' },
    migrationNote: 'FNV-1a → SHA-256 unification (test migration, 2026-12-06)',
  };
  const { envelope: rehashEnv, detail: rehashDetail } = await mod.createRehashEnvelope({
    source: rehashSource,
    parentDigest: null,
    priorReceiptHash: null,
    actor: { id: 'dreamclose', role: 'closer' },
    artifactType: 'dreamclose.close',
    host: 'test.local',
  });
  check('P7: re-hash envelope type + verbatim original digest', rehashEnv.receiptType === 'fnv1a-rehash' && rehashDetail.originalReceiptDigest === rehashSource.originalReceiptDigest);
  const rehashChecks = await mod.verifyRehashEnvelope(rehashEnv, rehashSource);
  check('P7: re-hash envelope verifies against its source', rehashChecks.every((c) => c.ok), rehashChecks.filter((c) => !c.ok).map((c) => c.name).join(','));
  // The envelope never validates the FNV-1a digest: a wrong FNV-1a string
  // still verifies (verbatim recording only — the SHA-256 fields are the evidence).
  const wrongFnv = { ...rehashSource, originalReceiptDigest: 'fnv1a-deadbeef' };
  const { envelope: rehashEnv2 } = await mod.createRehashEnvelope({
    source: wrongFnv,
    parentDigest: null,
    priorReceiptHash: null,
    actor: { id: 'dreamclose', role: 'closer' },
    artifactType: 'dreamclose.close',
    host: 'test.local',
  });
  const rehashChecks2 = await mod.verifyRehashEnvelope(rehashEnv2, wrongFnv);
  check('P7: wrong FNV-1a digest still verifies (recorded, never validated)', rehashChecks2.every((c) => c.ok), rehashChecks2.filter((c) => !c.ok).map((c) => c.name).join(','));
  // But tampered source BYTES must fail: the SHA-256 re-hash is the evidence.
  const tamperedSource = { ...rehashSource, originalReceiptBytes: legacyBytes + ' ' };
  const rehashChecks3 = await mod.verifyRehashEnvelope(rehashEnv, tamperedSource);
  check('P7: tampered source bytes fail the re-hash check', rehashChecks3.some((c) => !c.ok), 'all checks passed on tampered bytes');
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

  // 6. FP-3: handoff receipt type verifies as a chain genesis.
  const envH = await createEnvelope({
    receiptType: 'close.handoff_received',
    input: { introId: 'i1' },
    output: { closeId: 'c-handoff-i1', introId: 'i1', status: 'open' },
    parentDigest: null,
    priorReceiptHash: null,
    actor,
    artifactType: 'dreamclose.close',
    host: 'test.local',
  });
  const vH = await verifyEnvelope(envH);
  check('handoff receipt type verifies as a chain genesis', vH.every((c) => c.ok), vH.filter((c) => !c.ok).map((c) => c.name).join(','));

  // 7. mastery: corpus + scenarios present
  check('mastery corpus >= 10 principles', PRINCIPLES.length >= 10, `${PRINCIPLES.length} principles`);
  check('mastery scenarios = 8', SCENARIOS.length === 8, `${SCENARIOS.length} scenarios`);

  // 8. mastery eval grades correctly: 7/8 passes, 6/8 fails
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

  // 9. GET /mastery public view leaks no answers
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
