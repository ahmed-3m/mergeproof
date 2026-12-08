// The Claude Code plugin (.claude-plugin/, plugin/): its manifests, and the
// PreToolUse hook that runs check --local before `gh pr create`. The real
// check runs against throwaway fixture repos.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRepo, testFile, FIXED_MATH } from './fixtures/repo.mjs';
import { runProcess } from '../src/adapters/process.mjs';
import { opensPullRequest, preflight, main, defaultDeps, CHECK_TIMEOUT_MS } from '../plugin/preflight.mjs';

const json = (p) => JSON.parse(readFileSync(resolve(p), 'utf8'));
const PKG = json('package.json');
const PLUGIN = json('.claude-plugin/plugin.json');
const MARKET = json('.claude-plugin/marketplace.json');
const HOOKS = json('plugin/hooks/hooks.json');

test('plugin.json: kebab-case name, version matches package.json, paths stay inside the plugin', () => {
  assert.equal(PLUGIN.name, 'mergeproof');
  assert.equal(PLUGIN.version, PKG.version, 'plugin.json version must follow package.json');
  for (const key of ['commands', 'hooks']) {
    assert.match(PLUGIN[key], /^\.\//, `${key} must start with ./`);
    assert.ok(!PLUGIN[key].includes('..'), `${key} must stay inside the plugin root`);
    assert.ok(existsSync(resolve(PLUGIN[key])), `${key} path ${PLUGIN[key]} must exist`);
  }
});

test('marketplace.json lists this repo root as the mergeproof plugin', () => {
  assert.equal(MARKET.name, 'mergeproof');
  assert.ok(MARKET.owner?.name);
  assert.deepEqual(MARKET.plugins.map((p) => [p.name, p.source]), [['mergeproof', './']]);
  assert.equal(MARKET.plugins[0].version, undefined, 'the version lives in plugin.json only, so the two cannot drift');
});

test('hooks.json: one PreToolUse Bash hook, exec form, timeout above the check bound', () => {
  const entries = HOOKS.hooks.PreToolUse;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].matcher, 'Bash');
  const [hook] = entries[0].hooks;
  assert.equal(hook.type, 'command');
  assert.equal(hook.command, 'node');
  assert.deepEqual(hook.args, ['${CLAUDE_PLUGIN_ROOT}/plugin/hook.mjs']);
  assert.ok(existsSync(resolve('plugin/hook.mjs')));
  assert.ok(hook.timeout * 1000 > CHECK_TIMEOUT_MS, 'Claude Code must not kill the hook before check --local is bounded');
});

test('every plugin command has a description and calls the bundled CLI', () => {
  const files = readdirSync(resolve('plugin/commands')).filter((f) => f.endsWith('.md'));
  assert.deepEqual(files.sort(), ['check.md', 'init.md']);
  for (const f of files) {
    const text = readFileSync(resolve('plugin/commands', f), 'utf8');
    assert.match(text, /^---\r?\n[\s\S]*?^description: .+$/m, `${f} needs a description`);
    assert.ok(text.includes('node "${CLAUDE_PLUGIN_ROOT}/bin/mergeproof.mjs"'), `${f} must run the plugin's own CLI`);
  }
  const init = readFileSync(resolve('plugin/commands/init.md'), 'utf8');
  assert.match(init, /Never add `--yes`/, 'remote changes (variables, secrets) stay with the user');
});

test('opensPullRequest finds gh pr create in a shell line, and nothing else', () => {
  for (const cmd of ['gh pr create', 'gh pr create --fill', 'cd repo && gh pr create -t x', 'git push; gh  pr new', '(gh pr create)']) {
    assert.equal(opensPullRequest(cmd), true, cmd);
  }
  for (const cmd of ['gh pr view 3', 'gh pr list', 'echo gh pr created', 'mygh pr create', 'gh pr createx', null, undefined, 42]) {
    assert.equal(opensPullRequest(cmd), false, String(cmd));
  }
});

const bash = (command, cwd) => ({ tool_name: 'Bash', tool_input: { command }, cwd });

test('preflight stays out of the way: other tools, other commands, non-mergeproof repos, other branches, mode off', (t) => {
  const repo = createRepo();
  t.after(() => repo.cleanup());
  const calls = [];
  const deps = { ...defaultDeps, run: (cmd, args, opts) => (calls.push(args), runProcess(cmd, args, opts)) };
  const ranCheck = () => calls.some((a) => a.includes('--local'));

  assert.deepEqual(preflight({ tool_name: 'Edit', tool_input: {}, cwd: repo.dir }, deps), { decision: 'none' });
  assert.deepEqual(preflight(bash('gh pr view 1', repo.dir), deps), { decision: 'none' });
  // On main: not an agent branch.
  assert.deepEqual(preflight(bash('gh pr create', repo.dir), deps), { decision: 'none' });
  // Not a mergeproof repo.
  repo.branch('agent/bugfix-1-x');
  assert.deepEqual(preflight(bash('gh pr create', repo.dir), { ...deps, exists: () => false }), { decision: 'none' });
  // mode off silences the preflight like the gate.
  assert.deepEqual(preflight(bash('gh pr create', repo.dir), { ...deps, loadConfig: () => ({ mode: 'off', agents: { branchPrefixes: ['agent/'] } }) }), { decision: 'none' });
  assert.equal(ranCheck(), false, 'check --local never ran');
});

