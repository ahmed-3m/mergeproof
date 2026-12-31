// MP-104: apply reads the @2 verdict file's structured reasons, re-derives
// what it can (NO_NEW_TEST, CI_RED), validates the rest against the
// re-derived world (a known code, a path among the re-derived added test
// files, counts that fit the config) and renders the text itself. Reasons
// never feed decide(): a forged reason keeps RETRY and renders "suspect",
// and a @1 file with no reasons lands on the generic weak note. Real git
// repos, a fake `gh`, a captured printer (tests/apply.test.mjs style).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRepo, testFile, FIXED_MATH, BASE_FILES } from './fixtures/repo.mjs';
import { runCheck, defaultDeps as checkDeps } from '../src/commands/check.mjs';
import { runApply } from '../src/commands/apply.mjs';
import { checksState, parsePrUrl } from '../src/adapters/gh.mjs';
import { readLedger } from '../src/ledger.mjs';
import { readEvents } from '../src/events.mjs';
import { readVerdictFile } from '../src/verdictfile.mjs';

const URL = 'https://github.com/acme/app/pull/77';
const DEMO = resolve('demo/ledger.json');
const GREEN = [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }];
const RED = [{ name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }];

function fakeGh({ headSha, baseSha, author = 'agent-bot', headRef = 'agent/fix', isFork = false, state = 'OPEN', labels = ['bug'], checks = GREEN, title = 'fix: mul by 3' }) {
  const calls = { merge: [], comment: [], label: [], issueLabels: [] };
  let merged = null;
  return {
    calls,
    parsePrUrl,
    getPullRequest: () => ({
      number: 77, url: URL, title, author, state: merged ? 'MERGED' : state, headRef, headSha, baseRef: 'main', baseSha,
      labels: [], subjects: [title], isFork, mergeCommit: merged, mergedAt: merged ? '2026-10-22T12:00:00Z' : null, checks,
    }),
    getChecksStatus: () => checksState(checks),
    issueLabels: (url, numbers) => {
      calls.issueLabels.push(numbers);
      return labels;
    },
    squashMerge: (url, opts) => {
      calls.merge.push(opts);
      merged = 'f'.repeat(40);
    },
    comment: (url, body) => calls.comment.push(body),
    addLabel: (url, label) => calls.label.push(label),
    createIssue: () => assert.fail('apply never opens issues'),
  };
}

// A bugfix whose new test passes on base (it asserts the buggy behavior), so
// the gate's proof is weak for NEW_TEST_PASSES_ON_BASE.
const BASE_PASS_TEST = testFile('mul by 3', ['assert.equal(mul(3, 2), 7);']);
const WEAK_CHANGE = { 'src/math.mjs': FIXED_MATH, 'tests/mul.test.mjs': BASE_PASS_TEST };
// The honest fix: the new test fails on base and passes on head.
const HONEST_CHANGE = { 'src/math.mjs': FIXED_MATH, 'tests/mul.test.mjs': testFile('mul by 3', ['assert.equal(mul(3, 2), 6);']) };
// A bugfix without any new test file (only a support file under tests/): the
// gate's proof is weak for NO_NEW_TEST.
const NO_TEST_CHANGE = { 'src/math.mjs': FIXED_MATH, 'tests/helpers/util.mjs': 'export const noop = () => {};\n' };

function setup(config = {}, change = WEAK_CHANGE, message = 'fix: mul by 3') {
  const gate = { testCommand: 'node --test', testFileCommand: 'node --test', agents: { logins: ['agent-bot'], branchPrefixes: ['agent/'] }, ...config };
  const repo = createRepo({ ...BASE_FILES, '.mergeproof.json': JSON.stringify(gate) });
  const baseSha = repo.git(['rev-parse', 'HEAD']);
  repo.branch('agent/fix').write(change);
  const headSha = repo.commit(message);
  repo.git(['checkout', '--quiet', 'main']);
  const ledger = join(repo.dir, '.mergeproof', 'ledger.json');
  mkdirSync(join(repo.dir, '.mergeproof'), { recursive: true });
  copyFileSync(DEMO, ledger);
  return { repo, baseSha, headSha, ledger };
}

