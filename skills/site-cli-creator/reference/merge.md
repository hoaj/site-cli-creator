# Review and merge

Every mode that opens a PR ends here. In Claude Code, you review and merge the PR yourself, whatever the mode or label. In any other agent, do steps 1 and 2, then merge only a Drift `fix` without `unverified`; with any other PR, stop, leave it open and tell the maintainer it is green and reviewed. Run every command in `<plugin>`, before the merge on the PR's branch.

Done when the PR is merged and its release, if it has one, is published, or you stopped at one of the stops on this page and told the maintainer why.

## 1. Wait for green

```sh
gh pr checks <pr> --watch --fail-fast
```

"no checks reported" right after a push means CI has not started: wait and run it again. When it stays so, read `gh pr view <pr> --json mergeable`: on `CONFLICTING`, GitHub starts no CI, so rebase as step 3 says. Checks that run only for changed paths (a shared repo's `<plugin>-ci.yml`) always run here, since every PR changes the plugin's folder or its CI workflow.

**When a version check fails** (CI's "Version above the base branch", or the `version above main` status, which has no log): another release landed first. Rebase and bump as step 3 says; its rule on when to review the rebase applies, not the one below.

**When any other check fails:** read the log (`gh run view <run> --log-failed`), fix the cause on the branch, push, and go back to the top of this step. A failure before any test ran (a runner, a download) may be rerun once: `gh run rerun <run> --failed`. Once it is green, review again (step 2), because the fix is code nobody has reviewed. Fix a test only when the test is wrong, never to get past it.

**Stop and ask the maintainer** when a check still fails after that for a reason the PR did not cause (no Actions minutes, a runner, a download): never change CI or unrelated code to get past it.

## 2. Review

Review the PR's whole diff (`gh pr diff <pr>`) for correctness, against the issue or card it implements: with your agent's code review when it has one, else with a fresh subagent that gets the diff and the issue but not your reasoning, else by rereading it yourself. Say in the final report which of the three it was.

Fix every finding that holds up, with a red test first for a bug, push, and go back to step 1. When that run is green at once, go on to step 3: fixes to findings are not reviewed again. When it fails, step 1's rule applies: fix, then review again.

**Stop and ask the maintainer** when a finding holds up, you can't fix it in this PR, and it is critical: an unwanted or repeated write, wrong data in a command's output, leaked personal data, a security hole, or a broken sign-in, CI, release or install. File any other finding you leave open as an issue in the plugin's repo, so `fix` finds it: title `bug: <plugin>:<skill>:<command>:<what is wrong>`, label `bug` (and `<plugin>` in a shared repo), shapes and type names only, never values.

## 3. Merge

**Stop and ask the maintainer first** when the mode left a decision to them that they have not made: a major change (a renamed or removed command or output field, a changed type), a loosened `output` schema, a file an `upgrade` lists under "Left for the maintainer", or cards taken from a spec with no person to accept them ([add-task.md](add-task.md#4-card)), until the maintainer accepts them in the PR. The answer settles the decision; the merge is still yours. When the answer changes the branch, commit and push it and go back to step 1, then review that change (step 2). An unattended run ends at this stop, with the PR green, reviewed and unmerged, and says so in its report.

```sh
git fetch origin && bun run version-check origin/main && \
  gh pr merge <pr> --squash --delete-branch --match-head-commit "$(git rev-parse HEAD)"
```

Merge only when `version-check` exits 0. A green check can be stale: it compared the version with `main` as it was when the PR was pushed. The local `version-check` against a fresh `origin/main` catches a release that landed since, and every push to `main` marks open PRs whose version is no longer above it with a failing `version above main` status. When either fails, another release landed first; when `gh pr view <pr> --json mergeable` says `CONFLICTING`, so did other work. Both times: `git fetch origin && git rebase origin/main`, resolve the version files to `main`'s (then `git add -A && git rebase --continue`), `bun run bump <the mode's level>`, commit the bump (`git add -A && git commit`; skip both for a first plugin version, which stays `0.1.0`, and for a PR that takes no bump: SKILL.md, Versioning), push with `--force-with-lease`, and go back to step 1. Review the rebase (step 2) only when you resolved a conflict by hand outside the version files.

After the merge, `release.yml` (`<plugin>-release.yml` at the root of a shared repo) publishes `vX.Y.Z` (`<plugin>-vX.Y.Z`) and labels the issues the PR fixed `fixed-in:` plus that tag. Confirm with `gh run watch <run> --exit-status` (`<run>` from `gh run list --branch main --workflow release.yml --limit 1`, with `<plugin>-release.yml` in a shared repo, once it lists the merge commit) and tell the user the version and what the review found. A PR with no bump publishes nothing: its issues get the label of the next release (in a shared repo not those of a PR that changes only the workflow).

**When the release fails:** rerun its failed jobs once (`gh run rerun <run> --failed`; it reuses the draft release). If it fails again because of the plugin, fix it in a new PR with a patch bump, through this same procedure. Otherwise tell the maintainer at once: until a release is published, users on that version can't install the CLI.
