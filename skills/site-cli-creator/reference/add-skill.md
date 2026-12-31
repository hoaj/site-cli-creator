# Mode: add-skill

Adds `skills/<skill>/` for one site with one login or none. Run it for a new site, or for the same site under a second kind of login (each login is its own CLI skill).

Done when the skill's Tasks pass `check --writes`, and (outside `new`) the PR, with a minor bump, is reviewed and merged ([merge.md](merge.md)), or, when the cards came from a spec with no person to accept them, is green and reviewed with its cards in its body ([add-task.md](add-task.md#4-card)).

## 1. Ask

| Value | Rule | Example |
|---|---|---|
| skill name | kebab-case; the plugin name for the plugin's first skill | `yousee` |
| origin | scheme + host the frontend calls, no path (an API on another host of the site's own domain (`api.<site>`): keep the pages' host, and its Operations name the API host in `rest.host`, [contracts.md](contracts.md#another-host-of-the-sites-domain); a hosted search or data service on another host: that host, [contracts.md](contracts.md#api-on-another-host), and `--site` names the site the user knows, which the skill's SKILL.md and site.ts's `site` name instead (the MCP server and sign-in messages too)) | `https://www.yousee.dk` |
| auth | `login` when the Tasks need the user signed in, else `none` | `login` |
| Tasks | plain words, one per line; or "explore first" when the user can't name them yet ([explore.md](explore.md)) | "see my subscription and price" |
| never | what the skill must never do on this site, whatever a later Task needs; or "nothing" | "place an order or pay; delete the account" |
| daily check | whether the plugin repo's daily drift check runs this skill's read-only `check` each morning: `on` or `off` (`--daily-check`) | `on` |
| proxy | whether the CLI needs a proxy: `no` or `yes` (below); no flag, no file | `no` |

For `login`, confirm the maintainer's own account can perform every Task.

**With no person to ask** (an unattended run, [add-task.md](add-task.md#4-card)): **never** and **daily check** are the maintainer's to decide, so the run's instructions give them with the spec (never may be "nothing"); when either is missing, stop here and report instead of guessing. **Proxy** not given is `no`: nothing in the plugin depends on it.

Compare the plugin's `generated.json` `generatedWith` with this generator's version (`.claude-plugin/plugin.json` two levels above `<gen>`). When it is older, offer `upgrade` first, as its own PR ([upgrade.md](upgrade.md)): a skill added now gets this generator's Starter code while the plugin's other parts keep theirs. When it is newer, update the generator first. `add-skill.ts` says the same in `warnings`.

Ask **daily check** with your question tool (AskUserQuestion in Claude Code; else in plain words), every time, as its own question with two options:

- **On (recommended):** each morning the repo's CI runs this skill's read-only `check` against the site, and Drift opens an issue for `fix` before a user hits it. A login skill also needs a CI session stored as a secret (the README's "Daily drift check"); until then it is skipped with a notice.
- **Off:** the skill is left out, for a site that must not see traffic from CI (it bans datacenter addresses, its terms forbid automated use) or one whose sign-in cannot last in CI. Drift is then found only when a user reports it.

In a shared repo (`pluginDir` other than `.`) the repo's own schedule decides whether it reads the answer. A plugin in its own repo made before generator 0.18.0 has no `.github/workflows/drift-check.yml`: ask anyway (the answer is kept for when it gets one) and say that nothing checks the skill daily until the workflow is added.

Ask **proxy** once, as its own question with two options: will this CLI run from hosted, datacenter addresses (a cloud routine, a server such as the Deploy skill's, an Apify actor), or does the site already rate-limit or block the user's address?

- **No (the default):** nothing is set up. The CLI sends from the machine's own address.
- **Yes:** nothing in the plugin changes either. The Starter code reads `SITE_CLI_PROXY` at run time, so it can also be turned on later with only the variable. Tell the user how to set it themselves (you never need its value): a comma-separated list of `http://user:password@host:port`, `https://…` or `socks5://…`, one picked per run, with any `,`, `@`, `:`, `/` or `#` in the user or password %-encoded (`,` is `%2C`). It goes in the user's own environment when the CLI runs on their computer, and as a secret variable on the host when it runs on a server (the Deploy skill asks for it), or as the plugin repo's secret `SITE_CLI_PROXY` for the daily drift check, whose workflow passes it to `check`. Never write it, or any part of it, into the plugin's files, `site.ts`, a Capture, a test, an issue or a PR. A run notes only `requests go through the proxy <host:port>` on stderr; an entry that is no proxy URL ends it as input (exit 2) before any request.

Ask for **never** every time, and propose the usual ones for the site: placing an order, paying, deleting the account, changing the address or the delivery. Writes go through `--confirm`, but an agent can pass it, and a later `add-task` or `fix` can add a Contract nobody meant to allow. Step 4 turns the answer into `site.ts`'s `never` list.

## 2. Scaffold

Outside `new`, branch first: `git switch -c add-skill/<skill>`.

```sh
bun <gen>/tools/add-skill.ts --dir <plugin> --skill <name> --origin <url> [--site <url>] --auth login|none --daily-check on|off
cd <plugin>/skills/<skill>/cli && bun install
```

Its output's `origin` is what the CLI calls and `site` the site the user knows (`--site`, else the origin), which SKILL.md and site.ts's `site` name: check `site` is the one the user means.

It also copies the skill's deploy files, `Dockerfile` and `.dockerignore`, which the plugin's Deploy skill (`<plugin>-deploy`, written by `new`, with a guide per host) uses for remote mode. Nothing to fill in by hand.

Several `add-skill` runs on one plugin may run at once in one checkout: each holds `<plugin>/.site-cli-creator.lock` while it writes its skill folder and the files they share (the manifests, `generated.json`, `drift-check.yml`), and they share the one branch and PR. Runs in separate worktrees each open a PR whose manifest lines conflict: merge them one after another, rebasing each on the last. A run that finds the lock held for 10 s fails and names it; the plugin's `.gitignore` lists it, so one a killed run left is never committed; when no run is going (one was killed), delete it, and the killed run's `skills/<skill>/` if it left one, and run again.

### A skill built in another plugin

To move a CLI skill another plugin already has (its Captures, Operations, commands and `site.ts`), scaffold it with `--from` in place of `--origin`, `--site` and `--auth`, still asking **daily check** (step 1):

```sh
bun <gen>/tools/add-skill.ts --dir <plugin> --skill <name> --from <other plugin>/skills/<name> --daily-check on|off
cd <plugin>/skills/<name>/cli && bun install
```

It keeps the skill's name and gives it this generator's Starter code, with the moved skill's `origin` and `auth` (its `site.ts`) and its site (its `site.ts`'s `site`, else the one its SKILL.md names), which add-skill writes into `site.ts`. It copies `captures/`, `cli/src/operations/`, `cli/src/commands/` and `cli/src/lib/`, carries `site.ts` over with `plugin`, `skill`, `repo`, `version` and `generatedWith` set for this plugin, and keeps the SKILL.md `description` and the hand-written lines of `## When NOT to use` above `<!-- never:start -->`. Nothing else is carried: not the rest of SKILL.md, and no other file of the skill (under `cli/`, or beside SKILL.md as `Dockerfile`, `install.sh` or a `references/` folder), which is replaced by this generator's or dropped. Read its `warnings` and act on each before going on. They name what it left to you: text that still names the old plugin (its repo in a `user-agent` header or a URL, `<old plugin>-feedback`); each file of the skill that the new one lacks (its own tests in `cli/tests/` and a `references/` folder among them; build output and `bun.lock` aside); the files that differ from this generator's Starter code, which may be a local fix (SKILL.md aside; in `install.sh`, the lines that name the plugin's repo, owner and tags aside); a SKILL.md without never markers, and its `## ` sections the new one lacks; dependencies in `cli/package.json`; and Starter code newer than this generator's. Then run its `next` (`regen.ts --skill-dir <skill>`), `bun run typecheck` and `bun run test` in `cli/`, sign in once (step 4) and run `check --writes`; skip step 3, and the Captures of Tasks it already has. The move leaves to you:

- **A new sign-in.** The state dir follows the plugin (`~/.site-cli-creator/clis/<plugin>-<skill>/`), so the old session is not found.
- **The CI session.** The daily drift check reads `SESSION_<PLUGIN>_<SKILL>` and `ACCOUNT_<PLUGIN>_<SKILL>` with this plugin's name: store it again under that name (the README's "Daily drift check").
- **The old plugin.** Remove the skill there in that plugin's own PR, so nobody installs it twice; `add-skill.ts`'s `warnings` name what still lists it there (it writes nothing in the old plugin). In that PR:
  1. delete `skills/<skill>/` from disk, not only from git: `rm -rf skills/<skill>` (`git rm` leaves its gitignored `cli/node_modules`, and `bun run bump` then fails on the folder left);
  2. remove `"./skills/<skill>"` from each manifest that lists skills (`.claude-plugin`, `.cursor-plugin`, `.github/plugin`; `.codex-plugin` lists the folder) and `skills.<skill>` from `generated.json`;
  3. in a plugin in its own repo, remove the `SESSION_<PLUGIN>_<SKILL>` and `ACCOUNT_<PLUGIN>_<SKILL>` lines (the old plugin's name) from `.github/workflows/drift-check.yml` and delete those secrets with `gh secret delete <name> --repo <old repo>`;
  4. add a line to its README naming the plugin the skill moved to;
  5. the skill's commands go away for that plugin's users, a major bump: ask the maintainer, then `bun run bump major` and `bun run test`.

  To retire the whole plugin instead, take it off the marketplaces that list it and say so in its README.

## 3. Capture the first Task and confirm `auth`

Run the first Task's Capture (add-task.md step 2), or the explore Capture ([explore.md](explore.md) step 1). Confirm `auth` from it:

| Capture shows | auth |
|---|---|
| requests to the site carry an `authorization` header or a session cookie set by a login host | `login` |
| the Task's Operations answer without any login step | `none` |

When the Capture's data came only over a WebSocket (add-task.md step 2, WebSockets; after an explore Capture, [explore.md](explore.md) step 1), no Task can be built: stop here, before `site.ts`, tell the user why (SPEC §11), and ask whether to remove what this mode wrote (`skills/<skill>/`; in `new`, the plugin's folder, while the GitHub repo and labels `new` made stay unless the user says otherwise).

When the Capture contradicts the answer from step 1, tell the user and scaffold again with the right `--auth`. `add-skill.ts` refuses an existing folder, so keep the Capture aside:

```sh
mv <plugin>/skills/<skill>/captures /tmp/<skill>-captures && rm -rf <plugin>/skills/<skill>
bun <gen>/tools/add-skill.ts --dir <plugin> --skill <name> --origin <url> [--site <the same>] --auth <the other one> --daily-check <the same answer>
mv /tmp/<skill>-captures <plugin>/skills/<skill>/captures && cd <plugin>/skills/<skill>/cli && bun install
```

## 4. Fill in `site.ts`

`add-skill.ts` wrote only what `--auth` needs: a `login` block for `login`; for `none`, a commented `bootstrap`, which you uncomment only when the public API wants a cookie or token first. Write `login` (with `postLogin`) or `bootstrap`, `accounts` if one login holds several accounts, and `never` from step 1's answer, as [contracts.md](contracts.md) describes. For `never`, find the requests in the Captures: a read Capture lists the writes it aborted, and the explore Capture records every page's calls. A request the user has not met yet (the order button is behind a full cart) gets an entry from the path the user or the site's own pages give (`/checkout*`). Ask when you are unsure. An entry that is too broad costs nothing but a Task you cannot add. An entry without `host` holds on every host the CLI and its Chrome windows reach, a search service's or a bot challenge's included: give it `host` when it is meant for one host, a `:name` segment where `*` would also cover deeper paths, and `except` for the reads a broad entry must let through (`POST /*` except the search the skill uses), as [contracts.md](contracts.md#sitets) describes. The Capture holds what you need: its output's `loginHosts` (also in `captures/<task>/index.json`) names the hosts the sign-in went through, which go in `login.hosts`; `request.bearerClaims` in the shape files lists the claim names `postLogin` can decode from the bearer, `responses[].setCookies` names the cookies a response set (what `bootstrap` must fetch), and the API shapes' request headers show what every call sends back. For `tokenRequest`, pick the first request the start page sends with an `authorization` header (not a sign-in step, `loginFlow: true`; a persisted query `--allow-read` let through counts), as long as every load of the start page sends it. `login` waits for the first request `tokenRequest` matches, so one the page sends only after its data loads (a "who am I" call such as `/api/me`) never comes when that data call fails, and `login` cannot save a session during an auth Drift. `index.json` lists Operations in the order the page first sent them, and a shape file's `request.headers` shows whether the call carried `authorization`. Then write `tokenRequest` and capture the start page again (another Task's Capture of it, or the same `--task` again, which replaces the first one): use a request that is in both, and when the Capture's `hints` say site.ts's `tokenRequest` misses the first request that carried `authorization`, point it at the one they name if it is in both. In an explore Capture, a request whose `pages` in `index.json` lists every page the user opened is a candidate; a frontend that keeps its token sends it only once, so still compare with a second Capture of the start page (the first Task's, or a write Task's) before choosing.

Then check that it works:

```sh
cd <plugin>/skills/<skill>/cli && bun src/main.ts login --from-profile ~/.site-cli-creator/profile   # auth: login
cd <plugin>/skills/<skill>/cli && bun src/main.ts check     # auth: none with bootstrap, once the first Contract exists
```

- **Sign in once.** The user signed in during the first Capture, on the Capture tool's profile; the CLI has its own profile (`profile/` in its state dir: `~/.site-cli-creator/clis/<plugin>/` for a skill named after its plugin, else `~/.site-cli-creator/clis/<plugin>-<skill>/`). `login --from-profile ~/.site-cli-creator/profile` (or the `--profile` you gave `capture.ts`) reads that profile's cookies for the site's hosts and the login hosts in memory, signs in headless with them through the normal `tokenRequest` and `postLogin` path in a Chrome context that keeps nothing on disk, and writes only `session.json`, which remembers that profile: `check --writes` and the CLI's silent refresh sign in from it the same way, in memory, so no second sign-in is needed (the CLI's own profile stays as it was). No Capture may be running on that profile while any of them runs. If it exits 4 (the sign-in was kept outside persistent cookies, or has expired), run plain `login`, and tell the user first that Chrome opens and they must sign in again.
- `login` passes when it exits 0 and `session.json` in the `stateDir` it printed holds the chain-root ids. Inspect it for keys only: `bun -e 'console.log(Object.keys(JSON.parse(await Bun.file("<stateDir>/session.json").text()).ids))'`.
- `auth: none` with `bootstrap`: `check` runs `bootstrap` before the first read, so run it as soon as the first Task's Contract exists (step 5). It passes when it exits 0 and `session.json` in the state dir (`doctor` prints it as `stateDir`) holds only `headers` (`bun -e 'console.log(Object.keys(JSON.parse(await Bun.file("<stateDir>/session.json").text()).headers))'`). Exit 3 with an `auth` Fingerprint means the API still refuses the call: `bootstrap` sends the wrong cookie or header.
- `auth: login`: **does the site refuse a signed-out request?** The CLI knows a sign-in has expired only when the site refuses a call (401, 403, or a redirect to a login host). Send two or three GET paths from the Captures' shape files with no cookie or `authorization` header, ids made up: `curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' '<origin><path>'`. All 401, 403 or a redirect to a login host: leave `sessionProbe` out. Any other answer (200, 404, 400): the site serves a signed-out request as an anonymous user, so an expired sign-in would reach the user as empty results, exit 2 or false Drift. Then set `login.sessionProbe` ([contracts.md](contracts.md#sitets)) to a GET the frontend sends that answered 2xx in the Capture and answers 401, 403 or a login redirect to the same `curl`, usually a "who am I" call such as `/api/me`. Read the same `curl` for two more shapes: a `302` whose `redirect_url` is a sign-in page on the site's own host (set `login.paths` to its path, `["/login"]`), and a `200` HTML page that is the sign-in form (set `login.signedOutSelector` to a selector only that form has). Neither is a login host, so without them an expired sign-in is followed to the form and reported as false Drift. The `-o /dev/null` curl cannot show a form, so for a path that answered 200 look at the page without printing it: `curl -s -o /dev/null -w '%{http_code} %{content_type}\n' '<origin><path>'` (it must be `text/html` or `application/xhtml+xml`: the CLI checks no other answer) and `curl -s '<origin><path>' | tr '\n' ' ' | grep -oiE '<form[^>]*>'` (form tags only, no page text; `tr` joins a tag wrapped over several lines), and choose `signedOutSelector` from those tags (`form#login`, `form[action="/login"]`), one the signed-in pages never contain. Once the first Contract exists, `SITE_CLI_NONINTERACTIVE=1 bun src/main.ts check` must still exit 0 signed in (a probe that never answers 2xx exits 4 on every run).
- **Does the site answer in the visitor's language?** Plain fetch sends an `accept-language` from the locale of the machine that runs the CLI, and a site on a country domain, or one whose pages change language with the browser's, may then answer an agent's run in English while its API (or the Capture) answered in the site's language. Pick a page that answers signed out: `curl -s -o /dev/null -w '%{http_code}\n' '<url>'` must print `200`. A page of the Captures does for `auth: none`. For `auth: login`, whose pages may redirect a signed-out request to the login host, take a public page of the origin (often `/`) or the login host's sign-in page. Fetch it twice: `curl -s -H 'accept-language: en-US' '<url>' | grep -o '<html[^>]*lang="[^"]*"'`, then the same with the site's language (`da-DK`). If the `lang` (or the text) differs, pin that language in `site.ts`'s `headers`: `"accept-language": "da-DK,da;q=0.9"`. Two empty greps are no answer, not "no difference": take another page. When no page answers signed out, run the first Task's command once it exists and compare the language of the text in its answer with what the site shows you signed in; on a country-domain site (`.dk`, `.de`), pin the site's language anyway. Never send the Session with `curl` for this.
- `auth: login`: **does the sign-in hand out a refresh token?** Look at the Capture's login-flow calls (`loginFlow: true`) for an answer with a `refresh_token` field. If one has it, write `login.refresh` ([contracts.md](contracts.md#sitets)) and check it as described there, so an expired session renews without Chrome.
- **Does the site answer the CLI at all?** Some sites refuse requests that don't come from a browser. The first `check` once the first Contract exists shows it: exit 5 with `blocked` in the envelope (a bot protection the CLI recognises), or, for one it does not, exit 3 with an `auth` Fingerprint although the sign-in or `bootstrap` just worked, or a `zod` Fingerprint with an empty path (an HTML page where JSON was expected), while the Capture recorded JSON for the same call. Then climb the ladder in [fix.md](fix.md#2c-a-bot-block) (headers in `site.headers`, a cookie from `bootstrap`, then `transport: "browser"`, [contracts.md](contracts.md#sitets)) and run `check` again after each step. Once a write Task exists, a wall that refuses only headless Chrome can show in `check --writes` alone: a `trigger` Fingerprint ending in `TimeoutError` while plain `check` exits 0 ([fix.md](fix.md#2c-a-bot-block) step 1 tells it from Drift).
- While developing, run commands and `check` with `SITE_CLI_NONINTERACTIVE=1` so an expired login exits 4 at once instead of opening Chrome and waiting up to 10 minutes; run `login` again then. These runs, `login` included, keep their state (`session.json`, Chrome's `profile/`) in the same state dir as the installed skill (`~/.site-cli-creator/clis/<plugin>/` or `.../<plugin>-<skill>/`, `stateDir` in `doctor`'s output). For a throwaway or test build, keep it out of the real home folder: make one temp dir (`mktemp -d`), start every run with `SITE_CLI_HOME=<that dir>` (`SITE_CLI_HOME=<that dir> SITE_CLI_NONINTERACTIVE=1 bun src/main.ts check`; an `export` is lost where each command gets a fresh shell), and delete the dir afterwards.

## 5. Tasks

Run [add-task.md](add-task.md) from step 3 for the first Task (its Capture exists), then the full loop for each other Task. After an explore Capture, run [explore.md](explore.md) steps 2 and 3, then add-task step 5 for each chosen Task. All Tasks share this mode's one bump and PR.

## 6. Description

Rewrite the `description` in `<skill>/SKILL.md` to name the site and the Tasks, starting with "Use when" (one line in double quotes, with `\"` for a double quote inside it: without them YAML refuses a colon and a space, and the skill does not load), and the `## When NOT to use` list to name what the skill leaves out (writes it lacks, other people's accounts). Leave the lines between `<!-- never:start -->` and `<!-- never:end -->` alone: `regen` writes the `never` list there. In a skill made before generator 0.42.0 whose `origin` is a service on another host, also rewrite the body line "is a CLI for <origin>" and, for `login`, "Anyone else's account on <origin>" to name the site the user knows; later skills get it from `--site`. A skill made before generator 0.45.0 has no `site` line in site.ts: when its SKILL.md names a site other than its origin, add `site: "<that site>",` below `origin`, so the MCP server and the sign-in messages name it too.

## 7. Bump and PR

Skip inside `new`, and for every further skill added before the plugin's first push: they all ship as `0.1.0`.

```sh
cd <plugin> && bun run bump minor && bun run test
git add -A && git commit -m "add-skill: <skill>" && git push -u origin HEAD
gh pr create --title "add-skill: <skill>" --body "<Tasks, Operations, check result>"
```

Review and merge it: [merge.md](merge.md). For a plugin in its own repo, an `auth: login` skill with the daily check on and no CI session yet: tell the maintainer it is skipped until its session is stored as a secret (the README's "Daily drift check"). `add-skill.ts` wrote the two lines in `drift-check.yml` that pass it; when its output has `warnings` instead (a workflow from before generator 0.30.0), add the lines it names, in the same PR.