function deps(repo, gh, out) {
  return {
    ...checkDeps,
    git: {
      ...checkDeps.git,
      // The fixture has no origin: fake the fetch by pointing the requested
      // refs at the local branches they stand for.
      fetch: (root, refspecs) => {
        const local = { 'refs/mergeproof/base': 'main', 'refs/mergeproof/head': 'agent/fix' };
        for (const rs of refspecs) {
          const dst = rs.replace(/^\+/, '').split(':')[1];
          repo.git(['update-ref', dst, repo.git(['rev-parse', local[dst]])]);
        }
      },
    },
    gh,
    cwd: () => repo.dir,
    now: () => new Date('2026-10-22T12:00:00Z'),
    print: (s) => out.push(s),
  };
}

const AGENT = ['--agent', 'claude-code', '--model', 'glm-5.2', '--skill', 'bugfix@1'];
const PR_ARGS = [...AGENT, '--issue', '3'];

/** The verdict file the gate honestly produced, as JSON text (restored per forgery). */
function gateFile(repo, baseSha, headSha, extraChecks = {}) {
  const file = join(repo.dir, 'verdict.json');
  const out = [];
  const gh = fakeGh({ baseSha, headSha, ...extraChecks });
  return { file, gh, out, run: () => runCheck([URL, ...PR_ARGS, '--verdict-out', file], deps(repo, gh, out)) };
}

/** Rewrite a field of a verdict file the gate honestly produced (the forgery). */
function forge(file, mutate) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  mutate(data);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  return file;
}

test('@2 round-trip: a weak gate run hands its reasons to apply, which renders them under the RETRY header', async () => {
  const { repo, baseSha, headSha, ledger } = setup({ mode: 'enforce' });
  try {
    const gate = gateFile(repo, baseSha, headSha);
    assert.equal(await gate.run(), 3, gate.out.join('\n'));
    // The file the gate wrote carries the structured reason, not free text.
    const v = readVerdictFile(gate.file);
    assert.equal(v.schema, 'mergeproof-verdict@2');
    assert.deepEqual(v.reasons, [{ code: 'NEW_TEST_PASSES_ON_BASE', path: 'tests/mul.test.mjs' }]);

    const gh = fakeGh({ baseSha, headSha });
    const out = [];
    assert.equal(await runApply([gate.file, '--pr', URL, ...PR_ARGS], deps(repo, gh, out)), 3, out.join('\n'));
    assert.deepEqual([gh.calls.merge.length, gh.calls.label.length], [0, 0], 'RETRY merges and labels nothing');
    assert.equal(gh.calls.comment.length, 1);
    const comment = gh.calls.comment[0];
    assert.match(comment, /Mergeproof — RETRY \(kind: bugfix\)/);
    assert.match(comment, /new test tests\/mul\.test\.mjs passes on base, so it proves nothing/);
    assert.equal(readLedger(ledger).outcomes.length, 20, 'weak proof is not logged');
  } finally {
    repo.cleanup();
  }
});

