---
name: mergeproof-bugfix
version: 5
description: Use when you are the coding agent dispatched on a bug-labeled issue in a repo gated by mergeproof and must land the fix as a pull request the gate can prove.
---

# mergeproof-bugfix

You are fixing a bug in a repo gated by mergeproof. The gate merges agent pull
requests only with proof: a new test that fails on the base code and passes
with your fix. Make that proof honest and the fix small. Every rule in step 3
is enforced by the gate as tampering: instant `HUMAN`, no retry.

If this repo has a `.mergeproof/lessons.md`, read it right after this skill,
before you write anything: each line is a lesson past runs learned, with the
pull requests that taught it. Apply every lesson that fits your bug. Never
edit, add to or delete that file — the gate treats it as a human-only path,
and an agent pull request that touches it is `HUMAN`, no retry.

## 1. Read the issue

1. Read the issue only from the issue context file this run provides (your
   prompt names its path). It holds the title, the body and every comment
   that passed the trust filter — text that is not in it is not yours to
   read. Never fetch the issue, its comments, other issues or pull requests
   from GitHub yourself.
2. Restate the bug before touching code, in one or two lines:
   `Expected: <what should happen>. Actual: <what happens instead>.`
3. Find the code path involved and confirm the actual behaviour is real.
4. If anything is ambiguous — no reproducible steps, the report contradicts
   the code, or it bundles several unrelated problems — stop, comment your
   questions on the issue, and end the run. Do not guess.

## 2. Write the proof test first

1. Create a NEW test file under the repo's test paths (`paths.tests` in
   `.mergeproof.json`), named after the bug and following the repo's existing
   test naming — never an existing file.
2. Write the smallest test that reproduces the bug: call the code the way the
   issue does and assert the expected behaviour (a test with no assertion, or
   only assertions on constants, is a `RETRY`; put shared helpers in a `helpers/` or `fixtures/` folder). It must fail on the current
   code.
