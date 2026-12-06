# Mode: fix

Fixes one issue filed by a plugin's Feedback skill. The title says which kind:

| Title | Kind | Example |
|---|---|---|
| `plugin:skill:operation:breakType:path:code` | Drift | `yousee:yousee:listFtpdProducts:zod:data.listFtpdProducts[].status:invalid_type` |
| `plugin:skill:command:output:path:code` | Drift of a command's `output` schema (2a: the command's name, with its space, stands where the Operation does) | `shop:shop:invoice list:output:invoices[].amountDKK:too_small` |
| `bug: plugin:skill:bug:command:ErrorName:frame` | bug | `bug: yousee:yousee:bug:subscription-show:TypeError:commands/subscription-show.ts#render` |
| `check: plugin:skill: the daily check failed (<kind>)` | the daily drift check's `check` failed without Drift (label `bug`, no bug key) | `check: shop:shop: the daily check failed (input)` |
| `bug: plugin:skill:blocked:<blocked>` | a bot block: the site refuses the CLI as automated traffic (label `bug`), see 2c | `bug: shop:shop:blocked:cloudflare` |
| `ci-session: plugin:skill: the daily check needs a new session` | the daily drift check's CI session for a login skill expired (label `ci-session`) | `ci-session: shop:shop: the daily check needs a new session` |

**A `check:` issue** is the daily drift check (README: Daily drift check) reporting a `check` that failed with a kind other than Drift. Run `bin/<skill> check` (or `bun src/main.ts check`) yourself and read its envelope: a `bug` envelope carries its bug key, so fix it as a bug; an `input` one (often several accounts under the CI login) is fixed in the Contract's `needs`, or with the secret `ACCOUNT_<PLUGIN>_<SKILL>` naming the account (README: Daily drift check), not the code; `secret` means the skill's session does not reach the check, and the run's summary says why: `SESSION_<PLUGIN>_<SKILL>` holds no session.json (store it again), or `drift-check.yml` does not pass it (add the line the summary names); `timeout` means `check` hung for 5 minutes: run it yourself to see where; `blocked` means the site refuses the CI runner (a bot wall, a blocked address): climb the ladder in 2c first, and set the skill's `dailyCheck: false` in `site.ts` only when it is the runner's address, with a patch bump; `sign-in-wall` means the check has seen `site.signInWall` on every run for a day: handle it as a `blocked:sign-in-wall` issue (2c); `crash` or `drift with no Fingerprint` means the binary did not run as built (a release asset missing, a broken build): check the release. Close it once a manual run of the workflow (`gh workflow run drift-check.yml`) passes.

**A `ci-session:` issue** needs no code: renew the CI session with the commands in the issue, then close it.

The queue, by kind (the Feedback skill labels each issue; one filed through the pre-filled link may lack the label, but its title still says the kind):

```sh
gh issue list --repo <owner/name> --state open --label drift
gh issue list --repo <owner/name> --state open --label bug
```

**A plugin in a shared repo** (its `generated.json` has a `pluginDir` other than `.`, such as `plugins/<plugin>`): add `--label <plugin>` to both, since the repo holds other plugins' issues too (an issue filed through the link may lack labels; its title starts with `<plugin>:` or `bug: <plugin>:`). Run every `cd <plugin>` below in that folder, and read release tags as `generated.json`'s `tagPrefix` plus the version (`<plugin>-v1.2.3`); a plugin whose `generated.json` has no `tagPrefix` uses `v`.

Done when `check --writes` passed (or the PR is labelled `unverified`), and the PR, with a patch bump (none when no release holds what changed: SKILL.md, Versioning) and `Fixes #<n>`, is reviewed and merged ([merge.md](merge.md)).

## 1. Read the issue

```sh
gh issue view <n> --repo <owner/name> --comments
```

Take the Fingerprint or bug key, the diff or stack, the reporter's version and OS, and the +1s. Search for duplicates with the same key; close them as duplicates of `<n>` with a link. Put the key in a variable through a quoted heredoc, because a Fingerprint can hold `$` (`$type`), which the shell would expand inside double quotes:

```sh
key=$(cat <<'EOF'
<key>
EOF
)
gh issue list --repo <owner/name> --state all --search "\"$key\" in:title"
gh issue list --repo <owner/name> --state open --search "\"<plugin>:<skill>:<operation>:\" in:title"
```

The second search finds the same Operation reported with another break type: one site change can reach users as two Fingerprints (`check --writes` sees a write's `request` shape change, a command sees the server's `graphql` error). When the fix in step 2a also makes those pass, close them as duplicates of `<n>` too. Branch: `git switch -c fix/<n>`.

## 2a. Drift

The Fingerprint names the skill, the Operation (for break type `output`, the command), the break type and the field path. In the path `[]` is an array index and `{}` a record or map key: the key is the site's data, so it is never shown. A `trigger` Fingerprint's path is the locator the trigger waited for.

1. Re-capture first, so the maintainer signs in once: the Capture's own Chrome profile signs in (the user signs in there if it asks). **An `output` Fingerprint** names the command, not an Operation: its `<noun> <verb>` is the Task, and its slug is the Capture folder `<noun>-<verb>` in `captures/`; re-capture that Task. Otherwise re-capture the Task whose command uses the Operation: `grep -l "operations/<file>" <skill>/cli/src/commands/*.ts` names the command files, and the Task's slug is the command's `<noun>-<verb>` folder in `captures/` (or the folder whose Capture holds the Operation's shape file). When several Tasks use it, re-capture each one whose output reads the drifted field, so no `captures/` folder keeps the old shape of that field; the others may keep theirs (a Capture records what the site did then). A Fingerprint with an empty path (`auth`, `http`) names no field: re-capture one Task that uses the Operation. The start page is the origin plus `startPath` in the Task's `captures/<slug>/index.json`; a Task split from `captures/explore/` is re-captured the same way, and `captures/explore/` is left as it is (`draft-contract` never merges it). A `startPath` with `:id` in it is redacted: take a page of that kind that exists now from the site, or ask the maintainer for one. The Capture does not keep `--block` parts: when the site has URLs the Capture must never request (add-task step 2), pass the same `--block` flags in the commands of this step. When the re-capture's `hints` says the site now sends data over a WebSocket and the drifted field is in no recorded Operation, the site moved it onto the socket: the Task can no longer be repaired (SPEC §11); tell the user and comment that on the issue.
   ```sh
   bun <gen>/tools/capture.ts --skill-dir <skill> --task <slug> --url <start page> [--write]
   ```
   **Without a person at the keyboard**, for a read Task that needs no sign-in, with the script and the profile in a temp folder (never in the plugin):
   ```sh
   bun <gen>/tools/capture.ts --skill-dir <skill> --task <slug> --url <start page> --script <file.ts> --headless --profile <fresh folder>
   ```
   For a page that loads the Task's data by itself, the script only waits for the page's calls: `export default async (page) => { await page.waitForLoadState("networkidle"); };`. Then read the output's `operations`: a page that starts its call late ends the wait before it, the Capture exits 0 and has replaced the earlier one without the Operation. When the Task's Operation is missing, or the wait times out (a page that polls never goes quiet), capture again and wait for an element the data fills instead (`await page.waitForSelector("<css>")`). Never wait for a response: the page may already have got it before the script starts. A Task that clicks or types first does so in the script, as [add-task.md](add-task.md#2-capture-each-task) shows; a write Task or one that needs a sign-in takes the maintainer.

   A `--script` that fails (it throws, or its wait times out) exits 1 and keeps the earlier Capture of the Task as it was; its error says so. Fix the script, or what stopped it, and capture again.

   When the site refuses the Capture (the tab's last page load answered 403, 429 or 503 or was a bot wall's block page, and nothing else answered with data; [add-task.md](add-task.md#2-capture-each-task)), it exits 1 and keeps the earlier Capture of the Task as it was; its error says why. It does so too when earlier pages or calls answered with data, and the error then ends with a note: if the Task's data really came from an earlier page, end the `--script` before the refused page and capture again. Otherwise follow the error's next step (capture again without `--headless`, or with `--allow-read`), and when the wall stays, it is a bot block: [2c](#2c-a-bot-block).
2. **An `output` Fingerprint:** reproduce by running the command itself, never `check --op` (it names Operations, and `check` never runs a command): `cd <skill>/cli && SITE_CLI_NONINTERACTIVE=1 bun src/main.ts <noun> <verb> <args>`, after signing the CLI in as the paragraph below describes (`login --from-profile`). The same Fingerprint: go on. The command passes: go to **Unverified**, for a read command. A write command must not be rerun with `--confirm` to reproduce (the Drift's envelope says `writeSent: true` when it was already sent), and its dry run always exits 0 and never reaches the output check, so a passing dry run proves nothing: do not go to Unverified because of it. Diagnose from the new Capture and the command's mapping instead (what the write's answer carries now, and what `run` maps from it), and correct it from the issue's `diff`. For every other Fingerprint:

   Reproduce with the maintainer's account. For a login skill, sign the CLI in from the Capture's profile once the Capture has stopped: `cd <skill>/cli && bun src/main.ts login --from-profile ~/.site-cli-creator/profile` (or the `--profile` you gave `capture.ts`). Only if that exits 4, run plain `login`, and tell the user first that Chrome opens and they must sign in again. Without a session the next command would open a headed Chrome and wait up to 10 minutes, so run with `SITE_CLI_NONINTERACTIVE=1`, which turns that wait into an immediate exit 4: `cd <skill>/cli && SITE_CLI_NONINTERACTIVE=1 bun src/main.ts check --op "<operation>"` (quote it; a REST Operation may be given as the Fingerprint writes it, `"GET /api/invoices/{id}"`, or as its `name`, `"GET /api/invoices/:id"`). Same Fingerprint: go on, unless it is `auth` (a 403) or `zod` with an empty path (an HTML page where JSON was expected) while the new Capture recorded JSON for that call. Then the site now refuses requests that don't come from a browser: set `transport: "browser"` ([contracts.md](contracts.md#sitets)) and run `check` again; that is the fix. `check` passes: first rule out an expired sign-in. When `site.ts` has no `login.sessionProbe` and the site serves a signed-out request as an anonymous user (the `curl` test in [add-skill.md](add-skill.md#4-fill-in-sitets) step 4), the user's expired sign-in reached them as this Drift: add `sessionProbe` ([contracts.md](contracts.md#sitets)); that is the fix. The same when it is an `html` Drift (`no_match`) or `zod` and the signed-out `curl` shows a redirect to a sign-in page on the site's own host or a 200 sign-in form: set `login.paths` or `login.signedOutSelector` instead, choosing them with the second signed-out check in [add-skill.md](add-skill.md#4-fill-in-sitets) step 4 (`-w '%{http_code} %{content_type}'` and the `tr '\n' ' ' | grep -oiE '<form[^>]*>'`, which print no page text). Otherwise the Drift may be account-specific; go to **Unverified** below.

   On `auth: "none"`, a Drift that comes and goes, where the Contract's call is redirected to a sign-in page on the site's own origin (or answers a 200 sign-in form) on some runs and answers its data on others, is no change to the site; so is a write's trigger Drift (a `TimeoutError` on a step) that comes and goes because the trigger's page loads but its data call is redirected to that page, so the button it waits for never appears: a public site shows a busy signed-out address its sign-in page instead of the content. Confirm it from the CLI's own runs and the new Capture (a call answered 302 to that page, then the page itself), not from a bare `curl`: a site whose `bootstrap` sends a cookie or token refuses a request without them before it ever walls it. Read the page's path and form tags as in [add-skill.md](add-skill.md#4-fill-in-sitets) step 4 (`-w '%{http_code} %{redirect_url}'`, and the form tags of a 200), restore the good Capture the walled one replaced (`git checkout -- <the Task's captures folder> && git clean -fd -- <the Task's captures folder>`: `checkout` puts back the committed files, `clean` deletes the shape files only the walled Capture wrote), then name that page in `signInWall` ([contracts.md](contracts.md#sitets)); `check`, and `check --writes` (the trigger's page itself on the wall, or a call of the page redirected to it), then exit 5 with `blocked: "sign-in-wall"` on a walled run, never 3. That is the fix. When `check` then alternates between 0 and 5 from one run to the next, that is the wall coming and going, not Drift: stop, and run it again in a few hours rather than changing anything else.
3. Update the Contract by break type:

   | breakType | Change |
   |---|---|
   | `zod` | the field's type, nullability or presence in `response`, and the command if it reads the field (a type change: below). Leave the query as the new Capture's `request` shows it: the site answers it, only the response changed |
   | `graphql` | the trimmed query: a renamed or moved field, a new required argument |
   | `http` (404/405) | `rest.path` or `rest.method`, from the new Capture |
   | `input-rejected` | `variables` and how the command builds them. A REST 400/422 Drift's `diff` and message name the rejected fields (`rejected`; a name the Contract does not declare is `{}`); `diff: []` means the site's body named none |
   | `auth` | `site.ts`: `login.tokenRequest` (the new Capture's `hints` name the first request that carried `authorization` when it misses it: match that one), `login.hosts`, `postLogin` or `bootstrap`; a 403 while the new Capture got JSON: `transport: "browser"` (step 2); code `UNAUTHENTICATED` (a GraphQL write that ran, not sent again, with a Session the run had shown current): first rule out an expired sign-in with reads only (run `login`, then `check`): never run the write Task again, since its envelope said the write ran; if it persists, a field the write's query reads now needs a sign-in or a permission this login lacks, so drop it from the query if the new Capture no longer gets it; on an `auth: "none"` skill that still needs it, the skill now needs `auth: "login"` |
   | `request` | `variables` and the command, from the new Capture of the write |
   | `html` | an HTML Operation's `html.fields` selectors (a `no_match` list: its `each` and `in`), or `html.from`, rewritten from the new Capture's outline ([contracts.md](contracts.md#html-operations)); a missing field is `zod` Drift on the picked object, fixed in `html.fields` the same way. A `jsVar` field that reads null (`zod:<field>:invalid_type`) or `invalid_json`: the variable's new name, or the script that now holds it, from the new outline's `jsVars` |
   | `output` | the command, not an Operation: the command's result no longer matches its `output` schema at `<path>` (`too_small`: a `.min(1)` or `.positive()` value is now empty or zero; `invalid_type`: a field is missing, null or another type). Run the command, not `check` (`check --op` does not know it), and compare with the new Capture: a field the Contract marks optional or nullable that the site renamed or dropped is fixed in the Operation's `response` and in how `run` maps it. When the site really now sends an empty value for it, loosen `output` (drop the refinement, add `.nullable()`) and say so in the PR: the maintainer decides, since the output's meaning changes |
   | `trigger` | the `trigger`'s locators; or, when the page now waits for a non-GET that changes no data (a token refresh, a post-login call) and `check` aborted it, `readOnlyRequests` in `site.ts`. Code `TimeoutError` while plain `check` exits 0 and the new Capture shows the locators unchanged may instead be a wall that refuses the trigger's page to headless Chrome: [2c](#2c-a-bot-block) step 1 |

   **A field whose type changed** (`price` number → string): keep the command's output type when a lossless conversion exists. Accept the new form in the Contract with a format check, so an unexpected format is still Drift rather than wrong data, and convert in the command: `price: z.union([z.number(), z.string().regex(/^-?\d+(\.\d+)?$/)])` and `Number(s.price)`. The new Capture's shape notes a string's format (`"format": "numeric"`, `"date"`); when it gives none, look at what the site's page shows. When no lossless conversion exists, changing the output field's type is a major change, like a rename: the maintainer decides.

4. `cd <skill>/cli && bun src/main.ts check --writes` until it exits 0. Run the affected command and compare its output shape with the command's previous output; a renamed or removed output field, or an output field whose type changed, is a major change the maintainer decides on. When the output does change, update the command's `output` schema in the same change, so it still describes what the command prints. A command that has no `output` yet gets one now, written from its current output (nullability as the Contract and the card have it), unless the plugin has no `cli/src/runtime/output.ts`: there do not add one (its older `Command` type rejects the field and the typecheck fails); say in the PR that the runtime predates output schemas and offer the port as a separate change, never unasked (`regen` prints a different hint in that case).
5. Bump, PR, merge (step 3).

### Unverified

When the maintainer's account can't reach the failing Task or field (a different subscription type, a product they lack):

- correct the Contract from the issue's `diff` alone: field path, Zod issue code, expected and received type names;
- run `check` anyway, so the rest still passes for the maintainer;
- label the PR `unverified`;
- after the release, comment on the issue: "Fixed in <tag> without access to an account like yours. Please update the plugin and run `<skill> check --op <operation>`, then tell us whether it passes." For `output` Drift, ask them to run the command instead (`<skill> <noun> <verb> <args>`, never a write with `--confirm`), since `check` does not run commands.

## 2b. Bug

1. Find the frame in the bug key (`commands/subscription-show.ts#render`) and the stack in the issue.
2. Reproduce it in a test that fails before the fix, under `<skill>/cli/tests/`, or `<plugin>/tests/` for a script. Use a fake `fetch` the way the runtime tests do; never paste site values from the maintainer's account into a test, invent them.
3. Fix it in the plugin's own code, wherever it sits, and run the tests you touched in `<skill>/cli` (`bun run test ./tests/<file>`; one of a browser or transport test's with `bun test ./tests/<file> -t "<name>"`, which starts Chrome, since `bun run test` skips it) and `bun run test` in `<plugin>`.
4. If the file came from the Starter code (`main.ts`, `runtime/*`, `build.ts`, `install.sh`, the workflows, `scripts/`), tell the user the generator's Starter code likely has the same bug, and offer to file it with `site-cli-creator-feedback` (file only on a yes). Other plugins are not touched.

## 2c. A bot block

A `bug: plugin:skill:blocked:<blocked>` issue (the Feedback skill files it when exit 5 with `blocked` keeps happening) says the site refuses the CLI as automated traffic. It is a bug, not a missing Task: the CLI's job is to send what the user's browser sends, so a block means it does not look like the browser yet. The plugin's agent stops and works around nothing; getting past the wall is yours.

A `blocked:sign-in-wall` issue is no vendor's wall: `site.signInWall` saw the site's sign-in page, which a public site shows a signed-out address that has asked much lately. The ladder does not help (it depends on the address, not on how the CLI looks). Check that it lasts: a `curl` of the same page from another network answers with content, and the CLI's `check` still exits 5 a day later from the reporter's. Lasting, it is a site that now wants a sign-in for that content: tell the maintainer (`auth: "login"` is a new skill); passing, close it saying so.

1. Reproduce it: `SITE_CLI_NONINTERACTIVE=1 bun src/main.ts check` exits 5 with the same `blocked`. A wall the CLI does not recognise shows as exit 3 (an `auth` Fingerprint, or `zod` with an empty path on an HTML answer); the same `curl` as in [add-skill.md](add-skill.md#4-fill-in-sitets) step 4 tells which. A wall that refuses only headless Chrome can show in `check --writes` alone: exit 3 with a `trigger` Fingerprint whose code is `TimeoutError` (`<plugin>:<skill>:<write op>:trigger:<locator>:TimeoutError`) while plain `check` exits 0. The write checker runs its triggers in headless Chrome, so the trigger's page is the wall's refused page and the element it waits for never appears. It is likely the wall when a `--headless` Capture on the site was refused ([add-task.md](add-task.md#2-capture-each-task), the refused-page hint) or the reads needed this ladder; steps 3 and 4 tell: a `TimeoutError` still there after step 4 is the trigger or the page (Drift), not the wall.
2. Climb the ladder, cheapest step first. After each step run the `check` that failed again (`check --writes` for a trigger), and stop at the first that exits 0. Each step is a patch to the plugin, with a test where code changed. For a trigger, start at step 3: the write checker's Chrome sends neither `site.headers` nor `bootstrap`'s cookie, so steps 1 and 2 cannot change its result, and step 4 needs step 3. A block that `bootstrap`'s `ctx.pageRequest` met (`site.ts: … even from Chrome` with `bootstrapNeedsChrome`) is the site's page refusing that headless Chrome, which no step reaches (it sends no `site.headers` and runs headless whatever `browserWindow` says): go to step 5.
   1. **Headers.** Plain fetch sends the user-agent of the user's own Chrome and an `accept-language` by default (`runtime/browser-headers.ts`); a plugin generated before generator 0.19.0 does not, nor has it `site.headers`: port from the Starter code `runtime/browser-headers.ts` (new), `runtime/never.ts` (`keepGuard`), `runtime/site.ts` (the `headers` field and its check), `runtime/call.ts` (the Client constructor's `withOwn`) and the `browserLike` wiring (`defaultDeps` in `runtime/task.ts`; in an older plugin it is in `main.ts`) first, with any file they import that the plugin lacks (`runtime/hosts.ts`). Then compare the request header names the Capture recorded (`requests[].headers`: names, with values only for a few) with what the CLI sends: `accept`, `content-type`, the session's headers, those two defaults and `site.headers`. Put each one the CLI lacks in `site.headers` ([contracts.md](contracts.md#sitets)); the `sec-fetch-*` values below suit API calls, so an HTML Operation (a page fetched as a navigation) wants `sec-fetch-mode: navigate`, `sec-fetch-dest: document` and `sec-fetch-user: ?1`, or leave them out: `origin` (the site's origin), `referer` (the origin and `/`), `sec-fetch-site: same-origin`, `sec-fetch-mode: cors`, `sec-fetch-dest: empty`, `x-requested-with`. Client hints (`sec-ch-ua`, `sec-ch-ua-mobile`, `sec-ch-ua-platform`) only when the Capture shows the page sends them and the wall needs them: they are fixed values, and the user-agent follows each user's Chrome, so pin both (`user-agent` in `site.headers` too, the same Chrome major and OS), or go to step 3, where Chrome sends its own. Chrome's own header values are not account data: read them from DevTools (Network, any request on the site, in your own browser). The client hints must match the user-agent's Chrome major version (`runtime/browser-headers.ts` `installedChromeVersion()` reads it).
   2. **Cookies the page's scripts set.** A script on the page sets a cookie the API wants (`document.cookie = "name=value"`). Find its name in the page source or DevTools (Application, Cookies); the Capture's `setCookies` lists only cookies a response set, not these. Plain fetch cannot run the script and `ctx.cookies()` never sees a `document.cookie` cookie, so this works only when the value is a constant, and only for `auth: "none"`: return it in `bootstrap`'s `headers` as `cookie`. A login skill has no `bootstrap` (its session holds the cookies its sign-in captured), and a value the script computes needs a browser: go to step 3.
   3. **`transport: "browser"`**, for Chrome's own TLS and JavaScript ([contracts.md](contracts.md#sitets)).
   4. **`browserWindow: true`**, for a site that refuses headless Chrome. It needs step 3's `transport: "browser"`, and also runs `check --writes`'s triggers in a window. A plugin generated before generator 0.31.0 runs them headless whatever `browserWindow` says: port `runsHeadless` (`runtime/chrome-context.ts`) and its use in `chromeWriteChecker` (`runtime/write-check.ts`; before generator 0.27.0, `runtime/check.ts`) from the Starter code.
   5. **Only what needs a person is out of scope:** a captcha that must be solved. A request the page signs one at a time may sometimes be ported: decide case by case. Close the issue saying which step failed and why; never rotate IPs or forge a fingerprint.
3. The daily check can file its own `check:` issue ("blocked") for the same wall: close whichever came second as a duplicate, and fix once.
4. Add the daily check's `dailyCheck: false` only when the wall is the CI runner's address and no step helps (`check` passes on the maintainer's machine).

## 3. Bump, PR, merge

```sh
cd <plugin> && bun run bump patch && bun run test     # no bump when no release holds what changed (SKILL.md, Versioning)
git add -A && git commit -m "fix: $key" && git push -u origin HEAD
gh pr create --title "fix: $key" --body "<what changed and why, check result>

Fixes #<n>"     # add: --label unverified  when it applies
```

`$key` is the variable from step 1 (set it again through the quoted heredoc in a new shell). Body and commit message hold field paths and type names, never values.

Then review and merge it: [merge.md](merge.md).