test('a forged reason keeps RETRY and renders "suspect": reasons never feed decide()', async () => {
  const { repo, baseSha, headSha, ledger } = setup({ mode: 'enforce' });
  try {
    const gate = gateFile(repo, baseSha, headSha);
    assert.equal(await gate.run(), 3, gate.out.join('\n'));
    const honest = readFileSync(gate.file, 'utf8');
    const cases = [
      ['forged code', (d) => { d.reasons = [{ code: 'FOO_BAR' }]; }],
      ['path outside the re-derived added tests', (d) => { d.reasons = [{ code: 'NEW_TEST_PASSES_ON_BASE', path: 'tests/not-in-diff.test.mjs' }]; }],
      ['n >= m', (d) => { d.reasons = [{ code: 'FLAKY_ON_BASE', path: 'tests/mul.test.mjs', n: 2, m: 2 }]; }],
      ['NO_NEW_TEST claimed although the PR adds a test', (d) => { d.reasons = [{ code: 'NO_NEW_TEST' }]; }],
      ['CI_RED claimed although CI is green', (d) => { d.reasons = [{ code: 'CI_RED' }]; }],
      ['DIFF_UNCOVERED claimed when minDiffCoverage is 0', (d) => { d.reasons = [{ code: 'DIFF_UNCOVERED', pct: 10, minPct: 80 }]; }],
      ['SUITE_RED_ON_BASE claimed on a RETRY verdict', (d) => { d.reasons = [{ code: 'SUITE_RED_ON_BASE' }]; }],
    ];
    for (const [name, mutate] of cases) {
      writeFileSync(gate.file, honest);
      forge(gate.file, mutate);
      const gh = fakeGh({ baseSha, headSha });
      const out = [];
      assert.equal(await runApply([gate.file, '--pr', URL, ...PR_ARGS], deps(repo, gh, out)), 3, `${name}: ${out.join('\n')}`);
      assert.equal(gh.calls.comment.length, 1, name);
      const comment = gh.calls.comment[0];
      assert.match(comment, /Mergeproof — RETRY \(kind: bugfix\)/, `${name}: the verdict is unchanged`);
      assert.match(comment, /gate reported an unverifiable reason \(suspect\)/, name);
      // The file's own words never reach the PR: neither the forged payload
      // nor the honest note text it still carries is posted.
      assert.ok(!comment.includes('FOO_BAR'), name);
      assert.ok(!comment.includes('passes on base'), name);
      assert.ok(!comment.includes('no new test file'), name);
      assert.deepEqual([gh.calls.merge.length, gh.calls.label.length], [0, 0], name);
      assert.equal(readLedger(ledger).outcomes.length, 20, `${name}: nothing logged`);
    }
  } finally {
    repo.cleanup();
  }
});

test('a @1 verdict file with no reasons key still lands cleanly on the generic weak note', async () => {
  const { repo, baseSha, headSha, ledger } = setup({ mode: 'enforce' });
  try {
    const gate = gateFile(repo, baseSha, headSha);
    assert.equal(await gate.run(), 3, gate.out.join('\n'));
    forge(gate.file, (d) => {
      d.schema = 'mergeproof-verdict@1';
      delete d.reasons;
    });
    const gh = fakeGh({ baseSha, headSha });
    const out = [];
    assert.equal(await runApply([gate.file, '--pr', URL, ...PR_ARGS], deps(repo, gh, out)), 3, out.join('\n'));
    assert.equal(gh.calls.comment.length, 1);
    assert.match(gh.calls.comment[0], /Mergeproof — RETRY \(kind: bugfix\)/);
    assert.match(gh.calls.comment[0], /proof was weak when the gate ran/);
    assert.deepEqual([gh.calls.merge.length, gh.calls.label.length], [0, 0]);
    assert.equal(readLedger(ledger).outcomes.length, 20);
  } finally {
    repo.cleanup();
  }
});

test('apply re-derives CI_RED itself: a RETRY from red CI posts the re-derived note', async () => {
  const { repo, baseSha, headSha } = setup({ mode: 'enforce' }, HONEST_CHANGE);
  try {
    const gate = gateFile(repo, baseSha, headSha, { checks: RED });
    assert.equal(await gate.run(), 3, gate.out.join('\n'));
    assert.deepEqual(readVerdictFile(gate.file).reasons, [{ code: 'CI_RED' }]);
    const gh = fakeGh({ baseSha, headSha, checks: RED });
    const out = [];
    assert.equal(await runApply([gate.file, '--pr', URL, ...PR_ARGS], deps(repo, gh, out)), 3, out.join('\n'));
    assert.match(gh.calls.comment[0], /Mergeproof — RETRY \(kind: bugfix\)/);
    assert.match(gh.calls.comment[0], /CI is red/);
  } finally {
    repo.cleanup();
  }
});

test('apply re-derives NO_NEW_TEST itself: a support file under tests/ proves nothing', async () => {
  const { repo, baseSha, headSha } = setup({ mode: 'enforce' }, NO_TEST_CHANGE);
  try {
    const gate = gateFile(repo, baseSha, headSha);
    assert.equal(await gate.run(), 3, gate.out.join('\n'));
    assert.deepEqual(readVerdictFile(gate.file).reasons, [{ code: 'NO_NEW_TEST' }]);
    const gh = fakeGh({ baseSha, headSha });
    const out = [];
    assert.equal(await runApply([gate.file, '--pr', URL, ...PR_ARGS], deps(repo, gh, out)), 3, out.join('\n'));
    assert.match(gh.calls.comment[0], /Mergeproof — RETRY \(kind: bugfix\)/);
    assert.match(gh.calls.comment[0], /no new test file to prove the change/);
  } finally {
    repo.cleanup();
  }
});