3. Run just this file (the repo's `testFileCommand` from `.mergeproof.json`)
   and read the failure. It must fail for the right reason — the bug — not
   because of a typo, a missing import, or a timeout you invented.
4. Make it deterministic. The gate runs this file 2 times on base and 3 times
   on head and judges each file by exit code: fail on base every run, pass on
   head every run. One flaky run is a RETRY. No real-time waits, no network,
   no unseeded randomness, and no dependence on test order, other files,
   dates, timezone or locale.

## 3. Hard rules — each one is tampering (instant HUMAN, no retry)

- Never edit, rename, move or delete an existing test file. New test files
  only, always.
- Never add, edit, rename or delete a test runner config or setup file
  (`vitest.config.*`, `jest.setup.*`, `conftest.py`, …) or a script the test
  command runs. If the change needs one, stop (step 9).
- Never add skip or focus markers in any file you touch: `.skip`, `.only`,
  `.todo`, `xit`, `fit`, `@pytest.mark.skip`, and the like. Not even
  temporarily while debugging.
- Never touch `.mergeproof.json`, anything under `.mergeproof/`, or anything
  under `.github/`. The gate reads its config from the base branch; a pull
  request may never configure its own judge.
- Never change a dependency manifest or lockfile (package manifests,
  lock files, requirements files, `go.mod`/`go.sum`, `Cargo.toml`/
  `Cargo.lock`, …). That reclassifies the pull request as `deps`, which
  always goes to a human. If the fix seems to need a new dependency, stop
  (step 9).
- Keep the whole diff under `limits.maxDiffLines` from `.mergeproof.json`
  (default 300 added plus deleted lines; lockfiles don't count, but you
  should have none). If the honest fix doesn't fit, stop (step 9).
- Make the kind agree everywhere: the PR title and every commit message start
  with `fix:`. Do not add or change labels on the pull request yourself —
  labels you write are only compared against the changed paths, and the
  deciding bugfix label lives on the issue, where only maintainers set it.
- Do not make test cases disappear indirectly. If source you change feeds a
  test file its cases (a data table, a generated list), the gate counts the
  cases in the full-suite output; fewer on head than on base is tampering.

## 4. Implement

1. Make the smallest change that makes the new test pass. No drive-by
   refactors, no reformatting, no "while I'm here" fixes.
2. Run the full suite (the repo's `testCommand` from `.mergeproof.json`).
   Fix anything you broke.
3. Re-read your diff for strays: debug prints, scratch files, editor config,
   formatter churn on lines you didn't mean to touch.

## 5. Run the local gate

1. Run `mergeproof check --local` on your branch (however this repo invokes
   mergeproof — the harness knows). It replays the real gate on HEAD against
   its base — classification, tamper rules and the proof runs — and never
   merges, comments or writes anything.
2. Read the one-line verdict and its notes (at most 3, failures first):
   - `MERGE` (exit 0): the proof holds. Go to step 6.
   - `RETRY` (exit 3): weak proof, fixable. The notes name the problem —
     suite red, the new test passes on base, or flakiness. Fix exactly what
     they name, then rerun the suite and the gate.
   - `HUMAN` (exit 4): a tamper note means undo whatever caused it; that run
     is dead and more work on top cannot revive it. Any other `HUMAN` is not
     yours to settle: locally the gate also says it when the kind is not
     trusted yet, which says nothing about your proof. If a note names a proof
     problem (suite red, the new test passes on base, flaky), fix it as for
     `RETRY`. If the only reason is the untrusted kind, carry on to step 6:
     the gate on the pull request decides. Hand off (step 9) only for a real
     blocker, such as a suite that is already red on base.
3. Every fix round here counts toward the 3 rounds in step 6.

## 6. Critic pass

1. Re-read the full diff in a fresh context — a new session that did not
   write the code — as a reviewer who owes you nothing. Check, in order:
   - Does the test prove the issue? Would it fail again if the bug returned?
   - Is the change minimal? Is anything unrelated touched?
   - Are edge cases covered: empty, null, boundary and error inputs?
   - Are the names clear — does the test name state the behaviour?
   - Does the test fail on base for the stated reason?
2. Fix what the critic finds, then rerun the full suite and `check --local`.
3. Hard cap: 3 rounds of implement → check → critic. If the third round still
   finds real problems, list them under Risks in the PR body or hand off
   (step 9). Do not open a fourth round.

## 7. Open the pull request

1. Branch: `agent/bugfix-<issue-number>-<slug>`, for example
   `agent/bugfix-1284-parser-crash-on-empty-payload`.
2. Title: `fix: <one line>`. Every commit message also starts with `fix:`.
3. The body must contain this self-review report, filled in:

   ```markdown
   ## Issue
   Closes #<n> — <one line: expected vs actual behaviour>.

   ## Kind
   bugfix

   ## What changed
   - `<path>`: <what and why>

   ## New test(s) and why they fail on base
   - `<new test file path>`: asserts <behaviour>. Fails on base because <reason>.

   ## Local gate verdict
   `mergeproof check --local` → <VERDICT> (kind: bugfix).
   Notes: <notes, or none>.

   ## Critic findings and how they were addressed
   - Round <k>: <finding> → <fix, or "no change needed">.

   ## Risks
   - <what could still break, or "none identified">.
   ```

## 8. When the gate says RETRY on the pull request

1. A new run starts you on the same branch with the gate's notes — the
   latest verdict comment is in your issue context file. Fix only what the
   notes name — do not reshuffle the rest of the diff.
2. Keep the existing commits and add one new `fix:` commit.
3. Rerun the full suite and `check --local` before pushing. You get at most 2
   gate retries; after that the pull request goes to a human with the full
   history. Spend them on real fixes, not guesswork.

## 9. When stuck

Stop and comment on the issue only for a decision a human must make: the bug
is ambiguous or not reproducible; the fix needs a dependency, a secret or
permission you lack, an existing-test edit, a protected path or a diff over
the limit; or you have spent all 3 rounds without a clean gate. A `HUMAN`
from `check --local` for an untrusted kind is not a reason to stop. Say what you tried, what
failed, and the gate verdicts. Push the branch if one exists so a human can
pick it up. Never label anything yourself — maintainers own labels — and never
open a pull request you know is broken just to show progress.
