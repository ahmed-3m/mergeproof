#!/usr/bin/env node
// Claude Code plugin hook (PreToolUse on Bash). Before an agent opens a pull
// request with `gh pr create` from an agent branch of a mergeproof repo, it
// runs the gate's own `check --local` and stops a change the gate would not
// prove, so the agent fixes it now instead of after a RETRY.
//
// A convenience for the agent, never a control: it runs on the agent's own
// machine, so it decides nothing. The gate in the repo's CI decides. Anything
// unexpected (not a git repo, no config, check could not run) lets the
// command through.
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../src/adapters/process.mjs';
import { CONFIG_FILE, loadConfig } from '../src/config.mjs';
import { findPullRequest } from './shell.mjs';

const BIN = fileURLToPath(new URL('../bin/mergeproof.mjs', import.meta.url));
// The same bound loop.mjs gives check --local; hooks.json allows 20 minutes.
export const CHECK_TIMEOUT_MS = 19 * 60 * 1000;
const MAX_REASONS = 3;
// gh's remote order (context/remote.go, remoteNameSortScore): higher first.
const REMOTE_SCORE = { upstream: 3, github: 2, origin: 1 };

// Whether the line runs `gh pr create` (or its alias `gh pr new`) as a
// command: also after `cd x &&`, `;` or in a subshell, never as an argument,
// inside quotes or in a heredoc body.
export function opensPullRequest(command) {
  return findPullRequest(command) !== null;
}

// Where the PR command runs: the hook's cwd, then each `cd` before it. Git
// Bash on Windows writes drives as /c/...
function targetDir(cwd, cds) {
  let dir = cwd;
  for (const raw of cds) {
    let d = raw === '~' || raw.startsWith('~/') ? homedir() + raw.slice(1) : raw;
    if (process.platform === 'win32') d = d.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:');
    dir = resolve(dir, d);
  }
  return dir;
}

