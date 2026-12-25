import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseFlags } from '../args.mjs';
import { UsageError } from '../errors.mjs';
import { CONFIG_FILE, parseConfig } from '../config.mjs';
import { bucketPaths } from '../classify.mjs';
import { MEASURABLE, addedLineNumbers, computeDiffCoverage, measureAddedLines, refactorHold } from '../coverage.mjs';
import { proveChange } from '../prove.mjs';
import { renderReason } from '../reasons.mjs';
import { decide } from '../decide.mjs';
import { DEFAULT_LEDGER, readLedger, trustFor, verifyLedger } from '../ledger.mjs';
import { EXIT_CODES, MAX_NOTES, formatVerdict, makeVerdict } from '../verdict.mjs';
import { notAnAgentPr, identityFor } from '../agents.mjs';
import { inspect } from '../inspect.mjs';
import { VERDICT_FILE_SCHEMA, writeVerdictFile, MAX_REASONS } from '../verdictfile.mjs';
import { land } from '../land.mjs';
import * as git from '../adapters/git.mjs';
import * as gh from '../adapters/gh.mjs';
import { runTests } from '../adapters/runner.mjs';
import * as sandbox from '../adapters/sandbox.mjs';

export const defaultDeps = { git, gh, runTests, sandbox, now: () => new Date(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), cwd: () => process.cwd(), print: (s) => console.log(s) };

// Worktrees are shared node_modules with the checkout: classification sends any
// manifest change to `deps`, which is never tested, so base and head always have
// the same dependencies when tests run. `src` is the checkout's node_modules,
// or under --test-user a mirror of it the test user can read.
function linkNodeModules(src, dir) {
  if (existsSync(src) && !existsSync(join(dir, 'node_modules'))) symlinkSync(src, join(dir, 'node_modules'), 'junction');
}

// PR test code runs in worktrees that share the checkout's .git directory. It
// could plant a hook, an fsmonitor or a filter driver in the shared git config,
// or rewrite the ledger, and the gate's next git call or write would act on it.
// These paths are fingerprinted before and after the proof runs; any change
// is tampering, and git is not called again.
function guardedPaths(commonDir, ledgerPath) {
  // refs/HEAD/packed-refs and alternates are the same class of shared-.git
  // write: a planted ref or an alternates redirect changes what the gate's
  // next git call reads.
  const paths = ['config', 'config.worktree', 'hooks', 'info', 'refs', 'HEAD', 'packed-refs', 'objects/info/alternates'].map((p) => join(commonDir, p));
  return ledgerPath ? [...paths, ledgerPath] : paths;
}

function fingerprint(paths) {
  const h = createHash('sha256');
  const add = (p) => {
    h.update(`\0${p}\0`);
    if (!existsSync(p)) return void h.update('-');
    const st = statSync(p);
    if (!st.isDirectory()) return void h.update(readFileSync(p));
    for (const name of readdirSync(p).sort()) add(join(p, name));
  };
  paths.forEach(add);
  return h.digest('hex');
}

/**
 * The gate itself, PROTOTYPE.md flows 1-3:
 *   classifyKind → detectTampering → proveChange → decide.
 * Reads nothing from the PR's own config: `config` comes from the base branch.
 * With `testUser` (check --test-user) the PR's tests run as that unprivileged
 * OS user, and everything it still runs is killed before the proof is read.
 */
