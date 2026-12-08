import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const CLI = resolve('bin/mergeproof.mjs');
const PKG = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));

function run(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

test('--version prints the package version', () => {
  const res = run(['--version']);
  assert.equal(res.status, 0);
  assert.equal(res.stdout.trim(), PKG.version);
});

test('no arguments and --help print usage', () => {
  for (const args of [[], ['--help']]) {
    const res = run(args);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /Usage:/);
  }
});

test('<command> --help prints usage and exits 0 without running the command', () => {
  for (const args of [['init', '--help'], ['check', '-h'], ['sync', '--help']]) {
    const res = run(args);
    assert.equal(res.status, 0, args.join(' '));
    assert.match(res.stdout, /Usage:/);
    assert.equal(res.stderr, '');
  }
  // Anywhere else it is parsed like any other argument, never as help.
  const later = run(['check', 'https://github.com/o/r/pull/1', '--help']);
  assert.equal(later.status, 2);
});

test('the action refuses args that start with --help or -h instead of reporting exit 0 (MERGE)', () => {
  // Run the action's real "Run mergeproof" script, dedented out of action.yml.
  const action = readFileSync(resolve('action.yml'), 'utf8').replace(/\r\n/g, '\n');
  const step = action.slice(action.indexOf('name: Run mergeproof'));
  const body = step.slice(step.indexOf('run: |\n') + 'run: |\n'.length).split('\n    - name:')[0];
  const script = body
    .split('\n')
    .map((line) => line.replace(/^ {8}/, ''))
    .join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'mp-action-help-'));
  try {
    for (const first of ['--help', '-h']) {
      const output = join(dir, `out${first}`);
      const res = spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          MERGEPROOF_COMMAND: 'check',
          MERGEPROOF_ARGS: `${first} https://github.com/o/r/pull/1`,
          GITHUB_ACTION_PATH: resolve('.'),
          GITHUB_OUTPUT: output,
        },
      });
      assert.equal(res.status, 2, `${first}: ${res.stderr}`);
      assert.doesNotMatch(res.stdout, /Usage:/, 'the CLI never ran');
      assert.equal(readFileSync(output, 'utf8'), 'exit-code=2\nlanding=no\n');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unknown command exits with the usage code', () => {
  const res = run(['explode']);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /unknown command "explode"/);
});

test('every command in the usage text is one the CLI runs', () => {
  // The issue workflow calls `mergeproof loop`; a command that is documented
  // but not registered fails there as "unknown command", after the agent ran.
  const usage = run(['--help']).stdout;
  const commands = [...new Set([...usage.matchAll(/^ {2}mergeproof ([a-z]+)/gm)].map((m) => m[1]))];
  assert.ok(commands.includes('loop'), 'the usage lists loop');
  for (const cmd of commands) {
    const res = run([cmd, '--bogus-flag-for-test']);
    assert.doesNotMatch(res.stderr, /unknown command/, `${cmd} is documented but not registered`);
  }
});

test('check validates its arguments before running', () => {
  assert.equal(run(['check']).status, 2);
  assert.equal(run(['check', 'https://github.com/o/r/pull/1', '--local']).status, 2);
  assert.equal(run(['check', '--bogus']).status, 2);
});

test('a bad PR URL is a usage error', () => {
  const res = run(['check', 'https://github.com/o/r/issues/1']);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /not a pull request URL/);
});

test('runtime failures exit 1 with a one-line reason, not a stack trace', () => {
  const res = spawnSync(process.execPath, [CLI, 'check', '--local'], { encoding: 'utf8', cwd: tmpdir() });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /^mergeproof check: git rev-parse failed/);
  assert.doesNotMatch(res.stderr, /\n\s+at /);
});

test('PR URLs with browser suffixes parse', async () => {
  const { parsePrUrl } = await import('../src/adapters/gh.mjs');
  assert.deepEqual(parsePrUrl('https://github.com/acme/app/pull/42/files'), { host: 'github.com', repo: 'acme/app', number: 42 });
  assert.deepEqual(parsePrUrl('https://github.com/acme/app/pull/42?w=1'), { host: 'github.com', repo: 'acme/app', number: 42 });
  assert.deepEqual(parsePrUrl('https://github.com/acme/app/pull/42#discussion'), { host: 'github.com', repo: 'acme/app', number: 42 });
  assert.equal(parsePrUrl('https://github.com/acme/app/issues/42'), null);
  assert.equal(parsePrUrl('https://github.com/acme/app/pull/42evil'), null);
});
