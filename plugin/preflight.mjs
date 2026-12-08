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
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../src/adapters/process.mjs';
import { CONFIG_FILE, loadConfig } from '../src/config.mjs';

const BIN = fileURLToPath(new URL('../bin/mergeproof.mjs', import.meta.url));
// The same bound loop.mjs gives check --local; hooks.json allows 20 minutes.
export const CHECK_TIMEOUT_MS = 19 * 60 * 1000;
const MAX_REASONS = 3;

// `gh pr create` (or its alias `gh pr new`) anywhere in a shell line, also
// after `cd x &&`, `;` or a subshell.
const PR_CREATE = /(?:^|[\s;&|(`])gh\s+pr\s+(?:create|new)(?=\s|$|[;&|)`])/;

export function opensPullRequest(command) {
  return typeof command === 'string' && PR_CREATE.test(command);
}

export const defaultDeps = {
  run: runProcess,
  exists: existsSync,
  loadConfig,
  node: process.execPath,
};

/**
 * What the hook does for one PreToolUse input:
 *   { decision: 'none' }                       let it through, say nothing
 *   { decision: 'deny', reason }               RETRY: the agent can fix the proof
 *   { decision: 'ask', reason }                HUMAN, not proven: the user decides
 *   { decision: 'none', warning }              preflight could not run; fail open
 */
export function preflight(input, deps = defaultDeps) {
  if (input?.tool_name !== 'Bash' || !opensPullRequest(input?.tool_input?.command)) return { decision: 'none' };
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();

  const top = deps.run('git', ['rev-parse', '--show-toplevel'], { cwd });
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

  const res = deps.run(deps.node, [BIN, 'check', '--local', '--json'], { cwd: root, timeoutMs: CHECK_TIMEOUT_MS });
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

