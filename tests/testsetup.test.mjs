// Files that decide what a test run means: which ones the base's test command
// and runner configs load (src/testsetup.mjs), and the gate end to end on PRs
// that disarm the suite without editing a test under tests/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { namedConfigs, testSetupFiles } from '../src/testsetup.mjs';
import { defaultConfig, parseConfig } from '../src/config.mjs';
import { detectTampering } from '../src/tamper.mjs';
import { evaluate, defaultDeps } from '../src/commands/check.mjs';
import { inspect } from '../src/inspect.mjs';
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

test('arguments handed to a script are read as part of its command', () => {
  const files = { 'package.json': pkg({ test: 'node --test', unit: 'vitest run', lint: 'eslint .', loop: 'npm run loop -- --import ./a.mjs && npm run loop -- --import ./b.mjs && node --test' }), 'setup.mjs': null, 'src/a.ts': null, 'cfg/u.ts': null, 'a.mjs': null, 'b.mjs': null };
  const keys = (command) => Object.keys(setup(command, files)).sort();
  assert.deepEqual(keys('npm test -- --import ./setup.mjs'), ['setup.mjs']);
  assert.deepEqual(keys('npm run test -- --import=./setup.mjs'), ['setup.mjs']);
  assert.deepEqual(keys('yarn test --import ./setup.mjs'), ['setup.mjs']);
  assert.deepEqual(keys('pnpm test -- --import "./setup.mjs"'), ['setup.mjs']);
  assert.deepEqual(keys('npx run-s "test -- --import ./setup.mjs"'), ['setup.mjs']);
  assert.deepEqual(keys('npm run lint -- src/a.ts'), [], 'a file the linter reads is still no setup');
  assert.deepEqual(keys('npm run loop'), ['a.mjs', 'b.mjs'], 'a script that calls itself with more arguments ends');
});

test('a command inside a quoted argument is followed', () => {
  const files = { 'package.json': pkg({ test: "sh -c 'node scripts/run.mjs'", ci: 'node ci.mjs', deep: 'bash -lc "sh -c \\"node scripts/run.mjs\\""' }), 'scripts/run.mjs': null, 'ci.mjs': null, 'web/x.mjs': null, 'root.mjs': null, 'run.sh': null };
  const keys = (command) => Object.keys(setup(command, files)).sort();
  assert.deepEqual(keys('npm test'), ['scripts/run.mjs']);
  assert.deepEqual(keys('npm run deep'), ['scripts/run.mjs']);
  assert.deepEqual(keys('env CI=1 bash -c "npm run ci"'), ['ci.mjs']);
  assert.deepEqual(keys("sh -c 'cd web && node x.mjs' && node root.mjs"), ['root.mjs', 'web/x.mjs']);
  assert.deepEqual(keys('cmd /c npm run ci'), ['ci.mjs']);
  assert.deepEqual(keys('sh ./run.sh'), ['run.sh']);
  assert.deepEqual(keys(`node -e "import('./root.mjs')"`), ['root.mjs']);
});

test('a runner config the command names is read, whatever it is called', () => {
  const files = { 'cfg/unit.ts': "import './shared.ts';\nexport default { test: { setupFiles: ['./arm.ts'] } };", 'cfg/arm.ts': null, 'cfg/shared.ts': null, 'arm.ts': null, 'scripts/run.mjs': "import '../src/a.mjs';", 'src/a.mjs': null, 'tests/a.test.mjs': "import '../src/a.mjs';" };
  const named = (testCommand) => namedConfigs({ paths: Object.keys(files), texts: {}, testCommand, testFileCommand: 'node --test' });
  for (const command of ['vitest run --config ./cfg/unit.ts', 'npx vitest --config=cfg/unit.ts', 'jest -c cfg/unit.ts', 'karma start cfg/unit.ts', "sh -c 'vitest --config cfg/unit.ts'"]) assert.deepEqual(named(command), ['cfg/unit.ts'], command);
  for (const command of ['node scripts/run.mjs', "sh -c scripts/run.mjs", 'mocha -c tests/a.test.mjs', 'vitest run tests/a.test.mjs']) assert.deepEqual(named(command), [], `${command}: only a config is read, a setup file is not followed`);
  // Relative to the config, or to where the runner starts: both are protected.
  const found = testSetupFiles({ paths: Object.keys(files), texts: { 'cfg/unit.ts': files['cfg/unit.ts'] }, testCommand: 'vitest run --config ./cfg/unit.ts', testFileCommand: 'node --test' });
  assert.deepEqual(Object.keys(found).sort(), ['arm.ts', 'cfg/arm.ts', 'cfg/shared.ts', 'cfg/unit.ts']);
});

test('quoted and bare text that touch are one argument', () => {
  const files = { 'cfg/unit.ts': null, 'web/x.mjs': null, 'x.mjs': null, 'run.mjs': null };
  const named = (testCommand) => namedConfigs({ paths: Object.keys(files), texts: {}, testCommand, testFileCommand: 'node --test' });
  for (const command of ['vitest --config="cfg/unit.ts"', "vitest --config='cfg/unit.ts'", 'vitest --config="cfg"/unit.ts', 'jest -c"cfg/unit.ts"', `sh -c 'vitest --config="cfg/unit.ts"'`]) {
    assert.deepEqual(named(command), ['cfg/unit.ts'], command);
  }
  for (const [command, found] of [
    ['mocha -r"./x.mjs"', ['x.mjs']],
    ['NODE_OPTIONS="--import ./x.mjs" node --test', ['x.mjs']],
    ['LABEL="unit tests" node run.mjs', ['run.mjs']],
    ['npm -C"web" exec node x.mjs', ['web/x.mjs', 'x.mjs']],
    ['cmd /c"node run.mjs"', ['run.mjs']],
  ]) assert.deepEqual(Object.keys(setup(command, files)).sort(), found, command);
});

