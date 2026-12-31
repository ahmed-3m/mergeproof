---
description: Install the mergeproof gate into this repository (dry run first; remote changes stay with the user)
argument-hint: "--model <model> --bot-login <bot> [--test-file-command <cmd>] [other init flags]"
allowed-tools: Bash(node:*), Bash(git:*), Read, Glob
---

Install mergeproof into the current repository. The gate itself runs in this repository's GitHub Actions. This command only writes its config and workflows here.

Arguments: $ARGUMENTS

1. **Check the repository.** It must be a git repository with a CI workflow that runs on `pull_request`, and a test command (`scripts.test` in `package.json`, or pass `--test-command`). If `--model` or `--bot-login` is missing from the arguments, ask the user for it. The bot login should be a separate machine user, not the maintainer's own account.

2. **Preview.** Run the following and show the user the files and remote changes it plans:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/bin/mergeproof.mjs" init --dry-run $ARGUMENTS
   ```

   Check the detected `testFileCommand` against the test runner the repository actually uses. If it is wrong, or init printed a note that it could not tell, ask the user for the right one and pass it as `--test-file-command`. A wrong value makes every new test fail its proof.

3. **Write the local files,** once the user agrees. Run the same command without `--dry-run`. Never add `--yes`, and add `--force` only if the user asked to overwrite specific files. Without a terminal, init writes `.mergeproof.json`, the workflows and the skills, then skips every remote step.

4. **Hand the remote steps to the user.** Labels, repository variables and secrets are theirs to apply. They run `npx @ahmed-3m/mergeproof init --yes` with the same flags in their own terminal, plus the `gh secret set` commands init printed. Never ask for, read or type a secret value.

5. **Next steps.** Tell the user what comes next:
   - The gate starts in `shadow` mode and merges nothing.
   - Add the agent account to `agents.logins` in `.mergeproof.json`. Until then, no PR is gated.
   - Agent branches must start with `agent/`.
   - Review and commit the new files.