function norm(p) {
  let real;
  try {
    real = realpathSync.native(p);
  } catch {
    real = resolve(p);
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}
const samePath = (a, b) => norm(a) === norm(b);
function isInside(dir, root) {
  const rel = relative(norm(root), norm(dir));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export const defaultDeps = {
  run: runProcess,
  exists: existsSync,
  loadConfig,
  node: process.execPath,
  env: process.env,
};

/**
 * What the hook does for one PreToolUse input:
 *   { decision: 'none' }                       let it through, say nothing
 *   { decision: 'deny', reason }               RETRY: the agent can fix the proof
 *   { decision: 'ask', reason }                HUMAN, not proven: the user decides
 *   { decision: 'none', warning }              preflight could not run; fail open
 */
export function preflight(input, deps = defaultDeps) {
  if (input?.tool_name !== 'Bash') return { decision: 'none' };
  const pr = findPullRequest(input?.tool_input?.command);
  if (!pr) return { decision: 'none' };
  const sessionCwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();

  // Eligibility first, all on the session's own repository: outside a
  // mergeproof repo, with mode off or off an agent branch the hook stays silent.
  const top = deps.run('git', ['rev-parse', '--show-toplevel'], { cwd: sessionCwd });
  if (top.code !== 0) return { decision: 'none' };
  const root = top.stdout.trim();
  if (!deps.exists(join(root, CONFIG_FILE))) return { decision: 'none' };

  let config;
  try {
    config = deps.loadConfig(root);
  } catch (err) {
    return { decision: 'none', warning: `mergeproof preflight skipped: ${firstLine(err.message)}` };
  }
  if (config.mode === 'off') return { decision: 'none' };

  // Only branches the gate would judge. An empty prefix list gates every branch.
  const branch = deps.run('git', ['branch', '--show-current'], { cwd: root }).stdout.trim();
  const prefixes = config.agents.branchPrefixes;
  if (prefixes.length > 0 && !prefixes.some((p) => branch.startsWith(p))) return { decision: 'none' };

  // From here on, whenever the check might judge something other than the
  // pull request this line opens, let the command through and say why.
  const skip = (why) => ({ decision: 'none', warning: `mergeproof preflight skipped: ${why}` });
  if (pr.unknown) return skip(`cannot resolve ${pr.unknown} before it runs`);

  // The hook runs before the user approves the command, and check --local runs
  // the repo's tests. So it only ever runs them in the session's own
  // repository: a `cd` elsewhere (another clone, a nested repo) is left alone.
  if (pr.cds.length > 0) {
    const dir = targetDir(sessionCwd, pr.cds);
    const inside = isInside(dir, root) && deps.run('git', ['rev-parse', '--show-toplevel'], { cwd: dir });
    if (!inside || inside.code !== 0 || !samePath(inside.stdout.trim(), root)) {
      return skip('gh pr create runs outside this session\'s repository');
    }
  }
  // The check reads HEAD now; a commit earlier in the line would change it.
  if (pr.movesHead) return skip(`${pr.movesHead} runs before gh pr create in the same command; run gh pr create on its own to get the preflight`);
  // With --head, gh does not push: the pull request gets whatever that branch
  // (maybe in another owner's repository) holds on GitHub, not this HEAD.
  if (pr.head !== null) return skip(`gh pr create --head ${pr.head} opens the branch as it is on GitHub, which may not be this HEAD`);
  if (pr.repo !== null) return skip(`gh pr create --repo ${pr.repo}: cannot tell which remote it targets`);
  // GH_REPO, set in the line or inherited, stands in for --repo.
  const ghRepo = pr.ghRepo ?? deps.env?.GH_REPO;
  if (ghRepo) return skip(`GH_REPO is set to ${ghRepo}: cannot tell which remote gh pr create targets`);

  const args = [BIN, 'check', '--local', '--json'];
  const base = resolveBase(root, branch, pr.base, deps);
  if (base.skip) return skip(base.skip);
  if (base.ref) args.push('--base', base.ref);
  const res = deps.run(deps.node, args, { cwd: root, timeoutMs: CHECK_TIMEOUT_MS });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    // check died before printing a verdict.
  }
  if (!json || typeof json !== 'object' || typeof json.verdict !== 'string') {
    const why = res.timedOut ? 'it timed out' : firstLine(res.stderr || res.stdout || 'no output');
    return { decision: 'none', warning: `mergeproof preflight could not run check --local: ${why}` };
  }
  if (json.proven === true) return { decision: 'none' };

  // As in loop.mjs: tampering and early stops carry no proof notes, their
  // verdict notes say why.
  const failed = (json.notes ?? []).filter((n) => n && n.ok === false).map((n) => String(n.text));
  const reasons = (Array.isArray(json.reasons) && json.reasons.length > 0 ? json.reasons.map(String) : failed).slice(0, MAX_REASONS);
  const head = `mergeproof check --local: ${json.verdict}${json.kind ? ` (kind: ${json.kind})` : ''}`;
  const why = reasons.length > 0 ? reasons.join('; ') : 'the proof did not hold';
  if (json.verdict === 'RETRY') {
    return {
      decision: 'deny',
      reason: `${head}. The gate would not prove this change: ${why}. Fix that, commit, and open the pull request again. Never weaken or delete an existing test to get there.`,
    };
  }
  return {
    decision: 'ask',
    reason: `${head}. This change would go to a human reviewer, not merge on its own: ${why}. Open the pull request only if that is intended.`,
  };
}

// The local ref for the base branch gh will use: { ref }, { ref: null } when
// check --local's own default is that branch, or { skip } with the reason it
// cannot be told. The base is --base, else the branch's gh-merge-base setting,
// else the default branch, on the repository gh resolves: the only remote, or
// the one `gh repo set-default` marked. Like gh (context.go, BaseRepo), the
// first remote with a gh-resolved value wins, in gh's order: upstream, github,
// origin, then the rest. A value that names a repository (OWNER/REPO, say a
// fork's parent) points gh at a repository no local remote may track.
function resolveBase(root, branch, flag, deps) {
  const git = (...args) => deps.run('git', args, { cwd: root });
  const setting = flag === null && branch ? git('config', '--get', `branch.${branch}.gh-merge-base`).stdout.trim() : '';
  const base = flag ?? (setting || null);
  const named = flag !== null ? `--base ${flag}` : base ? `base ${base}` : 'the default base';
  const remotes = git('remote').stdout.split('\n').map((r) => r.trim()).filter(Boolean);
  const resolved = remotes
    .map((name) => ({ name, score: REMOTE_SCORE[name.toLowerCase()] ?? 0, value: git('config', '--get', `remote.${name}.gh-resolved`).stdout.trim() }))
    .filter((r) => r.value !== '')
    .sort((a, b) => b.score - a.score);
  const first = resolved[0];
  // gh does not order the other names among themselves: two of them is a guess.
  if (first && resolved.some((r) => r !== first && r.score === first.score && (r.value !== 'base' || first.value !== 'base'))) {
    return { skip: `several remotes have a gh-resolved value; cannot tell which one gh uses for ${named}` };
  }
  if (first && first.value !== 'base') return { skip: `gh resolves the base repository to ${first.value}, which may not be a local remote` };
  const remote = first?.name ?? (remotes.length === 1 ? remotes[0] : null);
  if (remotes.length > 1 && !remote) return { skip: `cannot tell which remote ${named} is on; run gh repo set-default` };
  if (base === null) {
    // check --local already defaults to origin's default branch.
    if (!remote || remote === 'origin') return { ref: null };
    const head = git('symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`);
    if (head.code !== 0) return { skip: `cannot tell the default branch of ${remote}; run git remote set-head ${remote} --auto` };
    return { ref: head.stdout.trim() };
  }
  const ref = remote ? `${remote}/${base}` : base;
  if (git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`).code !== 0) return { skip: `no local ref ${ref} for base ${base}; fetch it first` };
  return { ref };
}

function firstLine(text) {
  return String(text).trim().split('\n')[0].slice(0, 200);
}

/** Hook entry (run by hook.mjs): PreToolUse JSON on stdin, a decision on stdout. */
export function main(stdinText, deps = defaultDeps) {
  let input;
  try {
    input = JSON.parse(stdinText);
  } catch {
    return { code: 0, stdout: '', stderr: '' };
  }
  const result = preflight(input, deps);
  if (result.warning) return { code: 1, stdout: '', stderr: `${result.warning}\n` }; // non-blocking: shown to the user
  if (result.decision === 'none') return { code: 0, stdout: '', stderr: '' };
  const out = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: result.decision,
      permissionDecisionReason: result.reason,
    },
  };
  return { code: 0, stdout: `${JSON.stringify(out)}\n`, stderr: '' };
}

