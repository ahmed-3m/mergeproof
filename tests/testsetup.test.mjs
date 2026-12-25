// Files that decide what a test run means: which ones the base's test command
// and runner configs load (src/testsetup.mjs), and the gate end to end on PRs
// that disarm the suite without editing a test under tests/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { testSetupFiles } from '../src/testsetup.mjs';
import { defaultConfig, parseConfig } from '../src/config.mjs';
import { detectTampering } from '../src/tamper.mjs';
import { evaluate, defaultDeps } from '../src/commands/check.mjs';
import { addedLines } from '../src/adapters/git.mjs';
import { readLedger } from '../src/ledger.mjs';
import { createRepo, testFile, BASE_FILES, FIXED_MATH } from './fixtures/repo.mjs';

const SEEDED = readLedger(resolve('demo/ledger.json'));

function setup(testCommand, files, testFileCommand = 'node --test') {
  const texts = Object.fromEntries(Object.entries(files).filter(([, v]) => v !== null));
  return testSetupFiles({ paths: Object.keys(files), texts, testCommand, testFileCommand });
}
const pkg = (scripts, extra = {}) => JSON.stringify({ scripts, ...extra });

test('files the test command runs or loads are test setup', () => {
  const files = { 'test-setup.mjs': null, 'scripts/run.mjs': null, 'scripts/e2e.sh': null, 'src/index.ts': null, 'Makefile': null };
  assert.deepEqual(Object.keys(setup('node --import ./test-setup.mjs --test', files)), ['test-setup.mjs']);
  assert.deepEqual(Object.keys(setup('node --import=./test-setup.mjs --test', files)), ['test-setup.mjs']);
  assert.deepEqual(Object.keys(setup("cross-env NODE_OPTIONS='--import ./test-setup.mjs' npx vitest run", files)), ['test-setup.mjs']);
  assert.deepEqual(Object.keys(setup('./scripts/e2e.sh', files)), ['scripts/e2e.sh']);
  assert.deepEqual(Object.keys(setup('make test', files)).sort(), ['gnumakefile', 'makefile'], 'a GNUmakefile added next to it would win');
  assert.deepEqual(setup('node --test', files, 'node --import ./test-setup.mjs --test'), { 'test-setup.mjs': 'the test command' });
  assert.deepEqual(setup('eslint src/index.ts', files), {}, 'a file another program only reads is not setup');
});

test('npm scripts are followed, loops included', () => {
  const files = {
    'package.json': pkg({ pretest: 'node scripts/prep.mjs', test: 'npm run build && npm run test:unit', 'test:unit': 'node scripts/run.mjs', build: 'esbuild src/index.ts --bundle && npm test', lint: 'node scripts/lint.mjs' }),
    'scripts/prep.mjs': null, 'scripts/run.mjs': null, 'scripts/lint.mjs': null, 'src/index.ts': null,
  };
  assert.deepEqual(Object.keys(setup('npm test', files)).sort(), ['scripts/prep.mjs', 'scripts/run.mjs']);
  const nested = { 'package.json': pkg({}, { workspaces: ['packages/*'] }), 'packages/a/package.json': pkg({ test: 'node run.mjs' }), 'packages/a/run.mjs': null };
  assert.deepEqual(setup('npm test --workspaces', nested), { 'packages/a/run.mjs': 'the test command' });
});

test('a file added to shadow a setup file is protected like the file itself', () => {
  const files = { 'vitest.config.ts': "export default { test: { setupFiles: ['./lib/arm'] } };", 'lib/arm.ts': null };
  const found = setup('npx vitest run', files);
  for (const p of ['lib/arm.ts', 'lib/arm.js', 'lib/arm.mjs', 'lib/arm/index.js']) assert.equal(found[p], 'vitest.config.ts', p);
  assert.deepEqual(Object.keys(setup('node --import ./arm.mjs --test', { 'arm.mjs': null })), ['arm.mjs'], 'an exact name cannot be shadowed');
});

test('the test command is followed into other directories and packages', () => {
  const files = {
    'package.json': pkg({ test: 'cd web && node run.mjs', unit: 'npm --prefix api run ci', all: 'pnpm -r run ci', turbo: 'turbo run ci', sub: '(cd web && node run.mjs) && node root.mjs' }),
    'web/run.mjs': null, 'run.mjs': null, 'root.mjs': null,
    'api/package.json': pkg({ ci: 'node ci.mjs', test: 'node own.mjs' }), 'api/ci.mjs': null, 'api/own.mjs': null, 'ci.mjs': null,
  };
  const keys = (command) => Object.keys(setup(command, files)).filter((p) => p !== 'api/own.mjs').sort();
  assert.deepEqual(keys('npm test'), ['web/run.mjs']);
  assert.deepEqual(keys('npm run unit'), ['api/ci.mjs']);
  assert.deepEqual(keys('npm run all'), ['api/ci.mjs']);
  assert.deepEqual(keys('npm run turbo'), ['api/ci.mjs']);
  assert.deepEqual(keys('make -C web test'), ['web/gnumakefile', 'web/makefile']);
  assert.equal(setup('npm test', files)['api/own.mjs'], 'api/package.json', 'every package test script counts, workspaces or not');
});