test('preflight denies a weak proof (RETRY) with the gate\'s reason', (t) => {
  const repo = createRepo();
  t.after(() => repo.cleanup());
  repo.branch('agent/feature-2-add-again');
  repo.write({ 'src/extra.mjs': 'export const extra = 1;\n', 'tests/add2.test.mjs': testFile('add again', ['assert.equal(add(2, 3), 5);']) });
  repo.commit('feat: add again');
  const res = preflight(bash('gh pr create --fill', repo.dir));
  assert.equal(res.decision, 'deny');
  assert.match(res.reason, /^mergeproof check --local: RETRY/);
  assert.match(res.reason, /passes on base/);
});

test('preflight lets a proven change through', (t) => {
  const repo = createRepo();
  t.after(() => repo.cleanup());
  repo.branch('agent/bugfix-1-multiply');
  repo.write({ 'src/math.mjs': FIXED_MATH, 'tests/mul.test.mjs': testFile('mul by three', ['assert.equal(mul(3, 3), 9);']) });
  repo.commit('fix: multiply by three');
  assert.deepEqual(preflight(bash('gh pr create', repo.dir)), { decision: 'none' });
});

test('preflight asks the user when the change would go to a human (tampering)', (t) => {
  const repo = createRepo();
  t.after(() => repo.cleanup());
  repo.branch('agent/bugfix-3-loosen');
  repo.write({ 'tests/add.test.mjs': testFile('add', ['assert.ok(true);']) });
  repo.commit('fix: loosen');
  const res = preflight(bash('gh pr create', repo.dir));
  assert.equal(res.decision, 'ask');
  assert.match(res.reason, /HUMAN/);
  assert.match(res.reason, /tests\/add\.test\.mjs/);
});

test('preflight fails open when check --local cannot run', (t) => {
  const repo = createRepo();
  t.after(() => repo.cleanup());
  repo.branch('agent/bugfix-4-x');
  const deps = {
    ...defaultDeps,
    run: (cmd, args, opts) => (args.includes('--local') ? { code: 1, stdout: '', stderr: 'boom\nmore', timedOut: false } : runProcess(cmd, args, opts)),
  };
  const res = preflight(bash('gh pr create', repo.dir), deps);
  assert.equal(res.decision, 'none');
  assert.equal(res.warning, 'mergeproof preflight could not run check --local: boom');
});

test('main: bad stdin is ignored, decisions become hook JSON, warnings exit 1 on stderr', (t) => {
  assert.deepEqual(main('not json'), { code: 0, stdout: '', stderr: '' });
  assert.deepEqual(main(JSON.stringify({ tool_name: 'Read' })), { code: 0, stdout: '', stderr: '' });

  const repo = createRepo();
  t.after(() => repo.cleanup());
  repo.branch('agent/bugfix-5-x');
  const fake = (stdout) => ({ ...defaultDeps, run: (cmd, args, opts) => (args.includes('--local') ? { code: 3, stdout, stderr: '', timedOut: false } : runProcess(cmd, args, opts)) });
  const retry = JSON.stringify({ verdict: 'RETRY', kind: 'bugfix', notes: [], proven: false, reasons: ['new test t passes on base'] });
  const out = main(JSON.stringify(bash('gh pr create', repo.dir)), fake(retry));
  assert.equal(out.code, 0);
  const hook = JSON.parse(out.stdout).hookSpecificOutput;
  assert.equal(hook.hookEventName, 'PreToolUse');
  assert.equal(hook.permissionDecision, 'deny');
  assert.match(hook.permissionDecisionReason, /RETRY \(kind: bugfix\).*new test t passes on base/);

  const broken = main(JSON.stringify(bash('gh pr create', repo.dir)), fake('garbage'));
  assert.equal(broken.code, 1);
  assert.equal(broken.stdout, '');
  assert.match(broken.stderr, /could not run check --local/);
});

test('the hook entry runs as a process: stdin in, a real decision out', (t) => {
  const repo = createRepo();
  t.after(() => repo.cleanup());
  repo.branch('agent/bugfix-6-loosen');
  repo.write({ 'tests/add.test.mjs': testFile('add', ['assert.ok(true);']) });
  repo.commit('fix: loosen');
  const hook = resolve('plugin/hook.mjs');
  const res = runProcess(process.execPath, [hook], { input: JSON.stringify(bash('gh pr create --fill', repo.dir)) });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision, 'ask');
  // An unreadable cwd fails open with a one-line note, never a stack trace.
  const bad = runProcess(process.execPath, [hook], { input: JSON.stringify(bash('gh pr create', resolve(repo.dir, 'no-such-dir'))) });
  assert.equal(bad.code, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /^mergeproof preflight skipped: .+\n$/);
});
