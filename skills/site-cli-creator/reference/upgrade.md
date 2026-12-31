# Mode: upgrade

Brings a plugin's Starter code (runtime, `install.sh`, `build.ts`, workflows, scripts, Feedback and Deploy skills) up to this generator's version, as a PR. Use it when the maintainer asks for it, or when a Starter code fix or feature they want (such as the daily drift check, `.github/workflows/drift-check.yml`) came after the plugin was made: `generated.json`'s `generatedWith` is older than this generator's version (`.claude-plugin/plugin.json` two levels above `<gen>`). The site's own code (`site.ts`, `registry.ts`, `operations/`, `commands/`, `lib/`, `captures/`) is never touched, except the `generatedWith` line in each `site.ts`, which the tool moves to the new version.

Done when no conflict marker is left, `bun run test` and every skill's `check --writes` passed, and the PR, with a minor bump and a body that states each conflict decision, is reviewed and merged ([merge.md](merge.md)).

## 1. Branch

From a clean, up-to-date `main` of the plugin's repo (in a shared repo, its root): `git switch -c upgrade/v<this generator's version>`. The tool refuses a checkout with uncommitted changes.

## 2. Run the tool

```sh
bun <gen>/tools/upgrade.ts --dir <plugin>
```

It downloads every past Starter version from the oldest one a part of the plugin was copied from, from the generator's version tags on GitHub, and needs network. Each Starter file is merged from the past version closest to the plugin's copy, so a file the plugin never edited, or one that took a later Starter fix by hand, merges from the right base. Offline, `--starters <folder>` reads them from a folder holding one `<X.Y.Z>/` copy of each version's `skills/site-cli-creator/starter/`. It prints `upToDate: true` when there is nothing to do; then stop, unless it also prints `warnings` (below). A plugin made before the first tag (`v0.10.0`) has no base: it fails, and the port is by hand.

| Field | Meaning | What you do |
|---|---|---|
| `bases.plugin` | the Starter version the plugin's own files came from (`generatedWith`); `approximate` when that version has no tag and the closest one below it was used | nothing; name it in the PR |
| `bases.skills.<skill>` | the version each CLI skill came from: `from: "generated.json"` (its record) or `"generatedWith"` (no record: taken to be at `generatedWith`; a generator before 0.23.0 kept no record, so it may be older: see `warnings`) | nothing; name it in the PR |
| `added` | files new in the Starter code, now written | read them; a new workflow or script may need a secret or a label |
| `updated` | files equal to a past Starter version's (never edited in the plugin), now the new Starter file; also files whose only change was the new Starter file's executable bit | nothing |
| `merged` | files the plugin edited and the Starter code changed, on different lines: merged cleanly | read each diff (`git diff`) |
| `conflicts` | files the plugin edited and the Starter code changed on the same lines: conflict markers are written into them | step 3 |
| `binaryConflicts` | binary files the plugin replaced and the Starter code changed: left as they were, with no markers | for each, keep the plugin's file or take the Starter's (from `compare`), and say which in the PR |
| `newerBases` | edited files whose base is a newer version than their part's (`file: version`), merged from it or, when that version's copy already is the new one, left as they were: the plugin's copy is closest to that version's, as when it took a later fix by hand, so the Starter changes up to it count as already there | for each, check in `compare` that the file really has every change up to that version; apply any it lacks |
| `addedInBoth` | files new in the Starter code since the version their part came from (`bases`) that the plugin already had at the same path, equal to neither the Starter's file nor any past version's (one equal to a past version's is in `updated`): an edited hand copy of a later Starter file, or a file of its own. No version they surely started from to merge from: left as they were, with no markers | for each, diff it against the Starter's file (`<gen>/starter/`, the path `new` renders it from; `compare` gives the commits that made it): when it is a hand copy, take the Starter's file and apply the plugin's own edits to it, as in step 3; when it is the plugin's own, keep it and say so in the PR |
| `removedFromStarter` | files the new Starter code no longer has; kept | delete one only when nothing in the plugin uses it (`grep` its name), and say so |
| `deletedInPlugin` | files the plugin deleted that the Starter code changed; left deleted | name them in the PR |
| `siteTemplateDiff` | how the Starter's own `site.ts` changed (a diff), or null | step 4 |
| `workflowsChanged` | a file under `.github/workflows/` changed | pushing needs a token with the `workflow` scope: `gh auth refresh -s workflow` |
| `compare` | the generator's commits and PRs between the oldest base and this version | read it for why each Starter change was made |
| `warnings` | what the tool could not do or check (also with `upToDate: true`): a login skill's session lines it could not write (step 4); a CLI skill with no record in `generated.json`'s `skills` that lacks Starter files `generatedWith`'s Starter code has, so it may have been added by a generator before 0.23.0, which kept no record, from an older Starter code, and its merge would miss what changed since | for a skill with no record: find the generator version it was added with in the skill's git history (its folder's first commit, `git log --reverse`, and the generator's version tag of that date), set `generated.json`'s `skills.<skill>` to it, reset the upgrade's changes (`git reset --hard && git clean -fd`), and run the tool again; when the files were deleted on purpose, go on and say so in the PR |

`generated.json` and each `site.ts` now say `generatedWith: <this version>`, and `generated.json`'s per-skill record (`skills`) gives every CLI skill this version: every part is at it.

## 3. Resolve each conflict

A conflict reads:

```
<<<<<<< <plugin>
the plugin's lines
||||||| starter v<base>
the lines of the past Starter version closest to the plugin's file
=======
the lines of this generator's Starter code
>>>>>>> starter v<version>
```

For each one, find out what the plugin's edit was for (`git log -p -- <file>` in the plugin) and why the Starter changed (`compare`). Then:

- **The plugin's edit was a hand port of a Starter fix** (the same bug fixed both ways, often a `fix` PR that offered `site-cli-creator-feedback`): take the Starter's lines.
- **The plugin's edit was its own** (a site-specific tweak): apply the Starter change and keep what the edit was for.
- **You cannot tell what is right:** keep the plugin's lines, and list the file under "Left for the maintainer" in the PR with the Starter change it does not have yet.

A hand port often reaches past its hunk: an import or call that merged cleanly, or a helper file the plugin added for it (its header or `git log` names the generator issue it ported). Once you take the Starter's lines, remove what only the port used, delete a plugin-owned helper file nothing imports any more, point the plugin's own tests for it at the Starter code, and name each in the PR. The typecheck in step 5 finds what is left over.

Before going on, `grep -rn '^<<<<<<< ' <plugin>` must find nothing, and each `binaryConflicts` and `addedInBoth` file must be decided.

## 4. site.ts

`site.ts` is the site's code and is never merged, but the new runtime (`cli/src/runtime/site.ts`) may expect a field the Starter's `site.ts` gained (`siteTemplateDiff`). For each CLI skill, add what the runtime requires with the value the diff shows as its default, keeping every site value as it is. The diff is of the Starter file itself, which holds both auths: lines from `//#@login` or `//#@none` to the next such line or `//#@end` are for that auth only, so take only the skill's own (`add-skill` cut the other's). The typecheck in step 5 names any field still missing. The `site` line (generator 0.45.0) is optional: add `site: "<the site its SKILL.md's 'is a CLI for' line names>",` below `origin`, never the `__SITE__` token.