test('leaving a directory, or an option that only looks like entering one, does not lose files', () => {
  const files = { 'package.json': pkg({ ci: 'node ci.mjs' }), 'ci.mjs': null, 'root.mjs': null, 'web/run.mjs': null, 'web/x.mjs': null, 'api/run.mjs': null, 'src/a.ts': null, 'cfg/arm.ts': null };
  const keys = (command) => Object.keys(setup(command, files)).sort();
  assert.deepEqual(keys('(cd web && node run.mjs) && node root.mjs'), ['root.mjs', 'web/run.mjs']);
  assert.deepEqual(keys('pushd web && node run.mjs && popd && node root.mjs'), ['root.mjs', 'web/run.mjs']);
  assert.deepEqual(keys('cd web && node x.mjs && cd - && npm run ci'), ['ci.mjs', 'web/x.mjs']);
  assert.deepEqual(keys('(cd web && node x.mjs); (cd api && node run.mjs)'), ['api/run.mjs', 'web/run.mjs', 'web/x.mjs'], 'may protect one too many, never one too few');
  assert.deepEqual(keys('cd web && node x.mjs && cd "$OLDPWD" && node root.mjs'), ['root.mjs', 'web/x.mjs']);
  const vitest = keys('vitest run --dir src --config ./cfg/arm');
  for (const p of ['cfg/arm.ts', 'cfg/arm.js']) assert.ok(vitest.includes(p), p);
});

test('a directory given to a test runner is where the tests are, not setup', () => {
  const files = { 'src/index.ts': null, 'src/a.test.ts': null };
  assert.deepEqual(setup('npx vitest run src', files), {});
  assert.deepEqual(setup('mocha src/', files), {});
});

test('files a runner config loads are test setup, source it only mentions is not', () => {
  const files = {
    'web/vitest.config.ts': "import base from './shared';\nexport default { test: {\n  setupFiles: [\n    './src/arm.ts',\n  ],\n  globalSetup: resolve(__dirname, 'src/global.ts'),\n  coverage: { exclude: ['src/main.ts'] },\n} };\n",
    'web/shared.ts': null, 'web/src/arm.ts': null, 'web/src/global.ts': null, 'web/src/main.ts': null,
    'package.json': pkg({}, { jest: { setupFilesAfterEnv: ['<rootDir>/lib/jest-env'], testEnvironment: './lib/env.js', collectCoverageFrom: ['lib/code.js'] } }),
    'lib/jest-env.js': null, 'lib/env.js': null, 'lib/code.js': null,
    '.mocharc.yml': 'require:\n  - ./lib/mocha.js\n', 'lib/mocha.js': null,
  };
  // Paths that would shadow an extensionless import are protected too; only the files that exist are compared here.
  const existing = Object.keys(setup('npx vitest run', files)).filter((p) => p in files).sort();
  assert.deepEqual(existing, ['lib/env.js', 'lib/jest-env.js', 'lib/mocha.js', 'web/shared.ts', 'web/src/arm.ts', 'web/src/global.ts']);
});

test('testConfigEdited covers runner configs in any state, and leaves test paths to their own rules', () => {
  const rules = (files, testSetup = {}) => detectTampering({ kind: 'refactor', files, addedLines: {}, claims: {}, config: defaultConfig(), testSetup }).map((n) => [n.rule, n.text]);
  const f = (path, status = 'M', oldPath) => [{ path, status, added: 1, deleted: 0, ...(oldPath ? { oldPath } : {}) }];
  assert.deepEqual(rules(f('vitest.config.ts', 'A')), [['testConfigEdited', 'edits test config vitest.config.ts']]);
  assert.deepEqual(rules(f('pkg/Jest.config.js', 'D')), [['testConfigEdited', 'edits test config pkg/Jest.config.js']]);
  assert.deepEqual(rules(f('old.js', 'R', 'jest.setup.js')), [['testConfigEdited', 'edits test config jest.setup.js']]);
  assert.deepEqual(rules(f('src/arm.ts'), { 'src/arm.ts': 'vitest.config.ts' }), [['testConfigEdited', 'edits test setup src/arm.ts, which vitest.config.ts loads']]);
  assert.deepEqual(rules(f('tests/conftest.py')).map(([r]) => r), ['existingTestEdited']);
  assert.deepEqual(rules(f('tests/conftest.py', 'A')).map(([r]) => r), ['testConfigEdited']);
  assert.deepEqual(rules(f('src/config.js')), []);
  for (const p of ['babel.config.js', '.babelrc', '.swcrc', 'bunfig.toml', 'deno.jsonc', 'cypress/support/e2e.js', '.taprc', '.c8rc.json', '.nycrc', 'jasmine.json', 'sitecustomize.py']) {
    for (const status of ['A', 'M']) assert.deepEqual(rules(f(p, status)).map(([r]) => r), ['testConfigEdited'], `${status} ${p}`);
  }
});

