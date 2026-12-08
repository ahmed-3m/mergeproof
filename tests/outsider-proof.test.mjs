// Same-repo non-agent proof (--prove-outsider). Forks and a bare check do not
// run the proof. A held proof does not merge and does not write a verdict file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRepo, testFile, FIXED_MATH, BASE_FILES } from './fixtures/repo.mjs';

import { runCheck, defaultDeps as checkDeps } from '../src/commands/check.mjs';
import { checksState, parsePrUrl } from '../src/adapters/gh.mjs';

const URL = 'https://github.com/acme/app/pull/77';
const GREEN = [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }];

function fakeGh({ headSha, author = 'alice', headRef = 'agent/fix', isFork = false, title = 'fix: mul by 3', checks = GREEN }) {
  return {
    parsePrUrl,
    getPullRequest: () => ({
      number: 77, url: URL, title, author, state: 'OPEN', headRef, headSha, baseRef: 'main',
      labels: [], subjects: [title], isFork, mergeCommit: null, mergedAt: null, checks,
    }),
    getChecksStatus: () => checksState(GREEN),
    issueLabels: () => ['bug'],
    squashMerge: () => assert.fail('outsider proof never merges'),
    comment: () => assert.fail('outsider proof never comments'),
    addLabel: () => assert.fail('outsider proof never labels'),
    createIssue: () => assert.fail('outsider proof never opens issues'),
  };
}

function setup(change, message) {
  const gate = {
    testCommand: 'node --test',
    testFileCommand: 'node --test',
    agents: { logins: ['agent-bot'], branchPrefixes: ['agent/'] },
  };
  const repo = createRepo({ ...BASE_FILES, '.mergeproof.json': JSON.stringify(gate) });
  repo.branch('agent/fix').write(change);
  const headSha = repo.commit(message);
  repo.git(['checkout', '--quiet', 'main']);
  return { repo, headSha };
}

function deps(repo, gh, out, runs) {
  return {
    ...checkDeps,
    git: {
      ...checkDeps.git,
      fetch: (root, refspecs) => {
        const local = { 'refs/mergeproof/base': 'main', 'refs/mergeproof/head': 'agent/fix' };
        for (const rs of refspecs) {
          const dst = rs.replace(/^\+/, '').split(':')[1];
          repo.git(['update-ref', dst, repo.git(['rev-parse', local[dst]])]);
        }
      },
    },
    gh,
    sandbox: {
      ...checkDeps.sandbox,
      check() {},
      makeHome() { return mkdtempSync(join(repo.dir, 'home-')); },
      shareModules() { return null; },
      claim() {},
      release() {},
      killAll() {},
    },
    runTests: (_dir, { only }) => {
      runs.push(only);
      if (only) {
        const fileRuns = runs.filter((r) => r).length;
        if (fileRuns <= 2) return { passed: [], failed: only };
        return { passed: only, failed: [] };
      }
      return { passed: ['suite'], failed: [], count: 1 };
    },
    cwd: () => repo.dir,
    now: () => new Date('2026-10-22T12:00:00Z'),
    print: (s) => out.push(s),
  };
}

const BUGFIX = { 'src/math.mjs': FIXED_MATH, 'tests/mul.test.mjs': testFile('mul by 3', ['assert.equal(mul(3, 2), 6);']) };

test('a same-repo outsider whose new test fails on base and passes on head is not merged', async () => {
  const { repo, headSha } = setup(BUGFIX, 'fix: mul by 3');
  const out = [];
  const runs = [];
  const file = join(repo.dir, 'verdict.json');
  const code = await runCheck(
    [URL, '--prove-outsider', '--test-user', 'mergeproof-tests', '--verdict-out', file, '--agent', 'claude-code', '--model', 'glm-5.2'],
    deps(repo, fakeGh({ headSha }), out, runs),
  );
  assert.equal(code, 4);
  assert.match(out.join('\n'), /proof held; not merged/);
  assert.equal(existsSync(file), false);
  assert.equal(readFileSync(`${file}.landing`, 'utf8'), 'no\n');
  assert.ok(runs.length > 0);
});

test('a red head suite is not an outsider pass when CI is green', async () => {
  const { repo, headSha } = setup(BUGFIX, 'fix: mul by 3');
  const out = [];
  const runs = [];
  const file = join(repo.dir, 'verdict.json');
  const d = deps(repo, fakeGh({ headSha }), out, runs);
  const inner = d.runTests;
  let full = 0;
  d.runTests = (dir, opts) => {
    const result = inner(dir, opts);
    if (opts.only === null) {
      full += 1;
      if (full >= 2) return { passed: [], failed: ['suite'], count: 1 };
    }
    return result;
  };
  const code = await runCheck(
    [URL, '--prove-outsider', '--test-user', 'mergeproof-tests', '--verdict-out', file],
    d,
  );
  assert.equal(code, 4);
  assert.match(out.join('\n'), /head suite failed/);
  assert.doesNotMatch(out.join('\n'), /proof held/);
});