**The daily drift check.** When `added` holds `.github/workflows/drift-check.yml` (a plugin in its own repo), it checks every CLI skill each morning unless its `site.ts` says `dailyCheck: false`. Ask the maintainer, for each CLI skill whose `site.ts` has no `dailyCheck` line, the question `add-skill` asks ([add-skill.md](add-skill.md), daily check), and write the answer as `dailyCheck: true` or `false` in its `site.ts`. Without an answer (the maintainer said to go on without them), leave the line out, which means on, and list those skills in the PR.

A plugin from before generator 0.30.0 whose workflow passes every secret (`toJSON(secrets)`) has a check that never runs in a public repo: GitHub holds each run as `action_required`. The new workflow passes each login skill's secrets by name, and `upgrade` writes those lines (when its output has `warnings`, add the ones it names by hand). In a conflict there, keep the new lines. After the merge, start it once (`gh workflow run drift-check.yml`) and see that it runs.

## 5. Check

For each CLI skill, then the plugin:

```sh
cd <skill>/cli && bun install                       # package.json may pin new dependencies; commit bun.lock
bun <gen>/tools/regen.ts --skill-dir <skill>        # before the typecheck: it rewrites registry.ts for the new runtime
cd <skill>/cli && bun run typecheck
cd <skill>/cli && SITE_CLI_NONINTERACTIVE=1 bun src/main.ts check --writes
cd <plugin> && bun run test
```

**When `regen` fails** (it imports every command, Operation and `site.ts`, and runs `help`), its error names only the first cause: run the typecheck, ignore its errors in `registry.ts`, fix the rest (a leftover import of a deleted hand port, a `site.ts` field step 4 missed), then run the block from `regen` again. Never edit `registry.ts` by hand.

Before `bun run test`, run `bun install` in every folder the plugin's CI installs in (the "Install dependencies" step of `.github/workflows/ci.yml`: the plugin root, each `skills/*/cli`, and any other folder of the plugin's own with a `package.json`, such as a `server/`): a folder left uninstalled fails with `Cannot find package`, which is not the upgrade's doing.

**`lines` fields (0.24.0, [#165](https://github.com/hoaj/site-cli-creator/issues/165)).** When the upgrade crosses 0.24.0, a `{ css, lines: true }` field reads null when its element is missing, where it read `[]` before. For each such field in `operations/`, check its Zod: add `.nullable()` where an item or page may lack the element, and keep it unchanged where a missing element should be Drift. A command that reads a nullable one handles null. A `.min(1)` field's Drift now says `invalid_type` where it said `too_small`. Name each field in the PR.

**CI (0.29.0, [#183](https://github.com/hoaj/site-cli-creator/issues/183)).** The tests that start Chrome run in CI only, once for each version of the runtime that `main` does not have (`scripts/browser-tests.ts`), and `bun run test` leaves them out. A plugin that found its own way to the same end (a raised `timeout-minutes`, a step or a test that runs them for one skill) drops it: keep the Starter's side. A test that requires every skill's runtime to be the same must go, since a new skill may be on a later Starter version than the others. `UNVERSIONED` in `scripts/versions.ts` names what no release holds, as globs: keep the plugin's own entries beside the Starter's (a folder `server/` is `server/**`). A change to that list takes a bump.

A failure the upgrade caused is fixed in this branch. A `check` that fails because of Drift is not the upgrade's: open it as a Drift issue for `fix` and say so in the PR.

## 6. Bump and PR

`cd <plugin> && bun run bump minor`, commit, push, open the PR titled `upgrade: Starter code to site-cli-creator <version>`. Its body lists:

- the `bases` and the `compare` link;
- each conflict and what you decided, and the files left for the maintainer;
- the `added`, `removedFromStarter` and `deletedInPlugin` files, what you decided for each `addedInBoth` file, and any `site.ts` field you added;
- the `check` result per skill;
- for a plugin in its own repo that just got `.github/workflows/drift-check.yml`: that it checks every CLI skill each morning, and that a login skill needs its CI session stored first (README: Daily drift check).

Review and merge it: [merge.md](merge.md). Ask the maintainer about each file "Left for the maintainer" first.