export function evaluate({ root, baseSha, headSha, config, configSha = null, claims, ci, issueLabels = [], agent, model, ledger, ledgerPath = null, testUser = null }, deps = defaultDeps) {
  const { kind, files, testFiles, addedLines, tamperNotes, holdNotes: pathHolds, missingTest } = inspect({ root, baseSha, headSha, config, claims, issueLabels }, deps);
  let holdNotes = pathHolds;
  if (tamperNotes.length > 0) return { kind, files, tamperNotes, holdNotes, proof: null, verdict: decide({ kind, tamperNotes }) };

  const newTests = files.filter((f) => f.status === 'A' && testFiles.includes(f.path)).map((f) => f.path);
  // Diff-line coverage (proof.minDiffCoverage > 0): the share of its added
  // executable source lines the PR must have the head suite execute. The diff
  // and the head worktree live here, not in proveChange, so the proof stays
  // pure: evaluate() attaches the ratio to the head run, the proof reads it.
  const wantCoverage = config.proof.minDiffCoverage > 0;
  // Refactors are measured by default (proof.minRefactorCoverage), unless
  // inspect() already held the PR for a file that cannot be measured.
  const sources = bucketPaths(files.map((f) => f.path), config).source;
  const wantMeasure = kind === 'refactor' && config.proof.minRefactorCoverage > 0 && sources.every((p) => MEASURABLE.test(p));
  const addedCounts = Object.fromEntries(files.map((f) => [f.path, f.added]));
  // An image has no lines to run; one that git counts lines in is text, so it stays in.
  const sourceFiles = wantCoverage || wantMeasure ? sources.filter((p) => addedCounts[p] > 0 || !git.BINARY_ASSET.test(p)) : [];
  let diffAdded = {};
  let unread = false; // too large to read: no line of it is known to have run
  try {
    const paths = files.filter((f) => f.added !== 0 && sourceFiles.includes(f.path)).flatMap((f) => (f.oldPath ? [f.oldPath, f.path] : [f.path]));
    if (paths.length > 0) diffAdded = addedLineNumbers(deps.git.diff(root, baseSha, headSha, paths));
  } catch (err) {
    if (!git.isTooLarge(err)) throw err;
    unread = true;
  }
  let measured = null; // of the last full head run, the one that decides
  const trees = {};
  let sandboxed = null; // { user, home, modules } once the first worktree is handed over
  const tree = (which) => {
    if (!trees[which]) {
      const dir = deps.git.addWorktree(root, which === 'base' ? baseSha : headSha);
      trees[which] = dir;
      if (which === 'base') deps.git.checkoutFiles(dir, headSha, newTests);
      const modules = join(root, 'node_modules');
      if (testUser) {
        sandboxed ??= {
          user: testUser,
          home: deps.sandbox.makeHome(testUser),
          modules: existsSync(modules) ? deps.sandbox.shareModules(modules) : null,
        };
        if (sandboxed.modules) linkNodeModules(sandboxed.modules, dir);
        deps.sandbox.claim(dir, testUser);
      } else {
        linkNodeModules(modules, dir);
      }
    }
    return trees[which];
  };
  const runner = (which) => (only) => {
    const dir = tree(which);
    const collect = (wantCoverage || wantMeasure) && which === 'head' && only === null;
    const run = deps.runTests(dir, {
      testCommand: config.testCommand,
      testFileCommand: config.testFileCommand,
      only,
      timeoutSec: config.limits.testTimeoutSec,
      testUser: sandboxed,
      collectCoverage: collect,
    });
    // Read while the worktree still exists: offsets are mapped to lines from
    // the very files that ran. No V8 data (a non-Node runner) leaves the ratio
    // unset and the coverage proof simply does not fire.
    if (collect && wantMeasure) {
      measured = measureAddedLines({ addedLinesByFile: diffAdded, addedCounts, sourceFiles, v8Coverage: run.v8Coverage ?? [], repoRoot: dir });
    }
    if (collect && wantCoverage && Array.isArray(run.v8Coverage)) {
      run.coverageRatio = unread ? 0 : computeDiffCoverage({ addedLinesByFile: diffAdded, sourceFiles, v8Coverage: run.v8Coverage, repoRoot: dir }).ratio;
    }
    return run;
  };
  const guarded = guardedPaths(deps.git.commonDir(root), ledgerPath);
  const before = fingerprint(guarded);
  let proof;
  let tampered = false;
  try {
    proof = proveChange(kind, { files, addedLines, missingTest, config, ci, runBase: runner('base'), runHead: runner('head') });
  } finally {
    // Nothing the tests started may outlive the proof: kill it, then take the
    // worktrees back, before the fingerprint is compared.
    if (sandboxed) {
      deps.sandbox.killAll(testUser);
      for (const dir of [...Object.values(trees), sandboxed.home]) deps.sandbox.release(dir);
      rmSync(sandboxed.home, { recursive: true, force: true });
      if (sandboxed.modules) rmSync(dirname(sandboxed.modules), { recursive: true, force: true });
    }
    tampered = fingerprint(guarded) !== before;
    for (const dir of Object.values(trees)) {
      if (tampered) rmSync(dir, { recursive: true, force: true });
      else deps.git.removeWorktree(root, dir);
    }
  }
  if (tampered) {
    const note = { ok: false, rule: 'testRunTamperedRepo', text: 'test run changed the git config, hooks or ledger' };
    return { kind, files, tamperNotes: [note], holdNotes, proof: null, tampered, verdict: decide({ kind, tamperNotes: [note] }) };
  }
  // Tampering found during the proof (a dropped test count), not a failed
  // proof: HUMAN with no retry. proof.ok is false, so the PR is never recorded.
  if (proof.tamperNotes?.length > 0) {
    return { kind, files, tamperNotes: proof.tamperNotes, holdNotes, proof, verdict: decide({ kind, tamperNotes: proof.tamperNotes }) };
  }
  // The proof held, but the tests it rests on may never have run the change.
  // That is a hold, not a failed proof: the PR goes to a human, and still
  // counts as a proven one when they merge it.
  const holdReason = wantMeasure && proof.ok ? refactorHold(measured, config.proof.minRefactorCoverage) : null;
  if (holdReason) holdNotes = [...holdNotes, { ok: false, text: renderReason(holdReason) }];
  // Trust is earned per (kind, agent, model) from the ledger — and, when the
  // base branch asks for it (trust.verifyCommits), only from outcomes whose
  // merge commit is real history of the gated base (configSha, the fetched
  // base tip; the merge-base before it otherwise). The ledger on disk is
  // never rewritten: verification is a read-time view, so a forged
  // mergeproof-ledger entry buys nothing and a rebase cannot erase a revert.
  const ledgerView = config.trust.verifyCommits
    ? verifyLedger(ledger, (o) => deps.git.isAncestor(root, o.mergeCommit, configSha ?? baseSha))
    : ledger;
  const trust = kind ? trustFor(ledgerView, { kind, agent, model }, config.trust) : null;
  return { kind, files, tamperNotes, holdNotes, holdReasons: holdReason ? [holdReason] : [], proof, trust, verdict: decide({ kind, tamperNotes, proof, trust, holdNotes }) };
}

