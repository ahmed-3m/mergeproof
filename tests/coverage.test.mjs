// Diff-line coverage (proof.minDiffCoverage): the pure parser and merger in
// src/coverage.mjs, then the whole gate on real git repos — a refactor or
// feature whose tests never execute the added code is a weak proof (RETRY),
// and an honest change whose tests do still merges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { addedLineNumbers, coveredLinesFromV8, computeDiffCoverage, measureAddedLines, minPercent, refactorHold } from '../src/coverage.mjs';
import { createRepo, testFile, FIXED_MATH, BASE_FILES } from './fixtures/repo.mjs';
import { evaluate, defaultDeps } from '../src/commands/check.mjs';
import { parseConfig } from '../src/config.mjs';
import { addedLines, changedFiles, diff } from '../src/adapters/git.mjs';
import { readLedger } from '../src/ledger.mjs';

const SEEDED = readLedger(resolve('demo/ledger.json'));
const CAN_STRIP = typeof nodeModule.stripTypeScriptTypes === 'function';
const UNCOVERED_NOTE = /diff line coverage is \d+% \(needs 80%\)/;

test('addedLineNumbers reads multi-file, multi-hunk diffs, with or without context', () => {
  const withContext = [
    'diff --git a/src/one.mjs b/src/one.mjs',
    'index 111..222 100644',
    '--- a/src/one.mjs',
    '+++ b/src/one.mjs',
    '@@ -1,4 +1,5 @@',
    ' keep1', // context: head line 1
    '-old1',
    '+new1', // added: head line 2
    ' keep2', // context: head line 3
    '+new2', // added: head line 4
    ' keep3', // context: head line 5
    '@@ -10,2 +12,3 @@',
    ' keepA', // context: head line 12
    '+inserted', // added: head line 13
    ' keepB', // context: head line 14
    'diff --git a/gone.txt b/gone.txt',
    'deleted file mode 100644',
    '--- a/gone.txt',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-bye',
    'diff --git a/two.js b/two.js',
    '--- a/two.js',
    '+++ b/two.js',
    '@@ -0,0 +1,2 @@',
    '+const a = 1;',
    '+const b = 2;',
  ].join('\n');
  assert.deepEqual(addedLineNumbers(withContext), { 'src/one.mjs': [2, 4, 13], 'two.js': [1, 2] }, 'deleted files are ignored');

  // -U0: no context lines at all, and a hunk count of 1 may be omitted.
  const u0 = ['+++ b/src/three.mjs', '@@ -3 +3 @@', '-was', '+now', '@@ -9,2 +10 @@', '+at ten'].join('\n');
  assert.deepEqual(addedLineNumbers(u0), { 'src/three.mjs': [3, 10] });
  assert.deepEqual(addedLineNumbers(''), {});
});

// A module with one function the tests call and one they never do, plus a
// brand-new file nothing imports: the three states diff coverage must tell
// apart (executed, defined but dead, never even loaded).
const LIVE = [
  'export function used(x) {',
  '  return x + 1;',
  '}',
  '',
  '// the tests never call this one',
  'export function dead(x) {',
  '  return x * 2;',
  '}',
  '',
].join('\n');
const DEAD = ['export const value = 1;', '', '// dead code', 'export function never() {', '  return 2;', '}', ''].join('\n');

// A V8 script entry for `text` with one range per function: the module range
// [0, length) plus, for each named function, its range and call count.
function v8For(root, path, counts) {
  const text = LIVE; // only live.mjs is ever turned into V8 data here
  const ranges = [{ startOffset: 0, endOffset: text.length, count: 1 }];
  for (const [name, count] of Object.entries(counts)) {
    const at = text.indexOf(`function ${name}`);
    const end = text.indexOf('}', text.indexOf('return', at)) + 1;
    ranges.push({ startOffset: at, endOffset: end, count });
  }
  return { url: pathToFileURL(join(root, path)).href, functions: [{ functionName: '', ranges }] };
}