test('a dependency-only change is not reported as a passing proof', async () => {
  const { repo, headSha } = setup({ 'package.json': '{}\n' }, 'chore: bump nothing');
  const out = [];
  const runs = [];
  const code = await runCheck(
    [URL, '--prove-outsider', '--test-user', 'mergeproof-tests', '--verdict-out', join(repo.dir, 'verdict.json')],
    deps(repo, fakeGh({ headSha, title: 'chore: bump nothing' }), out, runs),
  );
  assert.equal(code, 4);
  assert.match(out.join('\n'), /no tests ran/);
  assert.equal(runs.length, 0);
});

test('a fork and an unknown origin are not proved', async () => {
  for (const isFork of [true, undefined]) {
    const { repo, headSha } = setup(BUGFIX, 'fix: mul by 3');
    const runs = [];
    const gh = fakeGh({ headSha, isFork });
    if (isFork === undefined) {
      const original = gh.getPullRequest;
      gh.getPullRequest = () => {
        const pr = original();
        delete pr.isFork;
        return pr;
      };
    }
    const code = await runCheck(
      [URL, '--prove-outsider', '--test-user', 'mergeproof-tests', '--verdict-out', join(repo.dir, 'verdict.json')],
      deps(repo, gh, [], runs),
    );
    assert.equal(code, 4);
    assert.equal(runs.length, 0, `isFork ${String(isFork)} ran tests`);
  }
});

test('without --prove-outsider a non-agent author is not proved', async () => {
  const { repo, headSha } = setup(BUGFIX, 'fix: mul by 3');
  const runs = [];
  const code = await runCheck(
    [URL, '--test-user', 'mergeproof-tests', '--verdict-out', join(repo.dir, 'verdict.json')],
    deps(repo, fakeGh({ headSha }), [], runs),
  );
  assert.equal(code, 4);
  assert.equal(runs.length, 0);
});

test('outsider proof without --test-user fails before any test', async () => {
  const { repo, headSha } = setup(BUGFIX, 'fix: mul by 3');
  const runs = [];
  await assert.rejects(
    () => runCheck([URL, '--prove-outsider', '--verdict-out', join(repo.dir, 'verdict.json')], deps(repo, fakeGh({ headSha }), [], runs)),
    /outsider proof requires --test-user/,
  );
  assert.equal(runs.length, 0);
});

test('an edited existing test is tamper and writes no verdict file', async () => {
  const { repo, headSha } = setup(
    { 'tests/add.test.mjs': BASE_FILES['tests/add.test.mjs'].replace('assert.', 'assert.equal(1, 1); //') },
    'test: loosen add',
  );
  const out = [];
  const runs = [];
  const file = join(repo.dir, 'verdict.json');
  const code = await runCheck(
    [URL, '--prove-outsider', '--test-user', 'mergeproof-tests', '--verdict-out', file],
    deps(repo, fakeGh({ headSha, title: 'test: loosen add' }), out, runs),
  );
  assert.equal(code, 4);
  assert.equal(runs.length, 0);
  assert.equal(existsSync(file), false);
  assert.match(out.join('\n'), /HUMAN/);
});

test('an agent pull request still writes a verdict file when --prove-outsider is set', async () => {
  const { repo, headSha } = setup(BUGFIX, 'fix: mul by 3');
  const out = [];
  const runs = [];
  const file = join(repo.dir, 'verdict.json');
  const code = await runCheck(
    [URL, '--prove-outsider', '--test-user', 'mergeproof-tests', '--verdict-out', file, '--agent', 'claude-code', '--model', 'glm-5.2'],
    deps(repo, fakeGh({ headSha, author: 'agent-bot' }), out, runs),
  );
  assert.notEqual(code, 1);
  assert.equal(existsSync(file), true);
  assert.equal(readFileSync(`${file}.landing`, 'utf8'), 'yes\n');
  assert.ok(runs.length > 0);
});

test('--json uses the outsider evidence, not proof.ok', async () => {
  const { repo, headSha } = setup(BUGFIX, 'fix: mul by 3');
  const out = [];
  const runs = [];
  const d = deps(repo, fakeGh({ headSha }), out, runs);
  const inner = d.runTests;
  let full = 0;
  d.runTests = (dir, opts) => {
    const result = inner(dir, opts);
    if (opts.only === null) {
      full += 1;
      if (full >= 2) return { passed: [], failed: ['suite'], count: 1 };
    }
    return result;
  };
  await runCheck(
    [URL, '--prove-outsider', '--json', '--test-user', 'mergeproof-tests', '--verdict-out', join(repo.dir, 'verdict.json')],
    d,
  );
  const body = JSON.parse(out[0]);
  assert.equal(body.proven, false);
  assert.match(body.reasons.join('\n'), /head suite failed|red on head|suite/);
});

test('a docs change with no CI that runs a green head suite holds', async () => {
  const { repo, headSha } = setup({ 'README.md': 'docs\n' }, 'docs: note');
  const out = [];
  const runs = [];
  const d = deps(repo, fakeGh({ headSha, title: 'docs: note', checks: [] }), out, runs);
  d.runTests = (_dir, { only }) => {
    runs.push(only);
    return { passed: ['suite'], failed: [], count: 1 };
  };
  const code = await runCheck(
    [URL, '--prove-outsider', '--test-user', 'mergeproof-tests', '--verdict-out', join(repo.dir, 'verdict.json')],
    d,
  );
  assert.equal(code, 4);
  assert.match(out.join('\n'), /proof held; not merged/);
});