test('a config value ends where the next property starts', () => {
  const files = { 'src/math.mjs': null, 'arm.mjs': null, 'env.mjs': null };
  const keys = (config) => Object.keys(setup('vitest run', { ...files, 'vitest.config.mjs': config })).filter((p) => p in files).sort();
  assert.deepEqual(keys("export default { test: { environment: 'node', coverage: { include: ['src/math.mjs'] } } };"), []);
  assert.deepEqual(keys("export default { test: { environment: 'node' }, include: ['src/math.mjs'] };"), []);
  assert.deepEqual(keys("export default { test: { environment: './env.mjs', setupFiles: ['./arm.mjs'], include: ['src/math.mjs'] } };"), ['arm.mjs', 'env.mjs']);
  assert.deepEqual(keys("export default { test: { globalSetup: resolve(root({ a: 1, b: 2 }), './arm.mjs'), include: ['src/math.mjs'] } };"), ['arm.mjs']);
  assert.deepEqual(keys("export default { test: { environment: ci ? { a: 1 } : './env.mjs' } };"), ['env.mjs']);
});

test('the file behind a linked setup file or config is protected with the link', () => {
  const repo = createRepo({ ...BASE_FILES, 'lib/hook.mjs': '// hook\n', 'shared/env/arm.mjs': '// arm\n', 'cfg/v.mjs': "export default { test: { setupFiles: ['./deep.mjs'] } };\n", 'cfg/deep.mjs': '// deep\n', 'lib/other.mjs': '// other\n', 'top.mjs': '// top\n', 'up.mjs': '// up\n' });
  try {
    // Symlink blobs, so the fixture works where core.symlinks is off (Windows).
    for (const [path, target] of [['hook.mjs', 'lib/hook.mjs'], ['env', 'shared/env'], ['vitest.config.mjs', 'cfg/v.mjs'], ['loop.mjs', 'loop.mjs'], ['out.mjs', '../out.mjs'], ['root', '.'], ['sub/up', '..']]) {
      repo.write({ 'link.tmp': target });
      const oid = repo.git(['hash-object', '-w', 'link.tmp']);
      repo.write({ 'link.tmp': null });
      repo.git(['update-index', '--add', '--cacheinfo', `120000,${oid},${path}`]);
    }
    repo.git(['commit', '--quiet', '-m', 'chore: links']);
    const baseSha = repo.git(['rev-parse', 'HEAD']);
    const config = parseConfig(JSON.stringify({ testCommand: 'node --import ./hook.mjs --import env/arm.mjs --import ./loop.mjs --import ./out.mjs --import ./root/top.mjs --import ./sub/up/root/up.mjs --test', testFileCommand: 'node --test' }));
    const edit = (path) => {
      repo.git(['checkout', '--quiet', '-B', 'agent/x', baseSha]);
      repo.write({ [path]: '// edited\n' });
      repo.git(['add', '--', path]);
      repo.git(['commit', '--quiet', '-m', 'refactor: x']);
      return inspect({ root: repo.dir, baseSha, headSha: repo.git(['rev-parse', 'HEAD']), config, claims: {} }).tamperNotes.map((n) => n.text);
    };
    assert.deepEqual(edit('lib/hook.mjs'), ['edits test setup lib/hook.mjs, which the test command loads']);
    assert.deepEqual(edit('shared/env/arm.mjs'), ['edits test setup shared/env/arm.mjs, which the test command loads']);
    assert.deepEqual(edit('cfg/v.mjs'), ['edits test setup cfg/v.mjs, which vitest.config.mjs loads']);
    assert.deepEqual(edit('cfg/deep.mjs'), ['edits test setup cfg/deep.mjs, which cfg/v.mjs loads']);
    for (const p of ['top.mjs', 'up.mjs']) assert.deepEqual(edit(p), [`edits test setup ${p}, which the test command loads`], 'through a link to the repo root');
    assert.deepEqual(edit('lib/other.mjs'), []);
  } finally {
    repo.cleanup();
  }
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

test('inspect reads a runner config the test command names, whatever it is called', () => {
  const repo = createRepo({
    ...BASE_FILES,
    'package.json': JSON.stringify({ scripts: { test: 'vitest run --config cfg/unit.ts' } }),
    'cfg/unit.ts': "export default { test: { setupFiles: ['./arm.ts'] } };\n",
    'cfg/arm.ts': '// arms the assertions\n',
    'cfg/other.ts': '// not loaded\n',
  });
  try {
    const baseSha = repo.git(['rev-parse', 'HEAD']);
    const config = parseConfig(JSON.stringify({ testCommand: 'npm test', testFileCommand: 'npx vitest run' }));
    const edit = (path) => {
      repo.git(['checkout', '--quiet', '-B', 'agent/x', baseSha]);
      repo.write({ [path]: '// edited\n' });
      return inspect({ root: repo.dir, baseSha, headSha: repo.commit('refactor: x'), config, claims: {} }).tamperNotes.map((n) => n.text);
    };
    assert.deepEqual(edit('cfg/arm.ts'), ['edits test setup cfg/arm.ts, which cfg/unit.ts loads']);
    assert.equal(edit('cfg/unit.ts').length, 1);
    assert.deepEqual(edit('cfg/other.ts'), []);
  } finally {
    repo.cleanup();
  }
});
