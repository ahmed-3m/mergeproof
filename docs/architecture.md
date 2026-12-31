# Architecture

## Pipeline (`mergeproof check`)

```text
config from base ─► classifyKind ─► detectTampering ─► proveChange ─► trustFor ─► decide ─► verdict
   config.mjs        classify.mjs     tamper.mjs         prove.mjs     ledger.mjs   decide.mjs
                                                                                     │
                       proven PR (any mode, not --dry-run) ─► appendOutcome: open ◄───┤
                       enforce mode + MERGE ─► squash merge pinned to the proven head  │
                                               with a Mergeproof-Verdict trailer ◄─────┘
```

- **Config comes from the base branch tip**, never the PR and never the older merge-base it branched from, so a PR can't loosen its own gate or dodge a tightening made after it branched. The diff is still taken from the merge-base. A PR that edits `.mergeproof.json`, `.mergeproof/**` or `.github/**` is tampering.
- **Tamper rules run before any test.** A tamper note ends the run with `HUMAN`, so the gate never executes code from a PR it already distrusts.
- **Proof runs in throwaway worktrees**: one at base (with the PR's new test files copied in), one at head. They share the checkout's `node_modules`, which is safe because any manifest change makes the PR `deps`, and deps PRs are never tested. Credentials (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*API_KEY*`) are removed from the test environment.
- **The shared `.git` is guarded.** Worktrees share the checkout's `.git` directory, so PR test code could plant a hook, an fsmonitor or a filter in its config, or a ref or an alternates redirect that changes what the gate's next git call reads. Every git call runs with `core.hooksPath` set to the null device and `core.fsmonitor=false`, and `.git`'s `config`, `config.worktree`, `hooks/`, `info/`, `refs/`, `HEAD`, `packed-refs`, `objects/info/alternates` and the ledger are fingerprinted before and after the proof. Any change ends the run with `HUMAN`; the worktrees are then deleted without calling git, and nothing is logged. The ledger is read once, before any PR code runs.
- **The merge is pinned** with `gh pr merge --match-head-commit`, so a push after the proof can't ride along.
- `check --local` runs the same pipeline on `HEAD` against its merge base with `--base` (default: origin's default branch). It never merges, comments or writes the ledger. Agents use it as a preflight (M2).
- `mergeproof sync` settles the ledger (below) and opens a human-triage issue for every newly reverted merge.

All I/O goes through `src/adapters/`: `process` for child processes, `git` for local history and worktrees, `gh` for GitHub, `runner` for tests, `sandbox` for running them as an unprivileged OS user (`check --test-user`). `classify`, `tamper`, `prove`, `decide`, `ledger` and `trailer` are pure, and `evaluate()` in `src/commands/check.mjs` takes its adapters as arguments, so everything is testable without GitHub.

## Workflows: gate job and apply job

PR code runs inside the gate (the proof worktrees execute the PR's tests), so in CI the gate is split into two jobs (M2):

- **Gate job** — checks out with `persist-credentials: false`, a read-only token and no secrets, and runs `check <pr-url> --verdict-out <file>`. The gate runs exactly as always but writes nothing to GitHub: no merge, no comment, no ledger write, exactly like `--dry-run`. It writes a `mergeproof-verdict@2` JSON file (`url`, `pr`, `headSha`, `kind`, `verdict`, `notes`, `reasons`, `proven`, `agent`, `model`, `skill`, `attempts`, `issue`; `proven` is true only when the proof held with no tamper notes, and `apply` still accepts `@1` files) and still exits with the verdict's code. `verdict-out` with `--local` is a usage error. The workflow also passes `--head <sha>`, the head whose CI completed the `workflow_run` event: if the PR has moved since, the gate stands down (`HUMAN`, no proofs, nothing written, and the verdict file names the CI'd commit with `proven: false`) so apply's moved-head refusal supersedes the run — a push after CI can never be merged on a proof run gated to an earlier, un-CI'd commit.
- **Apply job** — the only job that can write, and it never runs PR code. It runs `apply <verdict-file> --pr <pr-url>` (the PR comes from the triggering event, never from the file, and a file naming another PR is refused, so a proof never transfers between PRs; `--dry-run`, `--json`, `--ledger`, plus the same `--agent`/`--model`/`--skill`/`--attempt`/`--issue` flags the gate job got; `--agent` and `--model` are required). The verdict file is written in the job that ran PR code — PR test code can leave a background process that rewrites it after the gate — so every field in it is attacker-controlled. `apply` trusts it for exactly one fact, the one it cannot observe without running PR code: that the proof held. Everything else is re-derived in the apply job: the file is validated strictly (anything malformed is an error, note text is bounded and never posted), the flags must match the file, the PR is re-fetched and must be `OPEN` with its head still the gated SHA, it must still be an agent PR under the config at the *current* base tip, kind and the path tamper rules are re-derived from the fetched diff through the same `inspect()` the gate uses, trust comes from the apply job's own ledger, and CI is re-read. A closed/moved/non-agent PR or `mode: off` is a `HUMAN` refusal with nothing written; a file that disagrees with any re-check is a `HUMAN` refusal that comments and labels the PR `needs-human`, because a PR whose gate output was tampered with needs a human. Otherwise it lands exactly like `check` through `land()` in `src/land.mjs`: the outcome is recorded when proven, a `MERGE` in enforce mode squash-merges pinned to the gated head SHA with the `Mergeproof-Verdict` trailer, the ledger is written and the re-derived verdict commented. A gate `HUMAN` that now re-checks as `MERGE` (trust grew between the jobs) lands as `HUMAN`. A `MERGE` whose CI is no longer green is landed as `RETRY` — apply can lower a verdict, never raise one. `RETRY` adds no label; the workflow counts retries.

**Residual risk:** the apply job re-checks identity, flags, kind, tamper rules, trust and CI, and pins the merge to the gated head SHA, but it cannot re-prove the change without running PR code — whatever can forge the verdict artifact could still claim a proof that never happened. That is why the gate job gets no secrets and a read-only token, and only the apply job can write. `check` without `--verdict-out` keeps merging by itself for repos that run the gate in one trusted job.

### Workflow templates

`templates/workflows/` holds the three GitHub Actions workflows that `mergeproof init` copies into a customer repo (M2); `action.yml` at the mergeproof repo root is the composite action they call — `ahmed-3m/mergeproof@v1`, which validates its `command` input, sets up Node, runs `bin/mergeproof.mjs` with `args` split without shell expansion, and exposes the CLI's exit code as an `exit-code` output so a workflow can tell a verdict (0/3/4) from an error (1/2). Placeholders, repo variables and secrets are documented in `templates/README.md`; every job of every template checks the `vars.MERGEPROOF_MODE != 'off'` kill switch first.

- **`mergeproof-pr.yml`** — flow 3, PR to outcome. Job graph: `context` → `gate` → `apply`. `context` checks out no code: it resolves the PR URL, number and head SHA (from the `workflow_run` event, or `gh pr view` on a dispatch), reads the dispatch marker, counts prior gate RETRY comments, and takes agent and model from repo variables — all as outputs. `gate` is the read-only gate job above (plus the repo's install command and the ledger branch checked out into `.mergeproof-ledger/`, read via `--ledger`). `apply` is the write job above; afterwards it commits and pushes the ledger, and on exit 3 (RETRY) it either re-dispatches the agent (`gh workflow run mergeproof-issue.yml` with `pr`, `issue` and `attempt` + 1, while attempt < 3) or labels the PR `needs-human` — retries exhausted, or a RETRY on a PR with no dispatching issue to fix. Exit 4 already labels inside `apply`. On the automatic `workflow_run` trigger, `context` also passes `--prove-outsider`: a same-repo PR whose author is not an agent gets its proof run (as `--test-user`, like any gate run) and reported in the gate job's log as a `HUMAN` verdict whose note says whether the proof held (`proof held; not merged`, `head suite failed`, `no tests ran`, ...). It is never merged, never written to the ledger or events log, and `check` writes `landing=no`, so the `apply` job does not start. Fork PRs, and a PR whose origin is unknown, never run tests; `workflow_dispatch` does not pass the flag.
- **`mergeproof-issue.yml`** — flow 2, issue to PR. Prompt-injection guard: an issue opened by a Bot never starts a run; `opened` only for authors in the `MERGEPROOF_AUTHORS` variable; `labeled` only for the `agent` or `agent:urgent` label by a non-bot sender who is a write/maintain/admin collaborator (checked via the collaborators API); `agent:urgent` is how a maintainer escalates an issue straight to the agent. A fresh start on an issue the bot already has an open `agent/<kind>-<issue>-*` PR for comments and starts nothing, so escalating an issue the agent is already on never opens a second PR. A daily cap (`MERGEPROOF_DAILY_LIMIT`) counts today's runs of the workflow itself. The kind comes from the issue's labels (`MERGEPROOF_BUGFIX_LABELS`), the skill from the installed `SKILL.md` frontmatter, and the agent harness runs with the model key and bot token secrets. Afterwards the workflow finds the PR the bot opened on an `agent/<kind>-<issue>-*` branch and posts the dispatch marker; a retry dispatch posts no second marker.
- **`mergeproof-sync.yml`** — the nightly `sync` run that settles the ledger and opens regression issues.

**Why `workflow_run`, not `pull_request`:** with a `pull_request` trigger, the PR's own edited copy of the workflow file would run; `workflow_run` always runs the default-branch definition. Fork PRs carry no `pull_requests` entries in the event, so the workflow skips them — the gate's login rule sends fork PRs to a `HUMAN` refusal anyway.

**Where the issue number, skill and attempt come from:** never the PR. The issue workflow posts the dispatch marker as a comment authored by `github-actions[bot]` (`<!-- mergeproof-dispatch issue=<n> skill=<name@version> -->` plus a human-readable line); the PR workflow's `context` job reads comments by that author only and ignores everything the agent or anyone else writes. The attempt count is 1 + the number of prior `Mergeproof — RETRY` verdict comments, likewise counted only for `github-actions[bot]` — the agent cannot inflate or deflate its own attempt history.

**The ledger branch:** Actions runners are ephemeral, so the ledger lives on a `mergeproof-ledger` branch, checked out into `.mergeproof-ledger/` and passed as `--ledger`. The gate only reads it (a missing branch reads as empty); the apply job and the nightly sync both push it, so they share the concurrency group `mergeproof-ledger` with `cancel-in-progress: false` — a lost push race is retried once with a rebase, never cancelled mid-write. The gate job keeps its own group `mergeproof-pr-<pr>` with `cancel-in-progress: true`, so a newer CI run for the same PR replaces the stale gate.


## Kinds

| Changed paths | Kind |
|---|---|
| Any manifest or lockfile | `deps` |
| Only docs: files `paths.docs` matches that are text, tables (CSV), styles or media. Anything else there (`docs/tool.mjs`, `docs/Makefile`, `docs/index.html`, `docs/mkdocs.yml`, a file without an extension) is source | `docs` |
| Source, no tests | `refactor` |
| Source and tests | `feature`, or `bugfix` when the `--issue` has a label from `issueLabels.bugfix` |
| Only tests, or nothing | none, so `HUMAN` |

Feature and bugfix have the same proof, so the label only picks the trust bucket. It comes from the issue the workflow dispatched the agent for, passed as `--issue <n>` and looked up in the PR's own repository. The PR's "closes #N" links are ignored: the agent writes those and could point at any labeled issue. Labels and commit prefixes written on the PR itself are only compared against the paths.

## Tamper rules

`unsafePath` (file names outside `[A-Za-z0-9_@+./-]`, or starting with `-`), `gateFilesEdited`, `existingTestEdited` (modified or renamed), `existingTestDeleted`, `testConfigEdited` (a runner config or setup file added, edited, renamed or deleted), `skipMarkerAdded` (`.skip`, `.only`, `.todo`, `xit`, `@pytest.mark.skip`...), `kindLabelMismatch` (except a feature or fix claim on a `refactor`, see below), `diffTooLarge` (lockfiles don't count). Rules are plain functions in `TAMPER_RULES`, so new ones drop in as agents adapt.

A PR that claims to be a feature or fix (`feat:`, `fix:`, a `bug` label) but changes code without adding a test is a `refactor` by its paths. That mismatch is not a disguise, because the claim asks for the stricter proof, so it is a weak proof instead of tampering: `RETRY`, reason `NO_NEW_TEST`, before any test runs. A docs or deps claim on code, and a feature claim on docs or deps, stay tampering. `apply` derives the same fact again.

`testCountDropped` needs the suite output, not the diff, so the refactor, feature and bugfix proofs find it instead of the path rules: a PR may not edit or delete existing test files, but it can still make cases disappear — a test file that generates its cases from a list in `src/`, where the PR deletes entries. Each of those proofs runs the full suite on base and head and counts test cases (`parseTestCount` in the runner adapter: node:test spec and TAP, jest, vitest, pytest; when a run reports several summaries, the last one counts). The base tree has the PR's new test files checked out, so an honest feature or bugfix PR counts the same cases on both sides (its new tests just fail on base). Fewer cases on head than base is tampering → `HUMAN`, and the PR is not logged. When either side's count does not parse, the check is skipped, so unknown runners keep working.

## Proof per kind

| Kind | Proof |
|---|---|
| feature, bugfix | Every new test file fails on base `baseFailRuns` of `baseFailRuns` runs and passes on head `headPassRuns` of `headPassRuns` runs, run with `testFileCommand <file>` |
| refactor | Full suite (`testCommand`) green on base and on head; the counted test cases must not drop. Merging without a human also needs `proof.minRefactorCoverage`, below |
| docs | Nothing to run |
| deps | Nothing to run; never merged |

Then every kind except deps needs CI green. Without a CI result (local preflight, or a repo with no checks) the full suite runs on head instead, with `headReruns` reruns before a failure counts; a refactor runs the head suite even with a CI result, because flow 2 needs green on base and head and the case count has to be compared. Checks whose name contains `mergeproof` are ignored, since the gate's own job is still running.

Feature and bugfix changes get the same count check: their base worktree carries the PR's new (and there failing) test files, so a base full-suite count is comparable to head's — the base suite being red does not matter, only its count is read.

`proof.minDiffCoverage` (default `0`, off) is the floor on the share of the PR's added executable source lines the head suite must actually execute, measured from raw V8 coverage (`NODE_V8_COVERAGE`) the runner collects on head full-suite runs. `src/coverage.mjs` parses the diff for added lines, maps V8's nested ranges to lines (the innermost range covering a line decides; blank, `//`-comment and lone closing-punctuation lines never count), and merges every test process's data — a changed source file nothing even imported, or a symlink in place of one, counts as fully uncovered. Below the floor the proof is weak (`RETRY`, reason `DIFF_UNCOVERED`); a runner that produces no V8 data (a non-Node suite) leaves the ratio unset and the check never fires, so the key only belongs in Node repos. Because `NODE_V8_COVERAGE` is written by the test child process itself, this floor guards against lazy or untested agent additions, not against a deliberately hostile test forging coverage JSON.

`proof.minRefactorCoverage` (default `0.8`, `0` turns it off) is what stops new, untested code from merging as a refactor: "the suite is still green" says nothing about lines the suite never runs. It uses the same V8 coverage, on the full suite run on head, with these differences:

- It holds the PR for a human (`HUMAN`), like `paths.humanOnly`. The proof still counts as held, so a refactor a human merges still earns trust.
- Data that cannot be trusted is a hold too, never a pass. V8 offsets only fit the file on disk when Node ran that very text, so an entry whose length differs is not used. That covers plain JavaScript and Node's own TypeScript type stripping. Vitest and tsx run a rewritten copy (checked), so refactors in those repos always go to a human; so does any other runner that transforms the code, and any runner that is not Node.
- A changed source file that is not JavaScript or TypeScript (Python, Go, CSS, YAML, ...) is a hold without measuring, which `inspect()` decides for both `check` and `apply`.
- A line on which a never-called function begins does not count as run, although `export const f = () => x` does execute on import. Neither does a comment that ran past: comment lines never raise the share, and a `//` line that may hide code (it closes a block comment, or sits in a template string or JSX) counts when it did not run. So a block comment added to a file or function the tests never run is a hold too.
- TypeScript lines that Node erases before it runs the file (interfaces, type aliases, `import type`) do not count at all, although V8 reports them as run. Node's own stripper finds them; a file it cannot process, or a Node without it, is a hold.
- A file whose added lines cannot be told is a hold: the diff shows another number of lines than git counts, the file has a line terminator only JavaScript knows (a lone CR, U+2028, U+2029), or it is a symlink.

Only added lines count: a refactor that adds nothing executable (plain `//` comments, deletions) is not held. The gate job passes the reason (`REFACTOR_UNCOVERED` with its percentages, or `REFACTOR_UNMEASURED`) in the verdict file next to `proven: true`; `apply` renders it, and refuses a file that says `MERGE` beside one. The limits are those of any coverage check: a line that ran was not necessarily checked, up to 20% may never have run (trivial statements that do run can pad the rest), and hostile code can forge the data or just call itself on import, because it runs in the process that writes the data ([SECURITY.md](../SECURITY.md)).

Before a feature or bugfix proof runs anything, each new test file is scanned for an assertion (`src/assertions.mjs`; JavaScript, TypeScript, Python and Go only). "Fails on base" is also true of a test that only imports the new module, so a file with no assertion, or only assertions on constants such as `assert.ok(true)`, is a weak proof (`RETRY`, reason `NO_ASSERTION`). The scan is text only and generous: anything that may be an assertion counts, and other languages are never flagged. It does not judge whether an assertion is about the change; a test that asserts something true but irrelevant still passes, which `proof.minDiffCoverage` narrows in Node repos. `apply` repeats the scan, so a verdict file cannot claim a proof without it.

## Decision table

| Condition (checked in order) | Verdict |
|---|---|
| Any tamper note | `HUMAN` |
| Kind is `deps` | `HUMAN` |
| No kind fits the paths | `HUMAN` |
| Proof is weak (CI red, new test passes on base or asserts nothing, flaky, no new test) | `RETRY` |
| Proof is impossible (suite already red on base) | `HUMAN` |
| Touches a `paths.humanOnly` path (proof still runs, so a weak proof still gets `RETRY`) | `HUMAN` |
| A refactor whose added lines the existing tests do not run, or that cannot be measured (`proof.minRefactorCoverage`) | `HUMAN` |
| Kind not trusted for this agent and model | `HUMAN` |
| Otherwise | `MERGE` |

In `shadow` mode a `MERGE` verdict is reported but never executed. `off` turns the gate into a constant `HUMAN`, so nothing merges. An agent PR is one whose author is in `agents.logins` and, when `agents.branchPrefixes` is non-empty, whose branch starts with one of them. Anyone can name a branch `agent/...`, so the branch alone never makes a PR an agent PR. Every other PR, and every fork PR, goes to `HUMAN`.

## Config (`.mergeproof.json`)

v1 reads plain JSON, so the gate needs no parser of its own. YAML may come later. Every key is optional. `parseConfig` deep-merges the file over `defaultConfig()` and rejects unknown keys, wrong types and out-of-range numbers, so a typo can never quietly fall back to a default.

```json
{
  "mode": "shadow",
  "testCommand": "npm test",
  "testFileCommand": "node --test",
  "paths": {
    "tests": ["**/test/**", "**/tests/**", "**/__tests__/**", "spec/**", "**/*.test.*", "**/*.spec.*", "**/*.cy.*"],
    "testConfig": ["vitest.config.*", "vite.config.*", "vitest.setup.*", "jest.config.*", "jest.setup.*", ".mocharc*", "playwright.config.*", "conftest.py", "pytest.ini", "tox.ini"],
    "testSupport": ["**/fixtures/**", "**/__fixtures__/**", "**/__snapshots__/**", "**/__mocks__/**", "**/helpers/**", "**/*.snap", "**/*.json"],
    "docs": ["docs/**", "**/*.md"],
    "manifests": ["package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"],
    "agentInstructions": ["AGENTS.md", "AGENT.md", "CLAUDE.md", "CLAUDE.local.md", "GEMINI.md", "CONVENTIONS.md", ".cursorrules", ".windsurfrules", ".clinerules", ".roorules", "**/.clinerules/**", "**/.cursor/**", "**/.windsurf/**", "**/.claude/**", "**/.gemini/**", "**/.codex/**", "**/.agents/**", "**/.roo/**", "**/.junie/**", "**/.kiro/**", ".aider*", ".github/copilot-instructions.md"]
  },
  "issueLabels": { "bugfix": ["bug"] },
  "limits": { "maxDiffLines": 300, "testTimeoutSec": 600, "ciWaitSec": 600 },
  "proof": { "baseFailRuns": 2, "headPassRuns": 3, "headReruns": 1, "minDiffCoverage": 0, "minRefactorCoverage": 0.8 },
  "trust": { "minOutcomes": 10, "minCleanRate": 0.9, "revertWindowDays": 14, "verifyCommits": false },
  "agents": { "logins": [], "branchPrefixes": ["agent/"], "identities": {} },
  "quarantine": []
}
```

- `testCommand` runs the full suite; `testFileCommand` runs one test file. Both are split into arguments at whitespace outside quotes: a `'...'` or `"..."` span keeps its spaces and loses its quotes, wherever it sits in an argument (`--name="a b"` is the one argument `--name=a b`), and nothing else a shell would do happens (no pipes, globs, variables or escapes). With no placeholder, the test file is appended as the last argument (`npx jest --runTestsByPath`, `npx vitest run`, `python -m pytest -q`). Placeholders put it anywhere: `{file}` is the repo-relative path, `{dir}` its directory, `{stem}` the file name without its extension, and `{goTests}` the file's top-level `func TestX(` names joined with `|` (e.g. `go test ./{dir} -run '^({goTests})$'`; a file with no such test is an error). Every substituted path is checked against the same safe-path rule as the tamper checks, and every `{goTests}` name against `^Test\w*$`. `mergeproof init` sets `testFileCommand` when it finds exactly one known runner (node:test, jest, vitest, mocha or pytest) in the test command or, failing that, in `package.json` dependencies. The dependency fallback applies even when the test command runs another runner: a `go test ./...` suite in a repo whose `package.json` lists only jest gets the jest command. With no known runner, or more than one, it keeps `node --test`. It prints a note either way: check it, and for any other runner (`go test`, `cargo test`, ...) pass `--test-file-command` or set the key by hand.
- Globs: `**` spans directories, `*` and `?` stay inside one segment, and a pattern with no `/` matches the file name at any depth.
- `quarantine`: test files left out of per-file proof runs because they are known to be flaky.
- `paths.testSupport`: files under a `paths.tests` glob that are not tests themselves (helpers, fixtures, snapshots). They still make a change a feature or bugfix, but are never run as a new test that must fail on base. A file named like a test (`*.test.*`, `*.spec.*`) is always a test, even in such a directory.
- `paths.testConfig`: runner configs and setup files, which decide what a test run means without being tests: one line in a setup file can disarm every assertion. An agent PR that adds, edits, renames or deletes one is the `testConfigEdited` tamper rule: `HUMAN`, no retry. Matching ignores case. The gate also protects the files the base branch's setup loads, whatever they are called (`src/testsetup.mjs`): files that `testCommand`, `testFileCommand` or the `package.json` scripts behind them run or load (`node --import ./setup.mjs --test`, `node scripts/run-tests.mjs`), and files a runner config names under keys like `setupFiles`, `globalSetup`, `testEnvironment` or `require`, or imports by relative path. It follows arguments passed on to a script (`npm test -- --import ./setup.mjs`) and the command inside `sh -c '...'`, reads a config the command names (`vitest --config cfg/unit.ts`), and resolves symlinks, so the file git actually holds is protected too. It reads one hop: what a setup file itself imports is not followed, so list such a file here or in `paths.humanOnly`. Setting the key replaces the default list of globs only; the files the gate finds by itself stay protected.
- `paths.agentInstructions`: files coding agents read as instructions on every run (`AGENTS.md`, `CLAUDE.md`, `.cursor/**`, ...). An agent PR that adds, edits, renames or deletes one is the `agentInstructionsEdited` tamper rule: `HUMAN`, no retry. They would otherwise match `paths.docs` and could auto-merge as docs, steering every later agent run. Matching ignores case, because macOS and Windows load `claude.md` as `CLAUDE.md`. A file an instruction file imports with `@path` (`@docs/style.md`, resolved against the importing file's directory) is protected the same way: the gate reads the imports from the base branch's instruction files and follows them up to five hops deep, through any text file. An import token is read as Claude Code reads it (any run of non-space characters, `\ ` for a space). Symlinks are resolved in every path component, so a symlinked instruction file, or an import through a symlinked directory, protects the file git actually holds (and every file under a directory target). Imports are only read from the base, so an import the PR adds is judged by the instruction-file edit that adds it. Extend the list in the base branch's config for other agents.
- `limits.ciWaitSec`: how long `check` and `apply` wait for CI that is still pending (other workflows), re-reading it every 30 seconds; `0` turns the wait off. CI still pending after the wait is HUMAN, never RETRY.

## Ledger (`mergeproof-ledger@1`, default `.mergeproof/ledger.json`)

```json
{
  "schema": "mergeproof-ledger@1",
  "outcomes": [
    { "pr": 42, "url": "https://github.com/o/r/pull/42", "kind": "bugfix", "agent": "claude-code", "model": "glm-5.2",
      "skill": "bugfix@1", "attempts": 1, "verdict": "MERGE", "provenAt": "2026-10-22T10:00:00Z",
      "mergedAt": "2026-10-22T10:01:00Z", "mergeCommit": "3f2c…", "status": "pending" }
  ]
}
```

Every PR whose proof held is logged, even when the verdict is `HUMAN` because the kind isn't trusted yet. Human merges of proven PRs then earn trust too, which is how shadow mode and a cold start build a track record. `sync` moves outcomes along:

| Status | Meaning | Next |
|---|---|---|
| `open` | proven, not merged yet | `pending` when the PR merges, `closed` if it closes unmerged |
| `pending` | merged, inside `revertWindowDays` | `reverted` if a revert of its merge commit lands inside the window, else `clean` once the window passes |
| `clean` / `reverted` / `closed` | settled | — |

When an `open` outcome settles to `closed`, `sync` also records `closedBy` (who closed it, from the PR's last `closed` event) and `closedByAuthor` (whether that was the PR's own author); `retro` counts a close by anyone else as a maintainer rejection. An outcome that turns `clean` gets `releasedIn`: the oldest tag containing its merge commit that existed when it settled, or `null`. Every tag counts, not only release tags (a `nightly` tag can win), as long as its name is 1 to 100 of `A-Z a-z 0-9 . _ / -`; a tag's age is its creation date, which for a lightweight tag is the tagged commit's date. A failed read leaves these `null`, and so does a PR with 100 or more events for `closedBy` and `closedByAuthor`: `sync` reads one page of 100 events and will not guess the closer from a page that may be cut short, so `retro` cannot count that close as a maintainer rejection. They are measurement only: trust never reads them.

A revert is any commit on the synced ref that says `This reverts commit <sha>` of the merge (`git revert`), that has `Reverts owner/repo#N` on a line of its own for this repo's PR (GitHub's revert-PR body, kept when the revert PR is squashed with its description), or whose change is the exact undo of the merge (same `git patch-id --stable`), whatever its message. The last two must land after the merge. A partial revert, or one squashed together with other changes, matches none of them and is still missed. A false match only marks an outcome reverted, which lowers trust, never raises it.

Trust per (kind, agent, model) counts only `clean` and `reverted` outcomes: at least `minOutcomes`, at least `minCleanRate` clean, and no revert in the last `minOutcomes` merges. Agent and model come from `--agent` and `--model`, set by the workflow and never read from the PR. With `trust.verifyCommits` (default `false`) the ledger is first anchored in git: `verifyLedger` keeps a `clean` or `pending` outcome only when its `mergeCommit` is an ancestor of the gated base branch tip (`git merge-base --is-ancestor`, `check` against the fetched base tip, `apply` against the same snapshot), so a forged `mergeproof-ledger` branch — or an outcome whose commit a rebase dropped — grants no trust. `reverted` outcomes are always kept: a penalty can never be erased. The ledger on disk is never rewritten by this; verification is a read-time view.

## Decisions

- **Config format (resolved).** v1 uses `.mergeproof.json`: zero dependencies and no parser bugs. YAML may come later.
- **Feature vs bugfix (resolved for M1).** The maintainer label on the `--issue` the workflow passes picks the bucket (`issueLabels.bugfix`); without one, it's a feature. M2 must make sure the agent's token can't label issues.
