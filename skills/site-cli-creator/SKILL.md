---
name: site-cli-creator
description: Use when creating or maintaining a plugin whose CLI skills run Tasks on a website through the calls its frontend makes. Covers a new plugin for a site (new), another site or login in an existing plugin (add-skill), a new Task or a feature-request issue (add-task), a Drift or bug issue filed by a plugin's Feedback skill (fix), and bringing an existing plugin's Starter code up to this generator's version (upgrade).
---

# site-cli-creator

This skill builds and maintains a **plugin** for coding agents in a repo the user chooses. Each CLI skill in it wraps one site with one login or none, and runs **Tasks** as `<noun> <verb>` commands of a compiled Bun CLI. You Capture the calls the site's frontend makes while the user performs each Task in Chrome, keep only the Operations the Task needs, write a Contract (Zod schemas) per Operation and one command per Task. The CLI reports **Drift** when the site changes, and the plugin's Feedback skill files it on the plugin's repo, where `fix` picks it up. After `new` copies the Starter code, the plugin owns every file and shares no code with this generator; `upgrade` merges a later Starter code into it as a PR.

Terms (Task, Capture, Operation, Contract, Effect, Drift, Fingerprint, Starter code) mean exactly what they mean in the product's `CONTEXT.md`. `<gen>` below is this skill's folder; `<plugin>` is the generated plugin's root; `<skill>` is `<plugin>/skills/<skill>`.

## Prerequisites

Run these before any mode. Stop at the first failure and tell the user the fix. `new.ts` checks Bun, Chrome, `gh` and admin rights itself before it writes anything, and fails with an `unmet` list naming every requirement that is missing; the site account stays a question you ask.

