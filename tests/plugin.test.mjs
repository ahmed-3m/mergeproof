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
import { findPullRequest } from '../plugin/shell.mjs';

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

test('opensPullRequest finds gh pr create run as a command, and nothing else', () => {
  const runs = [
    'gh pr create',
    'gh pr create --fill',
    'cd repo && gh pr create -t x',
    'git push; gh  pr new',
    '(gh pr create)',
    'GH_TOKEN=x gh pr create',
    'git push 2>&1 && gh pr create --fill 2>&1 | tail',
    'gh pr create --title x --body "$(cat <<\'EOF\'\nbody\nEOF\n)"',
    'echo `gh pr create`',
    // After a shell reserved word.
    'if make; then gh pr create; fi',
    'if ! gh pr create; then echo failed; fi',
    'if make; then echo; else gh pr create; fi',
    'for i in 1 2; do gh pr create && break; done',
    'until gh pr create; do sleep 1; done',
    // With flags before or between the command words.
    'gh -R o/r pr create',
    'gh pr --repo o/r create',
    'gh --repo=o/r pr new',
  ];
  for (const cmd of runs) assert.equal(opensPullRequest(cmd), true, cmd);
  const doesNot = [
    'gh pr view 3',
    'gh pr list',
    'echo gh pr created',
    'mygh pr create',
    'gh pr createx',
    // An argument, quoted text or a heredoc body is not a command.
    'echo gh pr create',
    'echo then gh pr create',
    'if make; then echo gh pr create; fi',
    'gh -R pr create',
    'gh -R o/r pr view create',
    'gh issue pr create',
    'echo "usage: gh pr create --fill"',
    'git commit -m "run gh pr create"',
    "cat > doc.md <<'EOF'\ngh pr create --fill\nEOF",
    '# gh pr create',
    null,
    undefined,
    42,
  ];
  for (const cmd of doesNot) assert.equal(opensPullRequest(cmd), false, String(cmd));
});