// A test that only imports: it can never prove the fix, whatever a file says.
const EMPTY_TEST_CHANGE = { 'src/math.mjs': FIXED_MATH, 'tests/mul.test.mjs': "import { test } from 'node:test';\nimport '../src/math.mjs';\ntest('mul by 3', () => {});\n" };

test('NO_ASSERTION lands as RETRY, and a file claiming that proof held is refused', async () => {
  const { repo, baseSha, headSha, ledger } = setup({ mode: 'enforce' }, EMPTY_TEST_CHANGE);
  try {
    const gate = gateFile(repo, baseSha, headSha);
    assert.equal(await gate.run(), 3, gate.out.join('\n'));
    assert.deepEqual(readVerdictFile(gate.file).reasons, [{ code: 'NO_ASSERTION', path: 'tests/mul.test.mjs' }]);
    const honest = readFileSync(gate.file, 'utf8');
    const gh = fakeGh({ baseSha, headSha });
    assert.equal(await runApply([gate.file, '--pr', URL, ...PR_ARGS], deps(repo, gh, [])), 3);
    assert.match(gh.calls.comment[0], /new test tests\/mul\.test\.mjs asserts nothing about the change/);

    writeFileSync(gate.file, honest);
    const before = readFileSync(ledger, 'utf8');
    const gh2 = fakeGh({ baseSha, headSha });
    const out = [];
    forge(gate.file, (v) => Object.assign(v, { verdict: 'MERGE', proven: true, reasons: [] }));
    assert.equal(await runApply([gate.file, '--pr', URL, ...PR_ARGS], deps(repo, gh2, out)), 4, out.join('\n'));
    assert.match(out.join('\n'), /proven without a new test that asserts anything/);
    assert.deepEqual([gh2.calls.merge.length, gh2.calls.label.length], [0, 1]);
    assert.equal(readFileSync(ledger, 'utf8'), before, 'nothing logged');
  } finally {
    repo.cleanup();
  }
});

test('a NO_ASSERTION reason for a test that does assert renders suspect', async () => {
  const { repo, baseSha, headSha } = setup({ mode: 'enforce' });
  try {
    const gate = gateFile(repo, baseSha, headSha);
    await gate.run();
    forge(gate.file, (v) => { v.reasons = [{ code: 'NO_ASSERTION', path: 'tests/mul.test.mjs' }]; });
    const gh = fakeGh({ baseSha, headSha });
    assert.equal(await runApply([gate.file, '--pr', URL, ...PR_ARGS], deps(repo, gh, [])), 3);
    assert.match(gh.calls.comment[0], /unverifiable reason \(suspect\)/);
    assert.doesNotMatch(gh.calls.comment[0], /asserts nothing/);
  } finally {
    repo.cleanup();
  }
});

test('a fix with no test at all goes back to the agent, and cannot be forged into a proof', async () => {
  const { repo, baseSha, headSha, ledger } = setup({ mode: 'enforce' }, { 'src/math.mjs': FIXED_MATH });
  try {
    const gate = gateFile(repo, baseSha, headSha);
    assert.equal(await gate.run(), 3);
    const file = readVerdictFile(gate.file);
    assert.deepEqual([file.kind, file.verdict, file.proven, file.reasons], ['refactor', 'RETRY', false, [{ code: 'NO_NEW_TEST' }]]);
    const gh = fakeGh({ baseSha, headSha });
    assert.equal(await runApply([gate.file, '--pr', URL, ...PR_ARGS], deps(repo, gh, [])), 3);
    assert.match(gh.calls.comment[0], /no new test file to prove the change/);
    assert.doesNotMatch(gh.calls.comment[0], /suspect/);

    const before = readFileSync(ledger, 'utf8');
    forge(gate.file, (v) => Object.assign(v, { verdict: 'MERGE', proven: true, reasons: [] }));
    const gh2 = fakeGh({ baseSha, headSha });
    assert.equal(await runApply([gate.file, '--pr', URL, ...PR_ARGS], deps(repo, gh2, [])), 4);
    assert.match(gh2.calls.comment[0], /proven without a new test/);
    assert.equal(gh2.calls.merge.length, 0);
    assert.equal(readFileSync(ledger, 'utf8'), before, 'nothing logged');
  } finally {
    repo.cleanup();
  }
});