| Check | Command | Passes when |
|---|---|---|
| Bun 1.4 or newer | `bun --version` | `>= 1.4.0` (install: https://bun.sh) |
| Generator dependencies | `ls <gen>/../../node_modules/zod` | exists; else `cd <gen>/../.. && bun install` |
| Google Chrome | macOS `/Applications/Google Chrome.app`, Linux `/opt/google/chrome/chrome`, Windows `C:\Program Files\Google\Chrome\Application\chrome.exe` | the file exists |
| `gh` logged in | `gh auth status` | exit 0 |
| Admin on the plugin repo (once it exists) | `gh repo view <owner/name> --json viewerPermission -q .viewerPermission` | `ADMIN` |
| A site account that can perform the Tasks (`auth: login` only) | ask the user | they confirm |

## Modes

| Mode | Trigger | Read first | Version bump | PR |
|---|---|---|---|---|
| `new` | a new site and no plugin yet, in its own repo (`--dir`) or `plugins/<plugin>` of a shared marketplace repo (`--into`) | [reference/new.md](reference/new.md) | none: starts at `0.1.0` | own repo: none, first push to `main` releases `v0.1.0`; shared repo: review and merge, releases `<plugin>-v0.1.0` |
| `add-skill` | another site or another login in an existing plugin, or a CLI skill built in another plugin (`--from`) | [reference/add-skill.md](reference/add-skill.md) | minor | review and merge |
| `add-task` | a `feature` issue, or the maintainer wants a new Task | [reference/add-task.md](reference/add-task.md) | minor | review and merge |
| `fix` | an issue titled with a Fingerprint (Drift) or `bug: <key>` | [reference/fix.md](reference/fix.md) | patch | review and merge |
| `upgrade` | the plugin's `generated.json` `generatedWith` is older than this generator, or the maintainer wants a later Starter code fix or feature | [reference/upgrade.md](reference/upgrade.md) | minor | review and merge |

`new` runs `add-skill` for the first CLI skill, and `add-skill` runs `add-task` for each Task, all inside the one mode's change and its one bump. Before writing any Operation, command or `site.ts`, read [reference/contracts.md](reference/contracts.md).

## The Task loop

Every mode that adds or changes a Task runs this loop. Steps are in [reference/add-task.md](reference/add-task.md).

1. **State the Tasks.** The user lists, in plain words, what agents should be able to do. When they can't yet, or want several read Tasks from one walk through the site, explore first instead of steps 1–4: [reference/explore.md](reference/explore.md).
2. **Capture each Task** with `capture.ts` while the user performs it in Chrome. Read Tasks abort every write on every host except sign-in steps; a write Task passes `--write` and lets the user's one real write through (the first after their first click; never one the page fires while loading).
3. **Filter Operations.** Keep the Operations whose fields reach the Task's output, plus the chain that supplies their variables. Show kept and dropped, one-line reason each.
4. **Show a card** and wait. Nothing is written before the user accepts or edits it:
   ```
   Task 1: "see my subscription and price"
     command: subscription show [--all]
     output:  customer: string
              products: [{name: string, status: string, since: date|null, monthlyDKK: number|null}]
              monthlyTotalDKK: number
     uses:    getCustomer → listFtpdProducts   (dropped: 4, with reasons)
     effect:  read
   ```
   With nobody to accept them (an unattended run), the cards come from a spec in the run's instructions and go in the PR, which stays unmerged until the maintainer accepts them: [reference/add-task.md](reference/add-task.md#4-card).
5. **Generate.** One Contract per Operation, one command file, then `regen.ts`, then `check --writes`.

## Rules

- Keep only the Operations whose fields feed the output, plus the chain that supplies their variables. Drop writes that fire as a side effect of a read Task (YouSee's `createQuote`). The full Capture stays archived in `captures/`.
- A Contract's `response` covers only the fields the command reads. Decide for each field whether it may be `null` or missing: one Capture is too narrow to tell, so ask yourself whether another customer could lack it.
- `effect` is declared from what the Operation does to the user's data, never from its method. A GraphQL mutation that only reads is `read`.
- `site.ts`'s `never` list holds what the maintainer decided the plugin must never send (placing an order, paying). No Task, Contract or command may match it, and `regen` refuses one that does ([reference/contracts.md](reference/contracts.md#sitets)).
- GraphQL Operations carry a trimmed query: only the fields the Contract reads, under the frontend's `operationName`.
- A CLI that runs from hosted addresses, or on a site that blocks the user's, may send through the user's own proxy (`SITE_CLI_PROXY`, off unless set): asked once in [reference/add-skill.md](reference/add-skill.md#1-ask).
- Personal data is never stored or logged: `postLogin` returns chain-root ids only, and nothing writes values into captures, issues, PR text or commit messages. Shapes and type names only.
- On a public site, other people's data is personal data too: the card flags each output field shaped like a private person's address, phone, email or name, for a keep, coarsen or drop choice ([reference/contracts.md](reference/contracts.md#cutting-response-down)).
- Command names are `<noun> <verb>` in English (`subscription show`, `bill list`), one per Task; the file is `commands/<noun>-<verb>.ts`.
- `registry.ts` and the `## Commands` table are written only by `regen.ts`. Edit everything else in the plugin freely: it owns its files.
- Only the release build compiles. Run the CLI from source while developing: `cd <skill>/cli && bun src/main.ts <command>`. Set `SITE_CLI_NONINTERACTIVE=1` on those runs: an expired login then exits 4 at once instead of opening Chrome and waiting up to 10 minutes (run `login`, then rerun a read; a write that got the sign-in page may have taken effect: check on the site first, see [contracts.md](reference/contracts.md#sitets)). Those runs keep their state in `~/.site-cli-creator/clis/<plugin>/` (or `.../<plugin>-<skill>/`), the same dir the installed skill uses; for a throwaway or test build, make one temp dir (`mktemp -d`) and start every run with `SITE_CLI_HOME=<that dir>` (an `export` is lost where each command gets a fresh shell).
- **Friction is feedback.** This generator has its own Feedback skill, `site-cli-creator-feedback`, next to this one; it files on `hoaj/site-cli-creator` so the next plugin built with this skill goes smoother. It is not the generated plugin's `<plugin>-feedback`, which files that plugin's own Drift, bugs and missing Tasks on the plugin's repo. In every mode:
  1. **Note each friction point as it happens** and carry on with the workaround: a tool fails or misleads, guidance is wrong or missing, or a step needed a workaround, guesswork or several tries.
  2. **Offer them at the end of the mode**, in your final report after its PR (or, in `new` with its own repo, its push): show the list and offer `site-cli-creator-feedback` for each point, one issue per point. The offer never holds up the PR or push. Don't interrupt a Capture or the user's sign-in to ask. With no user there to answer (an unattended run), list the points in the report and file nothing.
  3. **A blocker is offered at once:** when the generator stops the mode and no workaround exists.

## Tools

Run from anywhere; paths are absolute or relative to the shell's directory. Every tool prints JSON, and `--help` prints its flags with their meaning. A `next` field in the output is a command to run next. Quote every value that holds a space (`--description "Read your bills"`): an unquoted multi-word value is refused as an unexpected argument.

```sh
bun <gen>/tools/new.ts --dir <path> | --into <repo root> --plugin <name> --repo <owner/name> --description "<text>" --maintainer <login> [--no-labels] [--skip-checks]
bun <gen>/tools/add-skill.ts --dir <plugin> --skill <name> (--origin <url> [--site <url>] --auth login|none | --from <plugin>/skills/<skill>) --daily-check on|off
bun <gen>/tools/capture.ts --skill-dir <skill> --task <slug> | --explore --url <start> [--write] [--write-op <op>] [--allow-read <op>] [--block <part>] [--script <file.ts>] [--profile <dir>] [--headless] [--origin <url>] [--login-host <host>]
bun <gen>/tools/split-capture.ts --skill-dir <skill> --task <slug> --op <operation> [--op <operation>]... [--start-path <path>]
bun <gen>/tools/rename-segment.ts --skill-dir <skill> --task <slug> --from <path> --to <path>
bun <gen>/tools/draft-contract.ts <skill>/captures/<task>/<operation>.shape.json [--name <op>] [--out <file.ts>]
bun <gen>/tools/regen.ts --skill-dir <skill>
bun <gen>/tools/upgrade.ts --dir <plugin> [--starters <folder>]
```

- `new.ts --skip-checks` skips the maintainer requirement checks; only tests and CI use it.
- `capture.ts` records calls to the origin in `site.ts`; `--origin <url>` records another origin for one Capture (an API on another domain is a CLI skill of its own: [reference/contracts.md](reference/contracts.md#api-on-another-host)) and `--login-host <host>` (repeatable; a host name, no port) a login host not yet in `site.ts`. When nothing was recorded it fails and leaves an earlier Capture of that Task untouched. Its flags for writes, reads sent as POST and unattended Captures (`--script`: a module whose default export gets the Playwright page) are in [reference/add-task.md](reference/add-task.md) step 2.
- `capture.ts --explore` records a read-only walk through the site into `captures/explore/`, grouped by page; `split-capture.ts` copies one chosen Task's Operations from it into `captures/<slug>/` ([reference/explore.md](reference/explore.md)).
- `rename-segment.ts` renames a path segment everywhere in one Task's Capture, for the review of paths in [reference/add-task.md](reference/add-task.md) step 2.
- A Capture's `webmcpTools` lists the tools the site's pages register for agents (WebMCP). Check first whether one covers the Task and choose per Task ([reference/add-task.md](reference/add-task.md#webmcp-tools)); a chosen tool is a WebMCP Operation ([reference/contracts.md](reference/contracts.md#webmcp-operations)).
- Operations the Capture marks `html: true` answered HTML (a page load, a fragment, HTML inside JSON). When no JSON call carries a Task's data, they are HTML Operations: [reference/contracts.md](reference/contracts.md#html-operations).
- Operations the Capture marks `loginFlow: true` are sign-in steps (token request, post-login). They go into `site.ts` (`login.tokenRequest`, `postLogin`, `readOnlyRequests`), never into `operations/`.
- `draft-contract.ts --out <file.ts>` writes the draft and refuses to overwrite an existing file; use `--out`, not shell redirection. `--name` is for GraphQL only.
- `regen.ts` writes only the skill's `cli/src/registry.ts`, `cli/src/site.ts` (`needsChrome`) and `SKILL.md`, each only when its content changes (`changed` in its JSON), and never a plugin-level file such as `generated.json`.

In the plugin:

```sh
cd <skill>/cli && bun install                       # once per skill, before regen or any CLI run
cd <skill>/cli && bun src/main.ts login              # auth: login, the user signs in
cd <skill>/cli && bun run typecheck                  # after writing Contracts and commands
cd <skill>/cli && bun run test                       # this skill's own tests while developing, none that start Chrome
cd <skill>/cli && bun src/main.ts check --writes     # every mode, before the PR
cd <skill>/cli && bun build.ts bun-<os>-<arch> ../bin/<skill>   # optional smoke test of the binary (bin/ is gitignored)
cd <plugin> && bun run bump <patch|minor|major>      # rewrites every version pin
cd <plugin> && bun run test                          # every skill's tests but those that start Chrome (those are CI's): before the PR
```

## Versioning

Every mode that opens a PR bumps in that PR with `bun run bump`: `fix` patch, `add-task`, `add-skill` and `upgrade` minor. Only a PR whose every file is in `UNVERSIONED` (the plugin's `scripts/versions.ts`: `scripts/`, `tests/` and each skill's `cli/tests/`, the CI and daily check workflows, and what the plugin adds) takes no bump: it releases nothing, and CI passes it. A renamed or removed command is a major bump the maintainer asks for. Never edit a version by hand: the version-sync test fails on any copy that differs. When CI says the PR's version is not above `main`'s, rebase on `main` and bump again.

## Fix mode

- Drift: re-capture only the affected Task first (the Capture signs in), then `login --from-profile ~/.site-cli-creator/profile` (or the `--profile` you gave `capture.ts`) so the maintainer signs in once, correct the Contract, `check --writes`, patch bump, PR, review and merge.
- The maintainer's account can't reach the Task: correct the Contract from the issue's diff (field path and type), label the PR `unverified`, and after the release ask the reporter on the issue to run `check --op <name>`.
- Bug: fix it in the plugin's own code and add a test that fails without the fix. If the code came from the Starter code, offer the user an issue through `site-cli-creator-feedback` so new plugins get the fix.
- `add-task` for a Task the maintainer's account can't perform: close the issue with an explanation and the label `needs-account`.

## Pull requests

- Branch `<mode>/<short-slug>`; title `<mode>: <what changed>`; body lists Tasks, Operations and Contracts touched, the `check` result, and `Fixes #<n>` for every issue it resolves (the release labels those issues `fixed-in:vX.Y.Z`, `fixed-in:<plugin>-vX.Y.Z` in a shared repo).
- In Claude Code, review and merge every PR you open yourself; any other agent merges only a Drift `fix` without `unverified`. A PR whose cards came from a spec, with no person to accept them, stays unmerged until the maintainer accepts them there. Wait for green, fix what your review finds, merge. When the pipeline fails, fix it and review again before merging. Steps and the three cases that stop for the maintainer's answer: [reference/merge.md](reference/merge.md).
## Maintainer handover

The maintainer is whoever ran `new`, named in `generated.json` (`maintainer`) and the plugin's `README.md`. A handover is an ordinary PR with a patch bump in which a person with admin rights on the repo and their own site account updates both. After it merges, reopen the `needs-account` issues their account can perform and run `add-task` for them.
