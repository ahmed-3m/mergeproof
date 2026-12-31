# AGENTS.md — Development guide for mergeproof

`mergeproof` is a trust gate for AI-agent pull requests. The spec is [PROTOTYPE.md](PROTOTYPE.md) (milestone 1). Milestone 2 is [briefs/m2-autopilot.md](briefs/m2-autopilot.md); do not build M2 features until M1 is done. Milestone 3 is [briefs/m3-self-loop.md](briefs/m3-self-loop.md) and is built after M2.

## Hard constraints (non-negotiable)

1. **Zero dependencies.** Pure Node.js (>= 18.17) built-ins only, including for tests (`node:test`). If a change needs a package, the change is wrong.
2. **The gate never calls an LLM.** Decisions are plain, deterministic code so the agent being judged cannot influence them.
3. **Kind comes from changed paths only.** Agent-written labels and commit prefixes are only compared against the paths; a mismatch is tampering, except a feature or fix claim on code without a test: that is a missing test (`RETRY`), because the claim asks for the stricter proof. The kind itself has one other input, the maintainer's label on the issue the workflow passes as `--issue` (never the PR's own "closes #N"), which only splits feature from bugfix (same proof, different trust bucket).
8. **The PR never configures its own gate.** Config is read from the base branch tip; agent, model and issue come from the caller's flags, not the PR. Agent PRs are identified by author login (`agents.logins`), never by branch name alone, and fork PRs always go to a human.
4. **Verdict contract is frozen.** `MERGE | RETRY | HUMAN` and the exit codes in `src/verdict.mjs` are what workflows branch on.
5. **Token discipline.** One-line verdict, at most 3 notes, failures first.
6. **Spawn safety.** All child processes go through `src/adapters/process.mjs` (`runProcess`) with argv arrays. Windows `.cmd`/`.bat` shims (npm, npx) need `shell: true` (CVE-2024-27980) and must only receive trusted arguments.
7. **New installs are safe by default.** `mode: shadow` is the default; deps PRs never auto-merge in v1.

## Commands

- Run tests: `npm test` runs every top-level `tests/*.test.mjs` through `scripts/run-tests.mjs` (extra arguments go to `node --test`); don't run `node --test tests/` directly, it would pick up `tests/fixtures/`
- Run the CLI: `node bin/mergeproof.mjs <check|apply|sync> [...]`
- Promote this repo: `node scripts/promote.mjs --ref <sha> --dry-run` renders this repo's workflows and skills from the templates at a release commit

## Layout

| Path | Role |
|---|---|
| `bin/mergeproof.mjs` | npm bin entry; loads `src/cli.mjs` |
| `src/cli.mjs` | Command dispatch, usage, exit codes |
| `src/commands/` | `check`, `apply` and `sync` pipelines |
| `src/config.mjs`, `src/glob.mjs` | `.mergeproof.json` defaults, validation and path globs |
| `src/classify.mjs` → `tamper.mjs` → `prove.mjs` → `decide.mjs` | The gate pipeline, in order |
| `src/agents.mjs`, `src/inspect.mjs`, `src/land.mjs`, `src/verdictfile.mjs` | Agent-PR identity, paths → kind + tamper notes (both shared with `apply`), landing a verdict (record, merge, ledger, comment), and the `mergeproof-verdict@1` gate → apply handoff |
| `src/ledger.mjs`, `src/trailer.mjs` | Trust ledger and `Mergeproof-Verdict` merge trailer |
| `src/adapters/` | `process` (child processes), `git` (diffs, worktrees), `gh`, test `runner`, `sandbox` (`--test-user`: tests as another OS user) |
| `tests/structure.test.mjs` | Repo invariants and per-module export contracts |
| `tests/benchmarks.test.mjs`, `tests/fixtures/` | The pre-registered scenarios, run against real git repos |
| `benchmarks/specs.md` | Pre-registered gate scenarios with expected verdicts |
| `demo/` | Demo repo plan and seeded ledger |
| `.claude-plugin/`, `plugin/` | Claude Code plugin (agent side only): manifest and marketplace, the `check`/`init` commands, and the `gh pr create` preflight hook. The repo root is the plugin, so `skills/` ships in it as is |

## Conventions

- Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `ci:`, `chore:`).
- Update `CHANGELOG.md` under `[Unreleased]` in the same change.
- When a stub is implemented, add tests for it and keep its exported names (the structure suite enforces them).
- Version lives in three places: `package.json`, `src/version.mjs` and `.claude-plugin/plugin.json` (test-enforced).

## This repo gates itself

`.mergeproof.json` and `.github/workflows/mergeproof-pr.yml` run mergeproof on this repo's own PRs, in `enforce` mode: it merges an agent PR only when the proof holds and that kind of PR has earned trust for this agent and model (`trust.minOutcomes` settled outcomes, default 10, at least 90% clean, no recent revert). Until then every verdict is HUMAN, and deps PRs never merge on their own. A PR is gated when its author is in `agents.logins` and its branch starts with `agent/`, so an agent working here opens its PRs from an `agent/...` branch. The gate runs the action pinned to a commit on main, never the PR's code.