test('findPullRequest reads the cd targets and the --base of the PR command', () => {
  assert.deepEqual(findPullRequest('cd a && cd ../b && gh pr create --base release'), { cds: ['a', '../b'], base: 'release', head: null, repo: null, unknown: null, movesHead: null });
  assert.equal(findPullRequest('gh pr create -B dev').base, 'dev');
  assert.equal(findPullRequest('gh pr create --base=dev').base, 'dev');
  assert.deepEqual(findPullRequest('(cd a); gh pr create').cds, [], 'a subshell cd does not carry');
  assert.deepEqual(findPullRequest('cd a | true; gh pr create').cds, [], 'nor one in a pipeline');
  assert.deepEqual(findPullRequest('cd a & gh pr create').cds, [], 'nor one in the background');
  // Nothing a subshell does (cd, an unknown) reaches the parent shell.
  assert.deepEqual(findPullRequest('(cd "$X"); gh pr create'), { cds: [], base: null, head: null, repo: null, unknown: null, movesHead: null });
  assert.deepEqual(findPullRequest('echo `cd a`; gh pr create').cds, []);
  // Also when the backtick starts the command, with no word before it.
  assert.deepEqual(findPullRequest('`cd a`; gh pr create').cds, []);
  assert.deepEqual(findPullRequest('`cd "$X"` && cd b && gh pr create'), { cds: ['b'], base: null, head: null, repo: null, unknown: null, movesHead: null });
  assert.deepEqual(findPullRequest('x=1 `pushd a`; gh pr create').cds, []);
  assert.deepEqual(findPullRequest('x=$(cd a && pwd); gh pr create').cds, []);
  assert.deepEqual(findPullRequest('(cd a || cd b); gh pr create').unknown, null);
  // `--` ends cd's options; `-` is the previous directory, unknown here.
  assert.deepEqual(findPullRequest('cd -- src && gh pr create').cds, ['src']);
  assert.deepEqual(findPullRequest('cd -P -- -x && gh pr create').cds, ['-x']);
  assert.equal(findPullRequest('cd - && gh pr create').unknown, 'cd -');
  // gh keeps the last --base, and so does the reader.
  assert.equal(findPullRequest('gh pr create --base main -B release').base, 'release');
  assert.deepEqual(findPullRequest('gh pr create --base main --base "$B"'), { cds: [], base: null, head: null, repo: null, unknown: '--base $B', movesHead: null });
  // A `cd` that may or may not have run makes the directory unknown.
  for (const cmd of ['cd ../b || cd ../a && gh pr create', 'cd b || true; gh pr create', 'cd b && make || gh pr create', 'false || cd b && gh pr create']) {
    assert.equal(findPullRequest(cmd).unknown, 'a cd joined by ||', cmd);
  }
  for (const cmd of ['git push || true; cd b && gh pr create', 'cd b && gh pr create || echo failed']) {
    assert.equal(findPullRequest(cmd).unknown, null, cmd);
  }
  // So does one after && in a list that ends before the PR: it may be skipped.
  for (const cmd of ['true && cd ../b; false && cd ../a; gh pr create', 'make && cd b\ngh pr create']) {
    assert.equal(findPullRequest(cmd).unknown, 'a cd after && that may not have run', cmd);
  }
  // Also when a subshell or a newline after && sits in that list.
  for (const cmd of ['false && cd a && (echo); gh pr create', '(false) && cd a; gh pr create', 'false && cd a && `true`; gh pr create', 'make &&\ncd b\ngh pr create']) {
    assert.equal(findPullRequest(cmd).unknown, 'a cd after && that may not have run', JSON.stringify(cmd));
  }
  assert.equal(findPullRequest('(x) || cd a && gh pr create').unknown, 'a cd joined by ||');
  assert.deepEqual(findPullRequest('(cd a) | cd b && gh pr create').cds, [], 'a cd in a pipeline after a subshell');
  // In the PR's own list, gh runs only if the cd did.
  assert.deepEqual(findPullRequest('make && cd b && gh pr create').cds, ['b']);
  assert.equal(findPullRequest('make && cd b && gh pr create').unknown, null);
  // A list sent to the background runs in a subshell: its cd moves nothing.
  assert.deepEqual(findPullRequest('cd a && make & gh pr create'), { cds: [], base: null, head: null, repo: null, unknown: null, movesHead: null });
  // `|&` (a pipe with stderr) and `&>`, `&>>` (a redirection) send nothing to the background.
  for (const cmd of ['cd a && make |& tee log && gh pr create', 'cd a && make &> log && gh pr create', 'cd a && make &>>log; gh pr create']) {
    assert.deepEqual(findPullRequest(cmd), { cds: ['a'], base: null, head: null, repo: null, unknown: null, movesHead: null }, cmd);
  }
  // A cd in an if, loop or case may not have run; one in a subshell there moves nothing.
  for (const cmd of ['if x; then cd a; fi; gh pr create', 'if x; then\ncd a\nelse\ngh pr create\nfi', 'for d in a; do cd a; done; gh pr create', 'case x in a) cd b;; esac; gh pr create', 'while cd ..; do gh pr create; done']) {
    assert.equal(findPullRequest(cmd).unknown, 'a cd inside an if, loop or case', JSON.stringify(cmd));
  }
  assert.equal(findPullRequest('if (cd a && make); then gh pr create; fi').unknown, null);
  assert.deepEqual(findPullRequest('if x; then make; fi; cd a && gh pr create').cds, ['a'], 'the if is closed');
  assert.equal(findPullRequest('if x; then git commit -m y; fi; gh pr create').movesHead, 'git commit');
  // --repo counts wherever gh takes it, and the last one wins.
  assert.equal(findPullRequest('gh -R o/r pr create').repo, 'o/r');
  assert.equal(findPullRequest('gh pr -Ro/r create --base dev').repo, 'o/r');
  assert.equal(findPullRequest('gh --repo a/b pr create -R o/r').repo, 'o/r');
  assert.equal(findPullRequest('cd "$DIR" && gh pr create').unknown, 'cd $DIR');
  assert.equal(findPullRequest('gh pr create --base "$B"').unknown, '--base $B');
  // Option values are consumed whole, as gh reads them; short switches cluster.
  assert.equal(findPullRequest("gh pr create --title '-Bdev' --base release").base, 'release');
  assert.equal(findPullRequest('gh pr create -t -Bdev').base, null);
  assert.equal(findPullRequest('gh pr create -dB release').base, 'release');
  assert.equal(findPullRequest('gh pr create -fBrelease').base, 'release');
  assert.deepEqual(findPullRequest('gh pr create --head agent/b -R o/r'), { cds: [], base: null, head: 'agent/b', repo: 'o/r', unknown: null, movesHead: null });
  // A command substitution in double quotes still runs; quoted text in it does not.
  assert.notEqual(findPullRequest('url="$(gh pr create --fill)"'), null);
  assert.notEqual(findPullRequest('echo "x `gh pr create`"'), null);
  assert.equal(findPullRequest('echo "$(echo gh pr create)"'), null);
  assert.equal(findPullRequest("echo \"$(cat <<'EOF'\ngh pr create\nEOF\n)\""), null);
  // An unquoted substitution is part of its command: the flags after it count.
  for (const body of ['"$(cat <<\'EOF\'\ndon\'t (break\nEOF\n)"', '"$(cat <<EOF\ndon\'t\nEOF)"', '"$(echo "a \'b" # don\'t\n)"', '"`echo \\"x\\"`"', "$'don\\'t'", '$((1 + (2)))']) {
    const pr = findPullRequest(`gh pr create --body ${body} --base dev --head other`);
    assert.deepEqual([pr.base, pr.head, pr.unknown], ['dev', 'other', null], body);
  }
  assert.equal(findPullRequest('gh pr create --body-file <(echo hi) --base dev').base, 'dev');
  assert.deepEqual(findPullRequest('make && cd b $(true) && gh pr create').cds, ['b']);
  assert.equal(findPullRequest('false || cd b"$(true)"; gh pr create').unknown, 'cd b$(true)');
  // Unquoted, an expansion can add flags of its own, wherever it stands.
  for (const [args, word] of [['$FLAGS', '$FLAGS'], ['--title $T', '$T'], ['--body $(printf body) --base dev', '$(printf body)'], ['--body `cat f`', '`cat f`'], ['"$@"', '$@'], ['"${args[@]}"', '${args[@]}'], ['"${!args[@]}"', '${!args[@]}']]) {
    assert.equal(findPullRequest(`gh pr create ${args}`).unknown, `the unquoted ${word}`, args);
  }
  assert.match(findPullRequest(`gh pr create "\${!${'a'.repeat(300)}[@]}"`).unknown, /^the unquoted/, 'a long array name');
  assert.equal(findPullRequest('gh pr create --body "$BODY" --title "${T} @me" --base dev').unknown, null);
  // GH_REPO set for the command, or earlier in the same shell.
  for (const cmd of ['GH_REPO=o/r gh pr create', 'env GH_REPO=o/r gh pr create', 'export GH_REPO=o/r; gh pr create', 'export A=1 GH_REPO="o/r" && gh pr create', 'GH_REPO=o/r; gh pr create']) {
    assert.equal(findPullRequest(cmd).ghRepo, 'o/r', cmd);
  }
  // One that may not run never clears an earlier value.
  assert.equal(findPullRequest('export GH_REPO=o/r; false && GH_REPO=; gh pr create').ghRepo, 'o/r');
  // One on the gh command itself does.
  assert.equal(findPullRequest('export GH_REPO=o/r; GH_REPO= gh pr create').ghRepo, '');
  for (const cmd of ['GH_REPO=o/r gh pr view; gh pr create', '(export GH_REPO=o/r); gh pr create', 'echo GH_REPO=o/r; gh pr create']) {
    assert.equal(findPullRequest(cmd).ghRepo, undefined, cmd);
  }
  // An earlier git command that can move HEAD is named; a push is not.
  assert.equal(findPullRequest("git add -A && git commit -m 'fix: x' && git push && gh pr create").movesHead, 'git commit');
  assert.equal(findPullRequest('git -C . checkout x; gh pr create').movesHead, 'git checkout');
  assert.equal(findPullRequest('git push -u origin HEAD && gh pr create').movesHead, null);
  // git run by its path is still git.
  assert.equal(findPullRequest("/usr/bin/git commit -m 'fix: x' && gh pr create --fill").movesHead, 'git commit');
  assert.equal(findPullRequest('C:\\\\Git\\\\cmd\\\\git.exe reset --hard; gh pr create').movesHead, 'git reset');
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

test('preflight checks the repository and base the PR command targets', (t) => {
  const home = createRepo(); // stays on main: not an agent branch
  const other = createRepo();
  t.after(() => (home.cleanup(), other.cleanup()));
  other.branch('agent/bugfix-7-x');
  runProcess('git', ['branch', 'release', 'main'], { cwd: other.dir });
  const otherRoot = runProcess('git', ['rev-parse', '--show-toplevel'], { cwd: other.dir }).stdout.trim();
  const checks = [];
  const retry = JSON.stringify({ verdict: 'RETRY', kind: 'bugfix', notes: [], proven: false, reasons: ['weak'] });
  const deps = {
    ...defaultDeps,
    run: (cmd, args, opts) => (args.includes('--local') ? (checks.push({ args, cwd: opts.cwd }), { code: 3, stdout: retry, stderr: '' }) : runProcess(cmd, args, opts)),
  };
  const dir = other.dir.replace(/\\/g, '/');

  // The hook runs before the user approves the command, so it never runs
  // tests in a repository the line `cd`s into. From a non-agent checkout it
  // stays silent (the session is not eligible); from an agent branch into
  // another repo it fails open and says why.
  const outside = { decision: 'none', warning: 'mergeproof preflight skipped: gh pr create runs outside this session\'s repository' };
  assert.deepEqual(preflight(bash(`cd '${dir}' && gh pr create --fill`, home.dir), deps), { decision: 'none' });
  assert.deepEqual(preflight(bash(`cd '${home.dir.replace(/\\/g, '/')}' && gh pr create`, other.dir), deps), outside);
  // Eligibility comes before any warning: a non-agent session stays silent.
  assert.deepEqual(preflight(bash('gh pr create --base "$B"', home.dir), deps), { decision: 'none' });
  assert.equal(checks.length, 0);
  // A `cd` that stays inside the session's repository is followed.
  assert.equal(preflight(bash('cd src && gh pr create --fill', other.dir), deps).decision, 'deny');
  assert.equal(resolve(checks[0].cwd), resolve(otherRoot));
  assert.ok(!checks[0].args.includes('--base'), 'no --base: check uses the default base');

  // An explicit base is the base check --local compares against.
  preflight(bash('gh pr create --base release', other.dir), deps);
  assert.deepEqual(checks[1].args.slice(-2), ['--base', 'release']);
  const missing = preflight(bash('gh pr create -B nope', other.dir), deps);
  assert.equal(missing.decision, 'none');
  assert.match(missing.warning, /no local ref nope for base nope/);

  // A directory or base the line computes at run time: fail open, say why.
  const dynamic = preflight(bash('cd "$REPO" && gh pr create', other.dir), deps);
  assert.deepEqual(dynamic, { decision: 'none', warning: 'mergeproof preflight skipped: cannot resolve cd $REPO before it runs' });
  // So is a `cd` that may or may not have run.
  const either = preflight(bash('cd src || cd .. && gh pr create', other.dir), deps);
  assert.deepEqual(either, { decision: 'none', warning: 'mergeproof preflight skipped: cannot resolve a cd joined by || before it runs' });

  // Anything that makes the check judge another commit, branch or repository.
  const skipped = (cmd) => preflight(bash(cmd, other.dir), deps).warning;
  assert.match(skipped("git commit -m 'fix: x' && gh pr create --fill"), /git commit runs before gh pr create/);
  // gh does not push with --head, so even the checked-out branch's name (or
  // another owner's branch of that name) may not hold this HEAD on GitHub.
  for (const head of ['agent/other', 'agent/bugfix-7-x', 'me:agent/bugfix-7-x']) {
    assert.match(skipped(`gh pr create --head ${head}`), /--head .* opens the branch as it is on GitHub/, head);
  }
  assert.match(skipped('gh pr create --repo upstream/x'), /--repo upstream\/x: cannot tell which remote/);
  assert.match(skipped('GH_REPO=upstream/x gh pr create'), /GH_REPO is set to upstream\/x/);
  for (const cmd of ['gh pr create', 'false && GH_REPO=; gh pr create']) {
    assert.match(preflight(bash(cmd, other.dir), { ...deps, env: { GH_REPO: 'upstream/x' } }).warning, /GH_REPO is set to upstream\/x/, cmd);
  }
  assert.equal(preflight(bash('GH_REPO= gh pr create', other.dir), { ...deps, env: { GH_REPO: 'upstream/x' } }).decision, 'deny', 'cleared for gh: checked');
  checks.pop();
  assert.match(skipped('gh pr create $FLAGS'), /cannot resolve the unquoted \$FLAGS before it runs/);
  assert.equal(checks.length, 2);

  // With several remotes, --base is looked up on the one gh resolves.
  runProcess('git', ['remote', 'add', 'origin', 'https://example.invalid/fork.git'], { cwd: other.dir });
  runProcess('git', ['remote', 'add', 'upstream', 'https://example.invalid/main.git'], { cwd: other.dir });
  assert.match(skipped('gh pr create --base release'), /cannot tell which remote --base release is on/);
  assert.match(skipped('gh pr create'), /cannot tell which remote the default base is on/);
  runProcess('git', ['config', 'remote.upstream.gh-resolved', 'base'], { cwd: other.dir });
  assert.match(skipped('gh pr create --base release'), /no local ref upstream\/release/);
  runProcess('git', ['update-ref', 'refs/remotes/upstream/release', 'main'], { cwd: other.dir });
  preflight(bash('gh pr create --base release', other.dir), deps);
  assert.deepEqual(checks.at(-1).args.slice(-2), ['--base', 'upstream/release']);
  // Without --base, gh uses the default branch of that same remote.
  assert.match(skipped('gh pr create'), /cannot tell the default branch of upstream; run git remote set-head upstream --auto/);
  runProcess('git', ['symbolic-ref', 'refs/remotes/upstream/HEAD', 'refs/remotes/upstream/release'], { cwd: other.dir });
  preflight(bash('gh pr create --fill', other.dir), deps);
  assert.deepEqual(checks.at(-1).args.slice(-2), ['--base', 'upstream/release']);
  // The branch's gh-merge-base setting comes before the default branch, after --base.
  runProcess('git', ['config', 'branch.agent/bugfix-7-x.gh-merge-base', 'dev'], { cwd: other.dir });
  assert.match(skipped('gh pr create'), /no local ref upstream\/dev for base dev/);
  preflight(bash('gh pr create --base release', other.dir), deps);
  assert.deepEqual(checks.at(-1).args.slice(-2), ['--base', 'upstream/release']);
  runProcess('git', ['config', '--unset', 'branch.agent/bugfix-7-x.gh-merge-base'], { cwd: other.dir });
  // The same for origin: no guess at origin/main when its default is unknown.
  runProcess('git', ['remote', 'remove', 'upstream'], { cwd: other.dir });
  runProcess('git', ['update-ref', 'refs/remotes/origin/main', 'main'], { cwd: other.dir });
  assert.match(skipped('gh pr create'), /cannot tell the default branch of origin; run git remote set-head origin --auto/);
  runProcess('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], { cwd: other.dir });
  preflight(bash('gh pr create', other.dir), deps);
  assert.deepEqual(checks.at(-1).args.slice(-2), ['--base', 'origin/main']);
  // A fork's only remote, resolved by gh to its parent repository: the base is
  // on a repository no local remote tracks.
  runProcess('git', ['update-ref', 'refs/remotes/origin/release', 'main'], { cwd: other.dir });
  runProcess('git', ['config', 'remote.origin.gh-resolved', 'parent-owner/main'], { cwd: other.dir });
  const before = checks.length;
  assert.match(skipped('gh pr create --base release'), /gh resolves the base repository to parent-owner\/main/);
  assert.match(skipped('gh pr create'), /gh resolves the base repository to parent-owner\/main/);
  assert.equal(checks.length, before);
  // gh takes the first remote with a gh-resolved value in its own order
  // (upstream, github, origin, others), whatever the value.
  runProcess('git', ['remote', 'add', 'upstream', 'https://example.invalid/main.git'], { cwd: other.dir });
  runProcess('git', ['config', 'remote.upstream.gh-resolved', 'base'], { cwd: other.dir });
  runProcess('git', ['update-ref', 'refs/remotes/upstream/release', 'main'], { cwd: other.dir });
  preflight(bash('gh pr create --base release', other.dir), deps);
  assert.deepEqual(checks.at(-1).args.slice(-2), ['--base', 'upstream/release']);
  runProcess('git', ['config', '--unset', 'remote.upstream.gh-resolved'], { cwd: other.dir });
  runProcess('git', ['config', 'remote.origin.gh-resolved', 'base'], { cwd: other.dir });
  runProcess('git', ['config', 'remote.upstream.gh-resolved', 'parent-owner/main'], { cwd: other.dir });
  assert.match(skipped('gh pr create --base release'), /gh resolves the base repository to parent-owner\/main/);
  // Two other names, both resolved: gh's order between them is not fixed.
  runProcess('git', ['remote', 'remove', 'upstream'], { cwd: other.dir });
  runProcess('git', ['remote', 'remove', 'origin'], { cwd: other.dir });
  for (const name of ['a', 'b']) {
    runProcess('git', ['remote', 'add', name, `https://example.invalid/${name}.git`], { cwd: other.dir });
    runProcess('git', ['config', `remote.${name}.gh-resolved`, name === 'a' ? 'base' : 'o/b'], { cwd: other.dir });
  }
  assert.match(skipped('gh pr create --base release'), /several remotes have a gh-resolved value/);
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