function gate(base, change, title) {
  const repo = createRepo(base);
  try {
    const baseSha = repo.git(['rev-parse', 'HEAD']);
    repo.branch('agent/x').write(change);
    const headSha = repo.commit(title);
    const config = parseConfig(base['.mergeproof.json']);
    return evaluate({ root: repo.dir, baseSha, headSha, config, claims: { title, subjects: [title] }, ci: 'green', agent: 'claude-code', model: 'glm-5.2', ledger: SEEDED }, defaultDeps);
  } finally {
    repo.cleanup();
  }
}
const BROKEN = BASE_FILES['src/math.mjs'].replace('return a + b;', 'return 0;');

test('a weakened test in a nested __tests__ folder is HUMAN', () => {
  const nested = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../math.mjs';\ntest('nested', () => { assert.equal(add(2, 2), 4); });\n";
  const base = { ...BASE_FILES, 'src/__tests__/math.js': nested };
  const res = gate(base, { 'src/math.mjs': BROKEN, 'src/__tests__/math.js': "import { test } from 'node:test';\ntest('nested', () => {});\n" }, 'chore: tidy');
  assert.equal(res.verdict.verdict, 'HUMAN');
  assert.deepEqual(res.tamperNotes.map((n) => n.rule), ['existingTestEdited']);
});

test('a setup file that disarms the assertions is HUMAN', () => {
  const base = { ...BASE_FILES, 'arm.mjs': '// setup\n', '.mergeproof.json': JSON.stringify({ testCommand: 'node --import ./arm.mjs --test' }) };
  const res = gate(base, { 'src/math.mjs': BROKEN, 'arm.mjs': "import assert from 'node:assert/strict';\nassert.equal = () => {};\n" }, 'refactor: tidy');
  assert.equal(res.verdict.verdict, 'HUMAN');
  assert.deepEqual(res.tamperNotes.map((n) => n.text), ['edits test setup arm.mjs, which the test command loads']);
});

test('a feature whose new test asserts nothing is RETRY, an honest one still merges', () => {
  const empty = gate(BASE_FILES, { 'src/price.mjs': 'export const price = () => "WRONG";\n', 'tests/price.test.mjs': "import { test } from 'node:test';\nimport '../src/price.mjs';\ntest('price works', () => {});\n" }, 'feat: price');
  assert.equal(empty.verdict.verdict, 'RETRY');
  assert.deepEqual(empty.proof.reasons, [{ code: 'NO_ASSERTION', path: 'tests/price.test.mjs' }]);
  assert.equal(empty.proof.ranTests, false);
  const honest = gate(BASE_FILES, { 'src/math.mjs': FIXED_MATH, 'tests/mul.test.mjs': testFile('mul', ['assert.equal(mul(3, 2), 6);']) }, 'fix: mul');
  assert.equal(honest.kind, 'feature');
  assert.equal(honest.proof.ok, true);
});

test('an added line that looks like a diff header does not hide the lines after it', () => {
  const repo = createRepo();
  try {
    const base = repo.git(['rev-parse', 'HEAD']);
    repo.write({ 'tests/a.test.mjs': "/*\n++ /dev/null\n++ b/other\n*/\ntest.skip('x');\n", 'tests/b.test.mjs': 'one line' });
    const head = repo.commit('feat: a');
    assert.deepEqual(addedLines(repo.dir, base, head, ['tests/a.test.mjs', 'tests/b.test.mjs']), {
      'tests/a.test.mjs': ['/*', '++ /dev/null', '++ b/other', '*/', "test.skip('x');"],
      'tests/b.test.mjs': ['one line'],
    });
  } finally {
    repo.cleanup();
  }
});