// What a caller that branches on more than the verdict needs (the agent loop
// decides readiness from these): whether a proof ran and held, and why not.
// Additive to the frozen verdict JSON. Failed notes only, already capped at
// three, so the reasons stay as short as the verdict's own notes.
function proofFields(proof) {
  return {
    proven: proof?.ok === true && !proof.weak,
    reasons: (proof?.notes ?? []).filter((n) => n.ok === false).map((n) => n.text).slice(0, MAX_NOTES),
  };
}

// PROTOTYPE.md flows 1-3, in order:
//   loadConfig → classifyKind → detectTampering → proveChange → decide
//   → (enforce mode) merge with trailer → appendOutcome to the ledger
export async function runCheck(argv, deps = defaultDeps) {
  const { positionals, flags } = parseFlags(argv, ['local', 'dry-run', 'json', 'prove-outsider'], ['base', 'agent', 'model', 'skill', 'attempt', 'issue', 'ledger', 'verdict-out', 'head', 'test-user']);
  const testUser = flags['test-user'];
  if (testUser !== null && !deps.sandbox.TEST_USER.test(testUser)) throw new UsageError('--test-user must be a plain user name');
  if (flags.local && positionals.length > 0) {
    throw new UsageError('use either <pr-url> or --local, not both');
  }
  if (flags.local && flags.issue !== null) {
    throw new UsageError('--issue only applies to a pull request, not --local');
  }
  if (flags.local && flags['verdict-out'] !== null) {
    throw new UsageError('--verdict-out only applies to a pull request, not --local');
  }
  if (flags.local && flags.head !== null) {
    throw new UsageError('--head only applies to a pull request, not --local');
  }
  if (flags.local && flags['prove-outsider']) {
    throw new UsageError('--prove-outsider only applies to a pull request, not --local');
  }
  if (flags.head !== null && !/^[0-9a-f]{40}$/.test(flags.head)) {
    throw new UsageError('--head must be a 40-character commit sha');
  }
  if (!flags.local && positionals.length !== 1) {
    throw new UsageError('expected exactly one <pr-url>, or --local');
  }
  const attempts = flags.attempt === null ? 1 : Number(flags.attempt);
  if (!Number.isInteger(attempts) || attempts < 1) throw new UsageError('--attempt must be a positive integer');
  const issue = flags.issue === null ? null : Number(flags.issue);
  if (issue !== null && (!Number.isInteger(issue) || issue < 1)) throw new UsageError('--issue must be an issue number');
  const prUrl = flags.local ? null : positionals[0];
  if (prUrl && !gh.parsePrUrl(prUrl)) throw new UsageError(`not a pull request URL: ${prUrl}`);

  const root = deps.git.topLevel(deps.cwd());
  // Before anything is fetched or run: the test user exists and sudo needs no password.
  if (testUser !== null) deps.sandbox.check(testUser);
  const ledgerPath = resolve(root, flags.ledger ?? DEFAULT_LEDGER);
  let input;
  let pr = null;
  if (prUrl) {
    pr = deps.gh.getPullRequest(prUrl);
    deps.git.fetch(root, [`+refs/heads/${pr.baseRef}:refs/mergeproof/base`, `+refs/pull/${pr.number}/head:refs/mergeproof/head`]);
    // One coherent snapshot: the fetched base tip is the single source for the
    // gate config AND the merge-base, so a PR whose base moved between the API
    // answer and the fetch cannot make check and apply disagree later.
    const baseTip = deps.git.revParse(root, 'refs/mergeproof/base');
    input = {
      baseSha: deps.git.mergeBase(root, baseTip, pr.headSha),
      configSha: baseTip,
      headSha: pr.headSha,
      claims: { title: pr.title, labels: pr.labels, subjects: pr.subjects },
      ci: gh.checksState(pr.checks),
      // Only the issue the workflow dispatched the agent for; "closes #N" in the PR is agent-written.
      issueLabels: issue ? deps.gh.issueLabels(prUrl, [issue]) : [],
      agent: flags.agent ?? pr.author,
    };
  } else {
    const headSha = deps.git.revParse(root, 'HEAD');
    const configSha = deps.git.revParse(root, flags.base ?? deps.git.defaultBranch(root));
    const baseSha = deps.git.mergeBase(root, configSha, headSha);
    input = { baseSha, configSha, headSha, claims: { subjects: deps.git.commitSubjects(root, baseSha, headSha) }, ci: null, issueLabels: [] };
    input.agent = flags.agent ?? process.env.MERGEPROOF_AGENT ?? 'local';
  }
  input.model = flags.model ?? process.env.MERGEPROOF_MODEL ?? 'unknown';
  // The gate config is today's base branch tip, never the PR and never an old
  // merge-base the PR happened to branch from.
  const config = parseConfig(deps.git.showFile(root, input.configSha, CONFIG_FILE), `${CONFIG_FILE} (base ${input.configSha.slice(0, 7)})`);
  // A login with an identity in that config (agents.identities) carries its
  // own trust bucket, replacing the workflow's flags; logins without one keep
  // them. `check --local` never resolves an identity — flags/env as before.
  if (pr) {
    ({ agent: input.agent, model: input.model } = identityFor(pr, config, { agent: input.agent, model: input.model }));
  }

  // The workflow pins the head whose CI completed (--head, from the triggering
  // event). If the PR has moved since, gating the live head would judge a
  // commit its CI never covered; this run stands down instead and the push's
  // own CI starts a fresh one. The verdict file still gets written — naming
  // the CI'd commit, proven false — so apply's moved-head refusal supersedes
  // this run with nothing written: no label, no comment, no merge.
  const writeHandoff = (fields) =>
    writeVerdictFile(resolve(deps.cwd(), flags['verdict-out']), {
      schema: VERDICT_FILE_SCHEMA,
      url: pr.url,
      pr: pr.number,
      agent: input.agent,
      model: input.model,
      skill: flags.skill ?? null,
      attempts,
      issue,
      ...fields,
    });
  if (pr && flags.head !== null && pr.headSha !== flags.head) {
    // No kind: the CI'd commit may be gone after a force-push, and apply
    // refuses a moved head before it reads anything else from the file.
    const verdict = makeVerdict('HUMAN', { kind: null, notes: [{ ok: false, text: 'PR changed after its CI completed; the new head gets its own gate run' }] });
    const movedOutsider = Boolean(flags['prove-outsider'] && notAnAgentPr(pr, config));
    if (flags['verdict-out'] !== null && !movedOutsider) {
      writeHandoff({ headSha: flags.head, kind: null, verdict: verdict.verdict, notes: verdict.notes, proven: false, reasons: [] });
    }
    if (flags['verdict-out'] !== null) writeFileSync(`${resolve(deps.cwd(), flags['verdict-out'])}.landing`, movedOutsider ? 'no\n' : 'yes\n');
    deps.print(
      flags.json
        ? JSON.stringify({ ...verdict, mode: 'superseded', merged: false, ...proofFields(null) }, null, 2)
        : `${formatVerdict(verdict)}\n  (superseded: the PR changed after its CI completed; nothing written)`,
    );
    return EXIT_CODES.HUMAN;
  }

  // Read once, before any PR code runs; the outcome is appended to this copy.
  const ledger = readLedger(ledgerPath);
  const notAgent = pr ? notAnAgentPr(pr, config) : null;
  // Automatic workflow_run passes --prove-outsider. Dispatch and a bare CLI
  // URL do not, so they keep today's "identity, then stop" refusal. A fork
  // (including an unknown origin) never reaches test execution.
  const outsider = Boolean(flags['prove-outsider'] && notAgent);
  let landing = !outsider && config.mode !== 'off';
  let result;
  if (config.mode === 'off') {
    landing = false;
    result = { verdict: makeVerdict('HUMAN', { notes: [{ ok: false, text: 'mergeproof is off for this repo' }] }) };
  } else if (outsider && pr.isFork !== false) {
    result = { verdict: makeVerdict('HUMAN', { notes: [{ ok: false, text: notAgent }] }) };
  } else if (outsider && testUser === null) {
    throw new Error('outsider proof requires --test-user');
  } else if (outsider) {
    if (input.ci === 'pending') {
      input.ci = await gh.waitForChecks(prUrl, input.headSha, { timeoutSec: config.limits.ciWaitSec, sleep: deps.sleep, read: deps.gh.getChecksStatus });
    }
    result = evaluate({ root, ...input, config, ledger, ledgerPath, testUser }, deps);
    result = { ...result, verdict: outsiderVerdict(result) };
  } else if (notAgent) {
    result = { verdict: makeVerdict('HUMAN', { notes: [{ ok: false, text: notAgent }] }) };
  } else {
    // CI from other workflows may still be running; wait for it (limits.ciWaitSec)
    // rather than judge a commit whose CI has not finished.
    if (input.ci === 'pending') {
      input.ci = await gh.waitForChecks(prUrl, input.headSha, { timeoutSec: config.limits.ciWaitSec, sleep: deps.sleep, read: deps.gh.getChecksStatus });
    }
    result = evaluate({ root, ...input, config, ledger, ledgerPath, testUser }, deps);
  }
  const { verdict } = result;

  // --verdict-out runs the gate for a separate apply job (M2): like --dry-run
  // it writes nothing to GitHub or the ledger, and it additionally hands the
  // verdict to that job as a file.
  const readOnly = flags['dry-run'] || flags['verdict-out'] !== null || outsider || config.mode === 'off';
  const mode = flags.local
    ? 'local'
    : config.mode === 'enforce' && !readOnly
      ? 'enforce'
      : flags['dry-run']
        ? 'dry-run'
        : flags['verdict-out'] !== null
          ? 'verdict-out'
          : config.mode;
  let merged = false;
  let text = `${formatVerdict(verdict)}\n  (${mode}${verdict.verdict === 'MERGE' ? (merged ? ': merged' : ': not merged') : ''})`;
  // Off means off: like apply's refusal, an off gate writes nothing to GitHub.
  if (pr && !readOnly && config.mode !== 'off') {
    ({ merged, text } = land(
      {
        prUrl, pr, ledger, ledgerPath, config, verdict,
        kind: result.kind, proven: result.proof?.ok === true,
        agent: input.agent, model: input.model, skill: flags.skill, attempts,
        headSha: pr.headSha, mode,
      },
      { gh: deps.gh, now: deps.now },
    ));
  }
  // An off gate still hands over its HUMAN when the caller did not ask for
  // outsider proof: workflows from 1.0.0 know nothing of `.landing`, start
  // apply anyway, and must find a file to refuse cleanly (as 1.0.0 did)
  // instead of failing on a missing artifact. landing stays no, so current
  // workflows skip the upload and apply.
  const handoff = landing || (config.mode === 'off' && !flags['prove-outsider']);
  if (flags['verdict-out'] !== null && handoff) {
    writeHandoff({
      headSha: input.headSha,
      kind: result.kind ?? null,
      verdict: verdict.verdict,
      notes: verdict.notes,
      proven: result.proof?.ok === true && !(result.tamperNotes?.length > 0),
      // The structured weak-proof codes (MP-103), capped like any file bound;
      // the proof's own notes can name more new tests than a verdict may carry.
      // A proven refactor carries the reason it is held for a human instead.
      reasons: [...(result?.proof?.reasons ?? []), ...(result?.holdReasons ?? [])].slice(0, MAX_REASONS),
    });
  }
  if (flags['verdict-out'] !== null) {
    const landingPath = `${resolve(deps.cwd(), flags['verdict-out'])}.landing`;
    mkdirSync(dirname(landingPath), { recursive: true });
    writeFileSync(landingPath, landing ? 'yes\n' : 'no\n');
  }
  const evidence = outsider ? outsiderFields(result) : proofFields(result.proof);
  deps.print(flags.json ? JSON.stringify({ ...verdict, mode, merged, ...evidence }, null, 2) : text);
  return EXIT_CODES[verdict.verdict];
}