function coverageRoot() {
  const root = mkdtempSync(join(tmpdir(), 'mp-cov-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'live.mjs'), LIVE);
  writeFileSync(join(root, 'src', 'dead.mjs'), DEAD);
  return root;
}

test('coveredLinesFromV8: the innermost range decides; node: and node_modules never count', () => {
  const root = coverageRoot();
  try {
    const blobs = [
      {
        result: [
          v8For(root, 'src/live.mjs', { used: 4, dead: 0 }),
          { url: 'node:internal/modules/run_main', functions: [{ ranges: [{ startOffset: 0, endOffset: 99, count: 1 }] }] },
        ],
      },
    ];
    const byFile = coveredLinesFromV8(blobs, root);
    const live = byFile['src/live.mjs'];
    assert.ok(live, 'the repo file is kept');
    // executable: lines 1,2 (used) and 6,7 (dead); 3/8 are lone '}', 4 blank, 5 a comment
    assert.deepEqual([...live.executable].sort((a, b) => a - b), [1, 2, 6, 7]);
    assert.deepEqual([...live.covered].sort((a, b) => a - b), [1, 2], 'dead() has count 0, however deep the outer ranges run');
    assert.ok(!('node:internal/modules/run_main' in byFile), 'node internals are dropped');
    assert.ok(!byFile['src/dead.mjs'], 'a file nothing loaded has no entry at all');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('coveredLinesFromV8 merges test processes: covered by any run counts', () => {
  const root = coverageRoot();
  try {
    // node --test spawns one process per file: each blob is one process, and
    // only together do the two runs execute both functions.
    const blobs = [{ result: [v8For(root, 'src/live.mjs', { used: 2, dead: 0 })] }, { result: [v8For(root, 'src/live.mjs', { used: 0, dead: 5 })] }];
    const live = coveredLinesFromV8(blobs, root)['src/live.mjs'];
    assert.deepEqual([...live.covered].sort((a, b) => a - b), [1, 2, 6, 7]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('coveredLinesFromV8: inline untaken sub-branches do not mark an executed line uncovered', () => {
  const root = mkdtempSync(join(tmpdir(), 'mp-cov-inline-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    const src = [
      'export function cond(x) {',
      '  if (x < 0) return -1;',
      '  const f = () => 99;',
      '  return x > 0 ? x : -x;',
      '}',
      '',
    ].join('\n');
    writeFileSync(join(root, 'src', 'inline.mjs'), src);
    const fnStart = src.indexOf('function cond');
    const fnEnd = src.lastIndexOf('}') + 1;
    const guardStart = src.indexOf('return -1;');
    const arrowStart = src.indexOf('() => 99');
    const elseStart = src.indexOf(': -x');
    const blobs = [
      {
        result: [
          {
            url: pathToFileURL(join(root, 'src', 'inline.mjs')).href,
            functions: [
              { functionName: '', ranges: [{ startOffset: 0, endOffset: src.length, count: 1 }] },
              {
                functionName: 'cond',
                ranges: [
                  { startOffset: fnStart, endOffset: fnEnd, count: 1 },
                  { startOffset: guardStart, endOffset: guardStart + 'return -1;'.length, count: 0 },
                  { startOffset: elseStart, endOffset: elseStart + ': -x'.length, count: 0 },
                ],
              },
              { functionName: 'f', ranges: [{ startOffset: arrowStart, endOffset: arrowStart + '() => 99'.length, count: 0 }] },
            ],
          },
        ],
      },
    ];
    const inline = coveredLinesFromV8(blobs, root)['src/inline.mjs'];
    assert.deepEqual([...inline.executable].sort((a, b) => a - b), [1, 2, 3, 4]);
    assert.deepEqual([...inline.covered].sort((a, b) => a - b), [1, 2, 3, 4]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('computeDiffCoverage: added executable lines only, unimported files count as uncovered', () => {
  const root = coverageRoot();
  try {
    const v8Coverage = [{ result: [v8For(root, 'src/live.mjs', { used: 4, dead: 0 })] }];
    const input = (over = {}) => ({
      addedLinesByFile: { 'src/live.mjs': [1, 2, 4, 6, 7], 'src/dead.mjs': [1, 2, 3, 4, 5] },
      sourceFiles: ['src/live.mjs', 'src/dead.mjs'],
      v8Coverage,
      repoRoot: root,
      ...over,
    });
    // live: 4 added executable (1,2,6,7), 2 covered. dead: never loaded, so
    // its added executable lines (1,4,5 — not the blank or the comment) are
    // all uncovered. 2/7 covered.
    assert.deepEqual(computeDiffCoverage(input()), { total: 7, covered: 2, ratio: 2 / 7 });
    // Only changed source files count: drop dead.mjs and the ratio recovers.
    assert.deepEqual(computeDiffCoverage(input({ sourceFiles: ['src/live.mjs'] })), { total: 4, covered: 2, ratio: 0.5 });
    // Nothing executable added → ratio is 1, never a failure.
    assert.deepEqual(computeDiffCoverage(input({ addedLinesByFile: { 'src/live.mjs': [3, 4, 5] } })), { total: 0, covered: 0, ratio: 1 });
    assert.deepEqual(computeDiffCoverage(input({ sourceFiles: [] })), { total: 0, covered: 0, ratio: 1 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A ~20-line uncalled function: enough added executable lines that a covered
// one or two elsewhere cannot reach 80%.
const GOLDBACH = [
  '',
  '// A sieve the tests never call.',
  'export function goldbach(n) {',
  '  const sieve = new Array(n + 1).fill(true);',
  '  for (let i = 2; i * i <= n; i++) {',
  '    if (!sieve[i]) continue;',
  '    for (let j = i * i; j <= n; j += i) sieve[j] = false;',
  '  }',
  '  const primes = [];',
  '  for (let i = 2; i <= n; i++) {',
  '    if (sieve[i]) primes.push(i);',
  '  }',
  '  for (let a = 0; a < primes.length; a++) {',
  '    for (let b = a; b < primes.length; b++) {',
  '      if (primes[a] + primes[b] === n) return [primes[a], primes[b]];',
  '    }',
  '  }',
  '  return null;',
  '}',
  '',
].join('\n');

function coverageRepo() {
  const repo = createRepo(undefined, { proof: { minDiffCoverage: 0.8 } });
  const baseSha = repo.git(['rev-parse', 'HEAD']);
  const config = parseConfig(repo.git(['show', `${baseSha}:.mergeproof.json`]));
  const gate = (change, message, labels = []) => {
    repo.git(['checkout', '--quiet', '-B', 'agent/work', baseSha]);
    repo.write(change);
    const headSha = repo.commit(message);
    repo.git(['checkout', '--quiet', 'main']);
    return evaluate(
      {
        root: repo.dir, baseSha, headSha, config,
        claims: { subjects: [message] }, ci: null, issueLabels: labels,
        agent: 'claude-code', model: 'glm-5.2', ledger: SEEDED,
      },
      defaultDeps,
    );
  };
  return { repo, gate };
}

test('a refactor adding a function the suite never calls is a weak proof', () => {
  const { repo, gate } = coverageRepo();
  try {
    // The demo ledger trusts refactor, so without the coverage floor this is
    // a MERGE; with it, the 20 added executable lines never execute.
    const result = gate({ 'src/math.mjs': BASE_FILES['src/math.mjs'] + GOLDBACH }, 'refactor: add goldbach');
    const why = JSON.stringify(result.verdict);
    assert.equal(result.verdict.kind, 'refactor', why);
    assert.equal(result.verdict.verdict, 'RETRY', why);
    assert.ok(result.verdict.notes.some((n) => UNCOVERED_NOTE.test(n.text)), why);
    assert.deepEqual(result.proof.reasons, [{ code: 'DIFF_UNCOVERED', pct: 0, minPct: 80 }], why);
    assert.equal(repo.git(['worktree', 'list']).split('\n').length, 1, 'proof worktrees are cleaned up');
  } finally {
    repo.cleanup();
  }
});

test('a feature whose new test never calls the new code is a weak proof too', () => {
  const { repo, gate } = coverageRepo();
  try {
    // The new test is honest about the bug (fails on base, passes on head)
    // but proves nothing about src/fib.mjs, which nothing ever imports.
    const result = gate(
      { 'src/math.mjs': FIXED_MATH, 'src/fib.mjs': GOLDBACH, 'tests/fib.test.mjs': testFile('mul by 3', ['assert.equal(mul(3, 2), 6);']) },
      'feat: fib',
    );
    const why = JSON.stringify(result.verdict);
    assert.equal(result.verdict.kind, 'feature', why);
    assert.equal(result.verdict.verdict, 'RETRY', why);
    assert.ok(result.verdict.notes.some((n) => UNCOVERED_NOTE.test(n.text)), why);
    assert.ok(result.proof.reasons.some((r) => r.code === 'DIFF_UNCOVERED' && r.pct < 80 && r.minPct === 80), why);
    assert.equal(repo.git(['worktree', 'list']).split('\n').length, 1, 'proof worktrees are cleaned up');
  } finally {
    repo.cleanup();
  }
});

test('honest changes whose tests execute the new code still merge', () => {
  const { repo, gate } = coverageRepo();
  try {
    // Bugfix: the changed line runs in the new test (and the old suite).
    const bugfix = gate(
      { 'src/math.mjs': FIXED_MATH, 'tests/mul.test.mjs': testFile('mul by 3', ['assert.equal(mul(3, 2), 6);']) },
      'fix: mul by 3',
      ['bug'],
    );
    assert.equal(bugfix.verdict.verdict, 'MERGE', JSON.stringify(bugfix.verdict));
    assert.equal(bugfix.proof.ok, true);

    // The same with an image beside it; code in a file named like one is not an image.
    const beside = (body) => gate({ 'src/math.mjs': FIXED_MATH, 'src/x.png': body, 'tests/mul.test.mjs': testFile('mul by 3', ['assert.equal(mul(3, 2), 6);']) }, 'fix: mul by 3', ['bug']);
    assert.equal(beside('\0\n\n\n').verdict.verdict, 'MERGE');
    assert.equal(beside('module.exports = () => {\n  const a = 1;\n  return a;\n};\n').verdict.verdict, 'RETRY');

    // Refactor: the rewritten line runs in the existing suite.
    const refactor = gate(
      { 'src/math.mjs': BASE_FILES['src/math.mjs'].replace('return a + b;', 'return [a, b].reduce((x, y) => x + y, 0);') },
      'refactor: add via reduce',
    );
    const why = JSON.stringify(refactor.verdict);
    assert.equal(refactor.verdict.kind, 'refactor', why);
    assert.equal(refactor.verdict.verdict, 'MERGE', why);
    assert.ok(refactor.verdict.notes.every((n) => n.ok), why);
    assert.equal(repo.git(['worktree', 'list']).split('\n').length, 1, 'proof worktrees are cleaned up');
  } finally {
    repo.cleanup();
  }
});

test('minDiffCoverage is off by default: an uncalled function never fails a proof, minRefactorCoverage holds it', () => {
  // The demo ledger trusts refactor. Without the diff floor the proof holds,
  // so this is a human's call (HUMAN), not the agent's to redo (RETRY).
  const repo = createRepo();
  try {
    const baseSha = repo.git(['rev-parse', 'HEAD']);
    repo.branch('agent/refactor').write({ 'src/math.mjs': BASE_FILES['src/math.mjs'] + GOLDBACH });
    const headSha = repo.commit('refactor: add goldbach');
    const result = evaluate(
      {
        root: repo.dir, baseSha, headSha,
        config: parseConfig(repo.git(['show', `${baseSha}:.mergeproof.json`])),
        claims: { subjects: ['refactor: add goldbach'] }, ci: null, issueLabels: [],
        agent: 'claude-code', model: 'glm-5.2', ledger: SEEDED,
      },
      defaultDeps,
    );
    assert.equal(result.verdict.verdict, 'HUMAN', JSON.stringify(result.verdict));
    assert.equal(result.verdict.notes[0].text, 'existing tests run 0% of the added lines (needs 80%)');
    assert.deepEqual(result.proof.reasons, []);
    assert.equal(result.proof.ok, true);
  } finally {
    repo.cleanup();
  }
});

// --- proof.minRefactorCoverage: existing tests must run what a refactor adds ---

function measure(files, scripts, added = null) {
  const root = mkdtempSync(join(tmpdir(), 'mergeproof-measure-'));
  try {
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), text);
    }
    const url = (p) => pathToFileURL(join(root, p)).href;
    const result = scripts.map(([p, end, ranges = []]) => ({
      url: url(p),
      functions: [{ ranges: [{ startOffset: 0, endOffset: typeof end === 'function' ? end(url(p)) : end, count: 1 }] }, ...ranges.map(([startOffset, endOffset, count]) => ({ ranges: [{ startOffset, endOffset, count }] }))],
    }));
    const sourceFiles = Object.keys(files).filter((p) => p.startsWith('src/'));
    const addedLinesByFile = added ?? Object.fromEntries(sourceFiles.map((p) => [p, files[p].split('\n').map((_, i) => i + 1)]));
    return measureAddedLines({ addedLinesByFile, sourceFiles, v8Coverage: [{ result }], repoRoot: root });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('measureAddedLines only trusts coverage of the text on disk', () => {
  const text = 'export const a = 1;\n';
  const files = { 'src/a.mjs': text, 'tests/a.test.mjs': text };
  const seen = (scripts, f = files) => {
    const m = measure(f, scripts);
    return [m.covered, m.total, m.measured];
  };
  assert.deepEqual(seen([['src/a.mjs', text.length]]), [1, 1, true]);
  assert.deepEqual(seen([['tests/a.test.mjs', text.length]]), [0, 1, true], 'a file nothing loaded is 0%, not unknown');
  assert.deepEqual(seen([]), [0, 1, false], 'no data at all: not a Node runner');
  assert.deepEqual(seen([['src/a.mjs', text.length + 900], ['tests/a.test.mjs', text.length + 900]]), [0, 1, false], 'vitest runs a rewritten copy');
  assert.deepEqual(seen([['src/a.mjs', text.length + 900], ['tests/a.test.mjs', text.length]]), [0, 1, false], 'only the source was transformed');
  assert.deepEqual(seen([['src/a.mjs', text.length + 900], ['src/a.mjs', text.length]]), [1, 1, true], 'one process ran it as written');
  // Node's own type stripping keeps the offsets and appends a sourceURL comment.
  const stripped = (url) => text.length + `\n\n//# sourceURL=${url}`.length;
  // A Node without the stripper (18) cannot tell which lines it erases: a hold.
  assert.deepEqual(seen([['src/a.ts', stripped]], { 'src/a.ts': text }), CAN_STRIP ? [1, 1, true] : [0, 1, false]);
  assert.deepEqual(seen([['src/a.mjs', stripped]], { 'src/a.mjs': text }), [0, 1, false]);
  // Nothing executable added: there is nothing to run.
  assert.equal(measure({ 'src/a.mjs': '// note\n\n' }, []).measured, true);
  assert.equal(measure(files, [], {}).measured, true);
});

test('measureAddedLines: code dressed as a comment still counts, comments never do', () => {
  const lines = (src, added) => measure({ 'src/a.mjs': src }, [['src/a.mjs', src.length, [[src.indexOf('() =>'), src.lastIndexOf('1') + 1, 0]]]], { 'src/a.mjs': added });
  assert.deepEqual(lines('/*\n// */ export const f = () => 1; /*\n*/\n', [2]), { total: 1, covered: 0, ratio: 0, measured: true });
  assert.deepEqual(lines('const s = `\n// ${(() => 1)}\n`;\n', [2]), { total: 1, covered: 0, ratio: 0, measured: true });
  for (const jsx of ['// {run()}', '// <Run />']) {
    assert.deepEqual(measure({ 'src/v.js': `${jsx}\n` }, []), { total: 1, covered: 0, ratio: 0, measured: false }, `${jsx} is live code in JSX`);
  }
  assert.equal(measure({ 'src/v.js': '// a note\n' }, []).total, 0);
  const padded = `/* pad\n${'pad\n'.repeat(20)}*/\nexport const f = () => 1;\n`;
  assert.deepEqual(lines(padded, padded.split('\n').map((_, i) => i + 1)), { total: 1, covered: 0, ratio: 0, measured: true }, 'padding does not dilute');
  for (const unit of ['/*', '`', "'\\", '/*\'`"']) {
    const start = Date.now();
    measure({ 'src/a.mjs': unit.repeat(200_000) }, []);
    assert.ok(Date.now() - start < 5000, `a long line of ${unit} is scanned in one pass`);
  }
  for (const newline of ['\r', '\u2028', '\u2029']) assert.equal(lines(`// x${newline}export const f = () => 1;\n`, [1]).measured, false);
  assert.equal(lines('// x\r\nexport const f = () => 1;\r\n', [1]).measured, true, 'CRLF is an ordinary line end');
});

test('measureAddedLines: a diff that shows fewer lines than git counts is not measured', () => {
  const v8Coverage = [];
  const input = { sourceFiles: ['src/a.mjs'], v8Coverage, repoRoot: tmpdir(), addedLinesByFile: {} };
  assert.equal(measureAddedLines({ ...input, addedCounts: { 'src/a.mjs': 3 } }).measured, false);
  assert.equal(measureAddedLines({ ...input, addedCounts: { 'src/a.mjs': NaN } }).measured, false);
  assert.equal(measureAddedLines({ ...input, addedCounts: { 'src/a.mjs': 0 } }).measured, true);
});

test('measureAddedLines: a link in place of a source file, dangling or not, is not measured', () => {
  const root = mkdtempSync(join(tmpdir(), 'mergeproof-link-'));
  try {
    mkdirSync(join(root, 'real'));
    // Junctions need no privilege on Windows; elsewhere the type is ignored.
    symlinkSync(join(root, 'real'), join(root, 'live.mjs'), 'junction');
    symlinkSync(join(root, 'gone'), join(root, 'dangling.mjs'), 'junction');
    const measured = (f, lines) => measureAddedLines({ sourceFiles: [f], v8Coverage: [], repoRoot: root, addedLinesByFile: { [f]: lines } }).measured;
    assert.equal(measured('live.mjs', [1]), false);
    assert.equal(measured('dangling.mjs', [1]), false);
    assert.equal(measured('absent.mjs', [1]), false, 'lines were added to a file that is not there');
    assert.equal(measured('absent.mjs', []), true, 'a deleted file');
    const ratio = (f) => computeDiffCoverage({ sourceFiles: [f], v8Coverage: [], repoRoot: root, addedLinesByFile: { [f]: [1] } }).ratio;
    assert.deepEqual(['live.mjs', 'dangling.mjs'].map(ratio), [0, 0], 'minDiffCoverage counts the link as not run');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('measureAddedLines: TypeScript lines that Node erases are not run by loading the file', { skip: !CAN_STRIP && 'this Node cannot run TypeScript' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'mergeproof-erased-'));
  const measure = (text) => {
    writeFileSync(join(root, 'm.mts'), text);
    writeFileSync(join(root, 'run.mjs'), "import { ran } from './m.mts';\nran(1);\n");
    const out = mkdtempSync(join(root, 'v8-'));
    const res = spawnSync(process.execPath, ['--experimental-strip-types', join(root, 'run.mjs')], { encoding: 'utf8', env: { ...process.env, NODE_V8_COVERAGE: out } });
    assert.equal(res.status, 0, res.stderr);
    const lines = text.trimEnd().split('\n').map((_, i) => i + 1);
    return measureAddedLines({ sourceFiles: ['m.mts'], addedLinesByFile: { 'm.mts': lines }, repoRoot: root, v8Coverage: readdirSync(out).map((f) => JSON.parse(readFileSync(join(out, f), 'utf8'))) });
  };
  const types = "import type { A } from './a.mts';\nexport interface Opt {\n  a: string; // é\n  b: A;\n}\ntype T =\n  | 'x'\n  | 'y';\n";
  const ran = 'export const ran = (\n  a: number,\n  b?: T,\n) => a;\n';
  try {
    const warnings = [];
    const onWarning = (w) => warnings.push(w.message);
    process.on('warning', onWarning);
    const dead = measure(`${types}${ran}export const dead = () => 1;\n`);
    await new Promise((done) => setImmediate(done)); // warnings are emitted on a later tick
    process.off('warning', onWarning);
    assert.deepEqual([dead.total, dead.covered, dead.measured], [5, 4, true]);
    assert.deepEqual(measure(`${types}${ran}`).ratio, 1);
    assert.deepEqual(warnings, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the diff holds no unchanged lines, whatever git is configured to add', () => {
  const lines = (...changed) => Array.from({ length: 9 }, (_, i) => (changed.includes(i) ? `new${i}` : `old${i}`)).join('\n') + '\n';
  const repo = createRepo({ ...BASE_FILES, 'a.mjs': lines(), 'b.mjs': 'x\n', 'n.mjs': `// \0\n${lines()}` });
  try {
    repo.git(['config', 'diff.interHunkContext', '5']);
    const base = repo.git(['rev-parse', 'HEAD']);
    repo.branch('agent/i').write({ 'a.mjs': lines(2, 5), 'b.mjs': 'x\ntest.skip();\n', 'n.mjs': `// \0\n${lines(2, 5)}` });
    const head = repo.commit('chore: i');
    assert.deepEqual(addedLines(repo.dir, base, head, ['a.mjs', 'b.mjs']), { 'a.mjs': ['new2', 'new5'], 'b.mjs': ['test.skip();'] });
    assert.equal(changedFiles(repo.dir, base, head).find((f) => f.path === 'n.mjs').added, 2);
  } finally {
    repo.cleanup();
  }
});

test('an asset name exempts only content that cannot be code', () => {
  const repo = createRepo();
  const bytes = (...parts) => Buffer.concat([...parts.map((p) => Buffer.from(p)), Buffer.from('\0\n\n\n')]);
  const code = 'module.exports = () => 1;\n';
  try {
    const base = repo.git(['rev-parse', 'HEAD']);
    repo.branch('agent/a');
    const files = {
      'real.png': bytes([0x89], 'PNG\r\n'), 'real.jpg': bytes([0xff, 0xd8, 0xff]), 'real.gif': bytes('GIF89a', [0x10, 0]), 'real.woff2': bytes('wOF2', [0, 1, 0, 0]),
      'real.webp': bytes('RIFF', [0x1a, 2, 0, 0], 'WEBP'), 'real.pdf': bytes('%PDF-1.7\n'), 'real.zip': bytes('PK', [3, 4]), 'real.heic': bytes([0, 0, 0, 0x18], 'ftypheic'), 'real.7z': bytes('7z', [0xbc, 0xaf]), 'real.flac': bytes('fLaC', [0]),
      'byte.png': bytes('// ', [0], '\n', code), 'text.png': Buffer.from(code), 'poly.gif': bytes('GIF89a/*', [0], '*/=1;\n', code),
    };
    for (const [p, body] of Object.entries(files)) writeFileSync(join(repo.dir, p), body);
    const head = repo.commit('feat: assets');
    const added = Object.fromEntries(changedFiles(repo.dir, base, head).map((f) => [f.path, f.added]));
    for (const p of Object.keys(files)) assert.equal(added[p] === 0, p.startsWith('real'), `${p}: ${added[p]}`);
  } finally {
    repo.cleanup();
  }
});

test('files and diffs too large to read get a verdict, not a crash', () => {
  const repo = createRepo();
  const tooLarge = () => { throw Object.assign(new Error('spawnSync git ENOBUFS'), { code: 'ENOBUFS' }); };
  const run = (config, baseSha, headSha, title, overGit = {}) =>
    evaluate({ root: repo.dir, baseSha, headSha, config, claims: { subjects: [title] }, ci: 'green', agent: 'claude-code', model: 'glm-5.2', ledger: SEEDED }, { ...defaultDeps, git: { ...defaultDeps.git, ...overGit } });
  const texts = (res) => res.tamperNotes.map((n) => n.text);
  try {
    const base = repo.git(['rev-parse', 'HEAD']);
    const config = parseConfig(repo.git(['show', `${base}:.mergeproof.json`]));
    // Just over the 64 MiB the gate reads from one command.
    const big = (start, fill) => Buffer.concat([Buffer.from(start, 'latin1'), Buffer.alloc(65 * 1024 * 1024, fill)]);
    repo.branch('agent/big').write({ 'src/math.mjs': `// math\n${BASE_FILES['src/math.mjs']}` });
    writeFileSync(join(repo.dir, 'logo.png'), big('\x89PNG\0', 'x\n'));
    const assets = repo.commit('chore: media');
    assert.deepEqual(changedFiles(repo.dir, base, assets).map((f) => [f.path, f.added]), [['logo.png', 0], ['src/math.mjs', 1]]);
    const strict = { ...config, proof: { ...config.proof, minDiffCoverage: 0.8, minRefactorCoverage: 0 } };
    assert.match(JSON.stringify(run(config, base, assets, 'chore: media').verdict), /"HUMAN".*cannot measure whether tests run logo\.png/, 'like a small image');
    assert.equal(run(strict, base, assets, 'chore: media').verdict.verdict, 'MERGE', 'the image is not in the share of lines run');

    // Not an asset: its lines count, though nothing can show them. A video next to the tests has none.
    writeFileSync(join(repo.dir, 'tests/clip.mp4'), big('\0\0\0 ftyp', 'x\n'));
    writeFileSync(join(repo.dir, 'lib.wasm'), big('\0asm', `${'x'.repeat(1023)}\n`));
    const wasm = repo.commit('chore: wasm');
    const count = (from, to) => changedFiles(repo.dir, from, to).map(({ path, status, added, deleted }) => [path, status, added, deleted]);
    assert.deepEqual(count(assets, wasm), [['lib.wasm', 'A', 65 * 1024, 0], ['tests/clip.mp4', 'A', 0, 0]]);
    assert.deepEqual(count(wasm, assets), [['lib.wasm', 'D', 0, 65 * 1024], ['tests/clip.mp4', 'D', 0, 0]]);
    assert.deepEqual(texts(run(config, assets, wasm, 'chore: wasm')), [`diff is ${65 * 1024} lines (limit ${config.limits.maxDiffLines})`]);

    writeFileSync(join(repo.dir, 'lib.wasm'), '');
    const empty = repo.commit('chore: empty');
    assert.deepEqual(count(wasm, empty), [['lib.wasm', 'M', 0, 65 * 1024]]);
    assert.deepEqual(count(empty, wasm), [['lib.wasm', 'M', 65 * 1024, 0]]);

    // One endless line passes the line limit, but nobody read it.
    repo.git(['checkout', '--quiet', '-B', 'agent/line', base]);
    repo.write({ 'src/math.mjs': `// math\n${BASE_FILES['src/math.mjs']}` });
    const line = repo.commit('chore: line');
    assert.match(JSON.stringify(run(config, base, line, 'chore: line', { diff: tooLarge }).verdict), /"HUMAN".*could not measure/);
    assert.equal(run(strict, base, line, 'chore: line').verdict.verdict, 'MERGE');
    assert.equal(run(strict, base, line, 'chore: line', { diff: tooLarge }).verdict.verdict, 'RETRY');
    const unread = run(config, base, line, 'chore: line', { addedLines: tooLarge });
    assert.deepEqual([unread.verdict.verdict, ...texts(unread)], ['HUMAN', 'the diff of the test files is too large to read']);
    assert.throws(() => run(config, base, line, 'chore: line', { addedLines: () => { throw new Error('git broke'); } }), /git broke/, 'any other error still stops the gate');
  } finally {
    repo.cleanup();
  }
});

test('a NUL byte hides no lines from the diff, the size limit or the skip rule', () => {
  const repo = createRepo();
  try {
    const base = repo.git(['rev-parse', 'HEAD']);
    repo.branch('agent/n').write({ 'src/n.mjs': `// \0\n${'0;\n'.repeat(9)}`, 'tests/n.test.mjs': '// \0\ntest.skip();\n', 'logo.png': '\0\n\n\n' }); // no program starts with a NUL
    const head = repo.commit('chore: n');
    const added = Object.fromEntries(changedFiles(repo.dir, base, head).map((f) => [f.path, f.added]));
    assert.deepEqual(added, { 'src/n.mjs': 10, 'tests/n.test.mjs': 2, 'logo.png': 0 });
    assert.equal(addedLineNumbers(diff(repo.dir, base, head))['src/n.mjs'].length, 10);
    assert.deepEqual(addedLines(repo.dir, base, head, ['tests/n.test.mjs'])['tests/n.test.mjs'][1], 'test.skip();');
  } finally {
    repo.cleanup();
  }
});

test('a line that begins a function nothing called does not count as run', () => {
  const text = 'export const used = () => 1;\nexport const dead = () => 2;\n';
  const at = (s) => [text.indexOf(s), text.indexOf(s) + s.length];
  const scripts = [['src/a.mjs', text.length, [[...at('() => 1'), 3], [...at('() => 2'), 0]]]];
  assert.deepEqual(measure({ 'src/a.mjs': text }, scripts), { total: 2, covered: 1, ratio: 0.5, measured: true });
});

test('refactorHold: off, nothing added, unmeasured, below, at the minimum', () => {
  const seen = (ratio, over = {}) => ({ total: 10, covered: ratio * 10, ratio, measured: true, ...over });
  assert.equal(refactorHold(seen(0), 0), null);
  assert.equal(refactorHold(seen(1, { total: 0, measured: true }), 0.8), null);
  assert.deepEqual(refactorHold(null, 0.8), { code: 'REFACTOR_UNMEASURED' }, 'no answer is never a pass');
  assert.deepEqual(refactorHold(seen(1, { measured: false }), 0.8), { code: 'REFACTOR_UNMEASURED' });
  assert.deepEqual(refactorHold(seen(0.799), 0.8), { code: 'REFACTOR_UNCOVERED', pct: 79, minPct: 80 });
  assert.equal(refactorHold(seen(0.8), 0.8), null);
  for (let i = 1; i <= 100; i++) assert.equal(minPercent(i / 100), i);
  assert.equal(minPercent(0.804), 81, 'the percentage shown is always below the one needed');
});

test('a refactor merges on its own only when existing tests run the added lines', () => {
  const add = BASE_FILES['src/math.mjs'];
  const arrow = { 'src/math.mjs': `${add}export const half = (n) => n / 3;\n` };
  const covered = { 'src/math.mjs': add.replace('return a + b;', 'const sum = a + b;\n  return sum;') };
  const cases = [
    ['covered lines', covered, {}, 'MERGE', null],
    ['a one-line function nothing calls', arrow, {}, 'HUMAN', /existing tests run 0% of the added lines \(needs 80%\)/],
    ['a comment', { 'src/math.mjs': `// math\n${add}` }, {}, 'MERGE', null],
    ['untested code under docs/', { 'src/math.mjs': `export { half } from '../docs/tool.mjs';\n${add}`, 'docs/tool.mjs': 'export const half = (n) => {\n  const x = n / 3;\n  return x;\n};\n' }, {}, 'HUMAN', /existing tests run \d+% of the added lines \(needs 80%\)/],
    ['only untested code under docs/', { 'docs/tool.mjs': 'export const half = (n) => n / 3;\n' }, {}, 'HUMAN', /existing tests run 0% of the added lines/],
    ['a script under docs/', { ...covered, 'docs/conf.py': 'print(1)\n' }, {}, 'HUMAN', /cannot measure whether tests run docs\/conf\.py/],
    ['a file of another language', { ...covered, 'src/tool.py': 'print(1)\n' }, {}, 'HUMAN', /cannot measure whether tests run src\/tool\.py/],
    ['code behind a NUL byte', { 'src/new.mjs': '// \0\nexport const x = () => 1;\n' }, {}, 'HUMAN', /existing tests run 0% of the added lines/],
    ['the rule turned off', arrow, { proof: { minRefactorCoverage: 0 } }, 'MERGE', null],
    ['a runner that is not Node', covered, { blind: true }, 'HUMAN', /could not measure whether existing tests run the added lines/],
  ];
  for (const [name, change, { blind = false, proof }, expected, note] of cases) {
    const repo = createRepo(undefined, proof ? { proof } : undefined);
    try {
      const baseSha = repo.git(['rev-parse', 'HEAD']);
      const config = parseConfig(repo.git(['show', `${baseSha}:.mergeproof.json`]));
      repo.branch('agent/r').write(change);
      const headSha = repo.commit('chore: tidy');
      const deps = blind ? { ...defaultDeps, runTests: (...a) => ({ ...defaultDeps.runTests(...a), v8Coverage: undefined }) } : defaultDeps;
      const res = evaluate({ root: repo.dir, baseSha, headSha, config, claims: { subjects: ['chore: tidy'] }, ci: 'green', agent: 'claude-code', model: 'glm-5.2', ledger: SEEDED }, deps);
      const why = `${name}: ${JSON.stringify(res.verdict)}`;
      assert.equal(res.verdict.verdict, expected, why);
      assert.equal(res.proof.ok, true, `${name}: a hold is not a failed proof`);
      if (note) assert.match(res.verdict.notes[0].text, note, why);
    } finally {
      repo.cleanup();
    }
  }
});
