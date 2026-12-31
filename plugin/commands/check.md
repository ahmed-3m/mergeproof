---
description: Preflight this branch with mergeproof's own gate (check --local) before opening a pull request
argument-hint: "[--base <ref>]"
allowed-tools: Bash(node:*)
---

Run mergeproof's preflight on the current branch: the same classify, tamper and proof steps the gate runs in CI, against the branch's base. It checks the last commit only, so uncommitted changes are not covered: if there are any that belong to the change, commit them first (or tell the user they are left out). Without `--base` it compares against origin's default branch; when the pull request targets another branch, pass it, for example `--base origin/release`.

From the repository root, run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/mergeproof.mjs" check --local --json $ARGUMENTS
```

The proof runs the test suite several times in temporary worktrees, so give the command a 20-minute timeout or run it in the background. A change to dependencies only (manifests and lockfiles) runs no tests.

Read the JSON: `verdict`, `kind`, `notes` (failures first), `proven` and `reasons`.

- **`proven: true`**: the proof held, and the change is ready for a pull request. A `HUMAN` verdict can still follow, and its failing notes say why: usually this kind has not earned trust yet for this agent and model, which is expected and nothing to fix; or the change touches a path the repo keeps for human review (`paths.humanOnly`); or it is a refactor and the existing tests do not run enough of its added lines, or that could not be measured (`proof.minRefactorCoverage`); or it changes only dependencies, which always needs a human, and no tests ran. Do not add tests to the refactor to clear that: a refactor must not change test files. Tell the user which one it is, so they know a human must review this pull request.
- **`verdict: "RETRY"`**: the proof is weak, for example a new test that already passes on the base. Fix what `reasons` names, commit, and run this again.
- **`verdict: "HUMAN"` with `proven: false`**: tampering, or a change the gate never merges on its own. Examples: an existing test edited, renamed or deleted; a gate or agent-instruction file changed; a dependency change bundled with source or test files, or one whose title or commits claim a feature or fix; a diff over 300 lines. Explain the failing notes to the user. Never delete, skip or weaken a test to get past them.

Report the verdict line and its notes to the user as they were printed.