// Outsider evidence, not a merge verdict. Exit stays HUMAN so apply cannot
// treat the run as mergeable. A green CI rollup does not hide a red head
// suite, and a deps change that ran no tests is not reported as a proof.
function outsiderHeld(result) {
  const proof = result.proof;
  return (result.tamperNotes?.length ?? 0) === 0 && proof?.ranTests === true && proof.ok === true && proof.headRed !== true;
}

function outsiderVerdict(result) {
  const tamper = result.tamperNotes ?? [];
  if (tamper.length > 0) return makeVerdict('HUMAN', { kind: result.kind, notes: tamper.slice(0, 3) });
  if (outsiderHeld(result)) {
    return makeVerdict('HUMAN', { kind: result.kind, notes: [{ ok: true, text: 'proof held; not merged' }] });
  }
  const proof = result.proof;
  const text = proof?.ranTests === true
    ? (proof?.notes?.find((n) => n.ok === false)?.text ?? (proof?.headRed === true ? 'head suite failed' : 'proof did not hold'))
    : 'no tests ran';
  return makeVerdict('HUMAN', { kind: result.kind, notes: [{ ok: false, text }] });
}

function outsiderFields(result) {
  if (outsiderHeld(result)) return { proven: true, reasons: [] };
  // A fork or an off gate never called evaluate. The identity note is already
  // on the verdict. reasons stays empty, the same as a proof that did not run.
  if (!result.proof && !(result.tamperNotes?.length > 0)) return { proven: false, reasons: [] };
  const notes = outsiderVerdict(result).notes.filter((n) => n.ok === false).map((n) => n.text);
  return { proven: false, reasons: notes.slice(0, MAX_NOTES) };
}