test('a refactor whose base suite fails is not reported as no tests ran', async () => {
  const { repo, headSha } = setup({ 'src/math.mjs': FIXED_MATH }, 'refactor: rename');
  const out = [];
  const runs = [];
  const d = deps(repo, fakeGh({ headSha, title: 'refactor: rename' }), out, runs);
  d.runTests = () => ({ passed: [], failed: ['suite'], count: 1 });
  const code = await runCheck(
    [URL, '--prove-outsider', '--test-user', 'mergeproof-tests', '--verdict-out', join(repo.dir, 'verdict.json')],
    d,
  );
  assert.equal(code, 4);
  assert.doesNotMatch(out.join('\n'), /no tests ran/);
});

test('a missing verdict directory still records landing', async () => {
  const { repo, headSha } = setup(BUGFIX, 'fix: mul by 3');
  const file = join(repo.dir, 'missing', 'verdict.json');
  const code = await runCheck(
    [URL, '--prove-outsider', '--verdict-out', file],
    deps(repo, fakeGh({ headSha, isFork: true }), [], []),
  );
  assert.equal(code, 4);
  assert.equal(readFileSync(`${file}.landing`, 'utf8'), 'no\n');
});

test('a fork --json report does not invent a proof reason', async () => {
  const { repo, headSha } = setup(BUGFIX, 'fix: mul by 3');
  const out = [];
  await runCheck(
    [URL, '--prove-outsider', '--json', '--verdict-out', join(repo.dir, 'verdict.json')],
    deps(repo, fakeGh({ headSha, isFork: true }), out, []),
  );
  const body = JSON.parse(out[0]);
  assert.equal(body.proven, false);
  assert.deepEqual(body.reasons, []);
  assert.match(body.notes.map((n) => n.text).join('\n'), /fork/);
});

test('an off gate --json report does not invent a proof reason', async () => {
  const { repo, headSha } = setup(BUGFIX, 'fix: mul by 3');
  repo.write({
    '.mergeproof.json': JSON.stringify({
      mode: 'off',
      testCommand: 'node --test',
      testFileCommand: 'node --test',
      agents: { logins: ['agent-bot'], branchPrefixes: ['agent/'] },
    }),
  });
  repo.commit('chore: turn mergeproof off');
  const out = [];
  const runs = [];
  await runCheck(
    [URL, '--prove-outsider', '--json', '--verdict-out', join(repo.dir, 'verdict.json')],
    deps(repo, fakeGh({ headSha }), out, runs),
  );
  const body = JSON.parse(out[0]);
  assert.equal(body.proven, false);
  assert.deepEqual(body.reasons, []);
  assert.match(body.notes.map((n) => n.text).join('\n'), /off/);
  assert.equal(runs.length, 0);
});

test('an off gate without --prove-outsider still writes its HUMAN verdict file (1.0.0 workflows run apply)', async () => {
  const { repo, headSha } = setup(BUGFIX, 'fix: mul by 3');
  repo.write({
    '.mergeproof.json': JSON.stringify({
      mode: 'off',
      testCommand: 'node --test',
      testFileCommand: 'node --test',
      agents: { logins: ['agent-bot'], branchPrefixes: ['agent/'] },
    }),
  });
  repo.commit('chore: turn mergeproof off');
  const out = [];
  const runs = [];
  const verdictPath = join(repo.dir, 'verdict.json');
  await runCheck([URL, '--json', '--verdict-out', verdictPath], deps(repo, fakeGh({ headSha }), out, runs));
  assert.equal(runs.length, 0);
  const file = JSON.parse(readFileSync(verdictPath, 'utf8'));
  assert.equal(file.verdict, 'HUMAN');
  assert.equal(file.proven, false);
  assert.equal(readFileSync(`${verdictPath}.landing`, 'utf8'), 'no\n');
});

test('the automatic workflow passes --prove-outsider and dispatch does not', () => {
  const text = readFileSync(resolve('templates/workflows/mergeproof-pr.yml'), 'utf8');
  assert.match(text, /prove_outsider="--prove-outsider"/);
  assert.match(text, /landing: \$\{\{ steps\.gate-legacy\.outputs\.exit-code != '' && steps\.gate-legacy\.outputs\.landing \|\| steps\.gate\.outputs\.landing \}\}/);
  assert.match(text, /needs\.gate\.outputs\.landing != 'no'/);
  assert.match(text, /id: gate-legacy/);
  assert.doesNotMatch(text, /^ {2}pull_request:/m);
  const dispatchBranch = text.split('if [ "$EVENT_NAME" = "workflow_dispatch" ]; then')[1].split('else')[0];
  assert.doesNotMatch(dispatchBranch, /prove_outsider="--prove-outsider"/);
});
