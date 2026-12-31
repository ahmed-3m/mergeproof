import { VERSION } from './version.mjs';
import { EXIT_CODES } from './verdict.mjs';
import { NotImplementedError, UsageError } from './errors.mjs';
// Commands load on demand. The gate (check, apply, sync) must not even load
// agent-side modules such as dispatch, so a bug or a dependency there can never
// reach the code that judges a pull request; tests/structure.test.mjs pins the
// import closure of the gate modules.
const COMMANDS = {
  check: () => import('./commands/check.mjs').then((m) => m.runCheck),
  apply: () => import('./commands/apply.mjs').then((m) => m.runApply),
  sync: () => import('./commands/sync.mjs').then((m) => m.runSync),
  roadmap: () => import('./commands/roadmap.mjs').then((m) => m.runRoadmap),
  retro: () => import('./commands/retro.mjs').then((m) => m.runRetro),
  init: () => import('./commands/init.mjs').then((m) => m.runInit),
  dispatch: () => import('./commands/dispatch.mjs').then((m) => m.runDispatch),
  loop: () => import('./commands/loop.mjs').then((m) => m.runLoop),
};

export const USAGE = `mergeproof v${VERSION} — let AI agents merge, only with proof

Usage:
  mergeproof check <pr-url> [--dry-run] [--json]   gate a pull request
  mergeproof check --local [--base <ref>] [--json] preflight HEAD against its base (agents run this)
  mergeproof apply <verdict-file> --pr <pr-url> [--ledger <path>] [--events <file>] [--dry-run] [--json]  land a gate verdict (write job; runs no PR code)
  mergeproof sync [--dry-run] [--json]             settle the ledger and record reverts
  mergeproof roadmap [--file ROADMAP.md] [--limit <n>] [--proposer <login>] [--dry-run] [--json]   open proposed issues for ready ROADMAP.md items
  mergeproof retro [--ledger <path>] [--events <file>] [--min-n <n>] [--json]
                                                   summarize agent performance from events.jsonl (read-only)
  mergeproof init [--dry-run] [--yes] [--force] [--json]
                  [--agent <name>] [--model <name>] [--base-url <url>] [--bot-login <login>]
                  [--ci-workflow <name>] [--install-command <cmd>] [--test-command <cmd>]
                  [--test-file-command <cmd>]
                                                  install mergeproof into this repo
  mergeproof dispatch <issue-number> --harness agy [--model <label>] [--vouch <digest>] [--dry-run]
                                                   run a local coding agent on an issue (maintainer machine; never the gate)
  mergeproof loop --harness <claude|gemini|agy|opencode> --model <label> --issue-file <path> --skill-file <path> --handoff <dir>
                  [--base <ref>] [--rounds <n>] [--timeout-min <n>] [--critic] [--critic-harness <name>] [--critic-model <label>] [--retry] [--json]
                                                   run a coding harness, then check --local, in rounds (agent container only; never the gate)
  mergeproof --version | --help

Options:
  --agent <name> --model <name>   trust bucket (set by the workflow, never by the PR; apply requires both)
  --skill <name> --attempt <n>    logged with the outcome; apply must get the gate job's values
  --issue <n>                     issue the agent was dispatched for; its bugfix label picks the bucket
  --head <sha>                    check/apply: the head whose CI completed; a PR that moved since stands down for its own new run
  --verdict-out <file>            check: write the verdict for an apply job, write nothing to GitHub
  --test-user <name>              check: run the PR's tests as this unprivileged OS user (sudo; Linux/macOS)
  --prove-outsider                check: prove a same-repo non-agent PR; never merge it (automatic workflow_run only)
  --ledger <path>                 default .mergeproof/ledger.json; retro also reads events.jsonl next to it
  --ref <ref>                     sync: branch whose history is scanned (default HEAD)
  --harness <name>                dispatch: local coding agent to run (phase 1: agy); loop: claude, gemini, agy or opencode; its login comes from agents.identities on the base branch, and the identity account's PAT must be in the MERGEPROOF_DISPATCH_TOKEN environment variable
  --bot-login <login>             init: login of the machine user whose token opens agent PRs (required)
  --base-url <url>                init: Anthropic-compatible endpoint (defaulted for glm-* models)
  --ci-workflow <name>            init: workflow whose PR CI the gate waits for (auto-detected)
  --install-command <cmd>         init: dependency install the gate job runs (auto-detected from the lockfile)
  --test-command <cmd>            init: test command for proof runs (auto-detected from scripts.test)
  --test-file-command <cmd>       init: command that runs one test file (auto-detected: node --test, jest, vitest, mocha, pytest)
  --yes                           init: apply the remote changes without asking

Exit codes: 0 MERGE, 3 RETRY, 4 HUMAN, 2 usage error, 1 other error`;

export async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(USAGE);
    return 0;
  }
  if (cmd === '--version' || cmd === '-v') {
    console.log(VERSION);
    return 0;
  }

  if (!Object.hasOwn(COMMANDS, cmd)) {
    console.error(`mergeproof: unknown command "${cmd}"\n\n${USAGE}`);
    return EXIT_CODES.USAGE;
  }

  // `mergeproof <command> --help` prints the usage instead of failing on an
  // unknown flag. Only right after the command: exit 0 is also MERGE, and the
  // workflows always pass the PR URL or verdict file first.
  if (rest[0] === '--help' || rest[0] === '-h') {
    console.log(USAGE);
    return 0;
  }

  try {
    const handler = await COMMANDS[cmd]();
    return await handler(rest);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`mergeproof ${cmd}: ${err.message}\n\n${USAGE}`);
      return EXIT_CODES.USAGE;
    }
    if (err instanceof NotImplementedError) {
      console.error(`mergeproof ${cmd} — not implemented yet (${err.feature})`);
      return EXIT_CODES.ERROR;
    }
    console.error(`mergeproof ${cmd}: ${err.message}`);
    return EXIT_CODES.ERROR;
  }
}