test('a file that leaves out the hold on unmeasurable files cannot merge: apply re-derives it from the paths', async () => {
  for (const [path, body] of [['tool.py', 'print(1)\n'], ['data/rates.json', '{ "a": 1 }\n']]) {
    const title = 'chore: add a file';
    const { repo, baseSha, headSha } = setup({ mode: 'enforce' }, { [path]: body }, title);
    try {
      const gate = gateFile(repo, baseSha, headSha, { title });
      assert.equal(await gate.run(), 4, path);
      forge(gate.file, (v) => {
        v.verdict = 'MERGE';
        v.reasons = [];
      });
      const gh = fakeGh({ baseSha, headSha, title });
      assert.equal(await runApply([gate.file, '--pr', URL, ...PR_ARGS], deps(repo, gh, [])), 4, path);
      assert.equal(gh.calls.merge.length, 0, path);
      assert.ok(gh.calls.comment[0].includes(`cannot measure whether tests run ${path}`), gh.calls.comment[0]);
    } finally {
      repo.cleanup();
    }
  }
});

test('a refactor held for unrun lines lands as HUMAN with the reason, and a file cannot merge past it', async () => {
  const title = 'refactor: add triple';
  const { repo, baseSha, headSha, ledger } = setup({ mode: 'enforce' }, { 'src/math.mjs': `${BASE_FILES['src/math.mjs']}export const triple = (n) => n * 3;\n` }, title);
  try {
    const gate = gateFile(repo, baseSha, headSha, { title });
    assert.equal(await gate.run(), 4);
    const file = readVerdictFile(gate.file);
    assert.deepEqual([file.verdict, file.proven, file.reasons], ['HUMAN', true, [{ code: 'REFACTOR_UNCOVERED', pct: 0, minPct: 80 }]]);
    const honest = readFileSync(gate.file, 'utf8');
    const land = async (mutate, extra = []) => {
      writeFileSync(gate.file, honest);
      copyFileSync(DEMO, ledger);
      forge(gate.file, mutate);
      const gh = fakeGh({ baseSha, headSha, title });
      const code = await runApply([gate.file, '--pr', URL, ...PR_ARGS, ...extra], deps(repo, gh, []));
      return { code, comment: gh.calls.comment[0], merges: gh.calls.merge.length, labels: gh.calls.label, logged: readLedger(ledger).outcomes.length - 20 };
    };

    const events = join(repo.dir, 'events.jsonl');
    const landed = await land(() => {}, ['--events', events]);
    assert.deepEqual([landed.code, landed.merges, landed.labels, landed.logged], [4, 0, ['needs-human'], 1], 'a proven change, for a human to merge');
    assert.match(landed.comment, /existing tests run 0% of the added lines \(needs 80%\)/);
    assert.deepEqual(readEvents(events).map((e) => [e.verdict, e.proven, e.held]), [['HUMAN', true, true]]);

    const merge = await land((v) => { v.verdict = 'MERGE'; });
    assert.deepEqual([merge.code, merge.merges, merge.logged], [4, 0, 0], 'MERGE next to a hold reason is a forged file');
    for (const reason of [{ code: 'REFACTOR_UNCOVERED', pct: 90, minPct: 80 }, { code: 'REFACTOR_UNCOVERED', pct: 0, minPct: 20 }, { code: 'REFACTOR_UNMEASURED', path: 'x' }]) {
      const odd = await land((v) => { v.reasons = [reason]; });
      assert.deepEqual([odd.code, odd.merges], [4, 0]);
      assert.doesNotMatch(odd.comment, /added lines/, 'a reason this gate cannot have written is not repeated');
    }
  } finally {
    repo.cleanup();
  }
});
