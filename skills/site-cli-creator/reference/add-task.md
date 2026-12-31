# Mode: add-task (the Task loop)

Adds one command per Task to an existing CLI skill, reusing its Operations. Triggered by a `feature: <skill>: <Task>` issue or by the maintainer.

Done when every Task is a command that returns the card's output from source, `check --writes` exits 0, and (outside `new` / `add-skill`) the PR, with a minor bump, is reviewed and merged ([merge.md](merge.md)).

## 1. State the Tasks

From the issue or the user, write each Task in plain words. Turn a vague one into something checkable ("see my latest bill" → which fields, how many bills). Outside `add-skill`, branch: `git switch -c add-task/<slug>`.

**First, check whether the site offers the Task to agents itself.** A site may register WebMCP tools in its pages, publish an API or run a remote MCP server. Each Capture lists the pages' tools in `webmcpTools`, with a hint. When one covers the Task, the choice between it and the recorded calls is made per Task, by how the Task is used ([WebMCP tools](#webmcp-tools)).

When the user can't name the Tasks yet, or wants several read Tasks from one walk through the site, explore first ([explore.md](explore.md)): one Capture, cards for the candidate Tasks, the user picks, then step 5 here.

**A plugin in a shared repo** (its `generated.json` has a `pluginDir` other than `.`): find its feature requests with `gh issue list --repo <owner/name> --state open --label feature --label <plugin>`, and run every `cd <plugin>` in `plugins/<plugin>`.

**"The site blocks the CLI"** (a bug filed after exit 5 with `blocked` in the envelope) is not an `add-task` job: it asks for no new Task, and `fix` mode handles it with the ladder in [fix.md](fix.md#2c-a-bot-block). One filed as a feature request goes the same way: relabel it `bug`.

If the Task is something `site.ts`'s `never` list forbids (placing an order, paying: [contracts.md](contracts.md#sitets)), it can never be a command, however it is asked for. Tell the user. For an issue, close it with a comment that names the entry's `why` and says the user does it on the site; neither `--confirm` nor a new Contract changes that. Only the maintainer may change the list itself.

If the issue asks for a Task the maintainer's account cannot perform (a product they lack, a role they don't hold), there can be no Capture and no Contract. Close the issue:

```sh
gh issue close <n> --repo <owner/name> --comment "<why the maintainer's account can't perform it; reopen when a maintainer with such an account takes over>"
gh issue edit <n> --repo <owner/name> --add-label needs-account
```

## 2. Capture each Task

Pick a short slug per Task (`subscription-show`) and the page the Task starts from. Then:

```sh
bun <gen>/tools/capture.ts --skill-dir <skill> --task <slug> --url <start page>            # read Task
bun <gen>/tools/capture.ts --skill-dir <skill> --task <slug> --url <start page> --write    # write Task
```

The tool records calls to the origin in `site.ts` and its domain's other hosts (`api.<site>`). An API on another domain (a hosted search or data service the page asks) never goes into this skill: it is a CLI skill of its own whose `site.ts` origin is that service, made with `add-skill --origin <service origin>` ([contracts.md](contracts.md#api-on-another-host)), and its Tasks are captured into that skill (`--origin <url>` only changes what one Capture records, never a skill's origin). Add `--login-host <host>` (host name, no port) for each login host not yet in `site.ts`. Chrome opens headed on the tool's own profile (`~/.site-cli-creator/profile/`, which keeps cookies between Captures; pass `--profile <empty dir>` to watch a site set its cookies from scratch). The Capture turns off page preloading (Chrome's *Preload pages* setting) in the profile it uses, so that `--block` and a read Task's aborts hold, and it stays off: give `--profile` only a folder kept for Captures, never the Chrome profile you browse with. Tell the user to sign in if asked, perform the Task exactly once, then close the Task window (the one the tool opened) or press Enter in the terminal. The Capture ends when no window on the site is left: a tab the site opened on its own hosts keeps it going, and windows on other sites (a shop, a PDF) close with the last one, counted in the output's `closedWindows`.

**Running it in the background** (stdin from `/dev/null`, so Enter can't reach it): the Capture ends when the user closes the site's last window. To end it yourself, for example when the user says they are done, send `kill -INT <pid>` (or SIGTERM): it stops cleanly and still writes the Capture (`stoppedBy: "SIGINT"`). The tool prints its pid when it starts and, every 30 seconds while waiting, a `still recording` line with the open windows and the same command. Never kill Chrome's processes instead. `bun <gen>/tools/capture.ts --help` lists every flag.

What goes through:

- **Read Task:** every write is aborted, on every host, except sign-in steps: a token or post-login request (any POST whose body has `grant_type`, on any host, counts), a sign-in form on a login host, and anything but a logout or account change on a well-known sign-in provider (MitID, Signicat, Criipto, Auth0, Okta, Ping, Entra ID, Cognito, BankID and a few more), which needs no `--login-host`. On a login skill, when a write is aborted on a host named like a sign-in host, or on another site's host the tab loaded a page from, stderr says at once `aborted write on <host> … --login-host <host>`: if signing in then stalls, stop the Capture and run it again with that flag (an `auth: "none"` skill has no sign-in, so it never gets this advice). Writes on hosts outside the Capture print `aborted write outside the recorded hosts: <METHOD> <host>` (once; one the page sends again gets a `…, N times in all` line when the Capture ends) and are listed in `blockedElsewhere`: on a login skill, a sign-in host there needs `--login-host <host>`; an API the Task needs there is a CLI skill of its own (above). `loginHosts` names the hosts the sign-in went through; a hint names those site.ts `login.hosts` still lacks, with the `--login-host` flags to pass.
- **Write Task (`--write`):** one write goes through for real: the first one after the user's first click, key press or form submit in the page. Writes a page fires on its own while loading (YouSee's `createQuote`) are aborted. Say so before starting, and agree on a harmless write (a setting they can revert). The output's `wrote` names the write that went through; if it is not the Task's write, or `hints` says none went through, capture again with `--write-op <operation>` (its name from the first Capture's aborted writes). A write Task built on a WebMCP tool ([WebMCP tools](#webmcp-tools)) needs no `--write` Capture: a read Capture of the tool's page lists the tools (`webmcpTools`) and never calls one, which is all the Task needs. Look at a read Capture's `webmcpTools` before starting a `--write` one, which makes a real write on the user's account.
- **A POST that only reads** (a search, a persisted GraphQL query sent as a hash, marked `effectUnknown`) is aborted too, and the page may break. Capture again with `--allow-read <operationName or host/path part>` for each one, once you are sure it changes nothing. For a persisted query stderr names the flag at once (`aborted write: <op> (a persisted query: … --allow-read <op>)`), and a read Capture's `next` is the same command again with one `--allow-read` per aborted persisted query (a failed `--script`'s error ends with it too): run it once you have checked that each one only reads. A page may send more persisted queries only once these answer (one that needs another's data), so that Capture may abort new ones and name them in its own `next`: capture again the same way until none is aborted. The shape file of a persisted query holds its hash (`graphql.persistedQuery`). Building their Contracts: [contracts.md](contracts.md#persisted-queries).
- **URLs the Capture must never request** (a robots.txt `Disallow` the maintainer keeps, format variants of a page, `/api/`): `--block <part>` (repeatable). A part is a piece of host, path and query as sent, without the scheme (`/api/`, `.json`, `?format=`), not a robots pattern: for `/*?format=` pass `?format=`, for `/*.json$` pass `.json`; the tool refuses `*`, a trailing `$` and a part `--url` matches. It holds from the first page load on, on every host, for every method and over every rule above. The request is aborted, never recorded, listed in the output's `blockedRequests`, and named on stderr (`aborted --block request: <METHOD> <host><path>`). A page whose own scripts need a blocked URL may break and leave the Task's data out: `hints` says so (the error, when a `--script` failed), and `--script` below shows how to answer it inside the page. The one exception is a redirect: Chrome follows it before the tool can stop it, so a hop into a blocked URL does reach the site; stderr and `hints` name it. The Capture does not keep the parts: a re-capture of the Task must pass the same `--block` flags again. `--block` covers Captures only: to keep the CLI's own Chrome (`check --writes` triggers, `ctx.pageRequest`, and the sign-in window `login` opens, with `--from-profile` too) from requesting such a URL, add it to `site.ts` `never` ([contracts.md](contracts.md#sitets)). The sign-in window aborts it, names it on stderr and lets the user go on signing in.

- **WebSockets** (a Streamlit app, a page that updates live): the output's `sockets` lists every WebSocket the pages opened (host, path, pages, frames `sent`, `received` and `dropped`), never as an Operation: site-cli-creator cannot build a Contract or check Drift for what a socket carries (SPEC §11). A read Capture drops what a page sends over a socket after the user's click, key press or submit, until the next page load (stderr: `dropped WebSocket frame on <host>`), so such a page may stop updating after a click; what it sends while loading passes. That includes the page's keepalives and every reconnect, so a socket that needs them (SignalR, Socket.IO) closes and stays closed until the next page load: in a single-page app, reload the page to go on. A socket marked `unstopped` was opened by a Web Worker, out of the tool's reach: what the page sent over it reached the site. When `hints` says the site sends data over a WebSocket, check that the Task's data is in a recorded Operation's shape file. If it came only over the socket, the Task cannot be built: tell the user why, and for a `feature` issue comment that and close it.

**Without a person at the keyboard** (a remote agent, a test), drive the page with `--script <file.ts> --headless`. The file's default export gets the Playwright `page` after the tool has opened `--url` (and followed its redirects, to a login host too); the Capture stops when it resolves. The tool waits up to 10 s for the start page's `load` event, then starts the script anyway (stderr: `still loading after 10 s`), because on some pages it never fires: a map, a widget or a stylesheet that never answers. Start the script by waiting for an element the Task needs, not for a response: the calls the start page makes while it loads are sent before the script starts and have usually answered by then, so a `page.waitForResponse` at its start times out (the error then says so). Wait for a response only after an action the script takes itself, as the example below does. On a site whose `load` never fires, open further pages with `page.goto(<full URL>, { waitUntil: "commit" })`, since a plain `goto` or `networkidle` times out there. Use real input (`page.click`, `fill`, `press`, locators), never `element.click()` in `page.evaluate`: `--write` counts only real clicks, key presses and submits. A click whose target something covers (a cookie banner) times out, and the error names the covering element by tag, id and classes (`<div id="…"> intercepts pointer events`): accept or close it in the script first. If the script cannot reach the banner's button, type into a field without clicking it: `locator.focus()`, then `page.keyboard.type(…)`, which is still real input. A control hidden behind a toggle (a `<select>` under "more options") fails Playwright's wait for a visible element: wait with `locator.waitFor({ state: "attached" })`, then `locator.selectOption(…, { force: true })` (for a read Task: a `selectOption` is no click or key press, so it never lets a `--write` through). A `page.route` in the script comes too late to guard the start page's first load and the calls it makes while loading: for a URL that must never be requested, pass `--block`. It can still answer a blocked URL after a reload: when the page's own scripts need one (`blockedRequests` lists it, a hint says so) and the Task's data never appeared, answer it inside the page with `page.route('<its URL>', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '<a made-up answer of its shape>' }))`, then `page.reload()`. The reloaded page gets the script's answer, and the request never reaches the site. A script that fails (it throws, or a wait times out) exits 1: with no earlier Capture of the Task the shapes recorded so far are written and marked `scriptFailed` in `index.json`: build nothing on them; the next Capture of the Task replaces them, whether its script fails too or not. Over an earlier Capture without that mark nothing is written, the earlier one stays as it was, and the error says so. A call still loading or cancelled when the Capture ended is recorded without its answer: a hint (and a failed script's error) names it, and its shape file has no responses, so capture again and let its data show before the script ends. When `--block` aborted a request, the error also lists it (`blockedRequests`) and carries the hint above, since the script may have waited for data the blocked request held back.

```ts
export default async (page) => {
  await page.getByLabel("Ny note").fill("check");
  await page.getByRole("button", { name: "Tilføj note" }).click();
  await page.waitForResponse((r) => r.url().includes("/graphql"));
};
```

The Capture lands in `<skill>/captures/<slug>/`: one `<operation>.shape.json` per Operation and `index.json` listing Operations in call order with an effect guess. Shapes hold no values: ids, dotted names, any path segment that matches a value the page sent or received, a Next.js route's value (`/[urlname]/events` on any page the Capture loaded, unless the route is one catch-all, `/[[...slug]]`, which holds the site's sections), a segment of `--url` that a page's inline JSON holds as a whole string (a Next.js route's words and locales never; in page loads, `pages`, `startPath` and `_next/data` paths only, never in an API call's path) and the slug of a page in a list (three or more pages with slugs of three words, linked under one path in an HTML page's content; in page loads and Next.js `_next/data` paths only, never in an API call's path) become `:id`, and record keys collapse; a segment of punctuation only (Algolia's `*`) stays. Before committing, read the REST paths in `index.json` once: a segment that is still a name, a place, a word the user typed or a title's slug (`/events/koncert-i-parken`) is a value. `hints` names the likely ones. Then compare `startPath` and the paths with `--url`: the reverse happens too, as a fixed route word the page's state holds as a string (a tab, a section, a locale) becomes `:id` in page paths and `startPath`, so put such a word back where the Capture made it `:id`. Rename either way with `rename-segment.ts`: it changes the shape file's `operation`, `path` and name, and in `index.json` the entry, every `pages` that holds it, `startPath`, `wrote` and `allowRead`; merges two Operations that become one (`GET /:id`) into the first's file and entry; and lists in `remaining` the files that still hold a segment it took out, which must be renamed too. In an API call's path a value the Capture saw stays `:id`, even when it is the API's fixed word: the tool puts a word in place of `:id` there only when another Capture of the skill holds that word as a literal in the same place, and refuses otherwise. When two Captures name one Operation differently (`/api/:id/clock` and `/api/<word>/clock`), give the `:id` one the word, or make both `:id`. A literal may always become `:id`, and a page path or `startPath` may always take back a word of `--url`.

```sh
bun <gen>/tools/rename-segment.ts --skill-dir <skill> --task <slug> --from <path as index.json writes it> --to <path>
```

Then commit all of it.

If nothing reached the origin, `capture.ts` exits with an error and leaves any earlier Capture of the Task as it was: check `--url`, `--origin` and that the Task was performed, then run it again.

If the tab's last page load (the start page, or the site's page after a sign-in) answered 403, 429 or 503, or was a bot wall's block page, and no other call answered with data (2xx or 304), sign-in steps and a block page's own calls aside, the site refused the Capture's Chrome (a bot wall, a blocked address) or is down. With no earlier Capture of the Task, the Capture is written, but a hint says so, naming the status and the bot wall when it recognises one; a failed `--script` says the same in its error. A refused Capture never replaces an earlier Capture of the Task (a re-capture in `fix` mode): `capture.ts` writes nothing, keeps the earlier shape files and `index.json` as they were, and exits 1 with an error that says so and why, followed by the same sentence. After a `--headless` Capture, capture again without `--headless` (`--script` still drives the page): a wall may refuse only headless Chrome. A challenge solved in the window sends its answer as a write, which a read Task aborts: stderr names each aborted write, so capture again with `--allow-read <its path>`. A bot wall the CLI will likely meet too: [fix.md](fix.md#2c-a-bot-block). When only that last page load was refused and an earlier page load or another call answered with data (a home page, then the Task's page behind a wall), the same hint comes as a note: if the Task's data was meant to come from that last page, follow it. With no earlier Capture of the Task, the Capture is written and exits 0 as usual, and if the data came from the earlier pages, it is fine. An earlier Capture of the Task is still kept (exit 1, the note ending the error): if the data really came from the earlier pages, end the `--script` (or your clicks) before the refused page and capture again.

If no data call answered with data and one or more answered 401 or 403 (data calls are the Task's fetches, XHRs and event streams; page loads, sign-in steps and login hosts aside), a hint says every data call answered that status and the shapes hold only its error answers, on every Capture, the first one too. Usually the Capture's Chrome was signed out: sign in in its window and capture again. Build nothing on such a Capture: remove what it wrote (a new Task: delete its captures folder; over a committed Capture: `git checkout -- <folder> && git clean -fd -- <folder>`) before you capture again or wait for an auth Drift to pass. A public page whose data is in its HTML and whose call asking who is signed in answers 401 gets the hint too, with no HTML hint of its own: when a page load answered with text, the hint ends by saying to ignore it then and keep the page load as an HTML Operation. Over an earlier Capture of the Task, `capture.ts` keeps the earlier one and exits 1 only when an Operation that answered with data in it now answers 401 or 403 and no data call answered with data; its error names those Operations ([fix.md](fix.md#2a-drift)).

Recapture when the Task's data never appeared (wrong start page, still loading when the browser closed) or a needed Operation is missing.

**One page, several Tasks.** When a single page loads everything (an account page), every Task's Capture of it holds the same Operations. Capture it once per Task, or explore once and split it per Task ([explore.md](explore.md)): either way each Task has its own `captures/<slug>/`, which `fix` re-captures, and step 3 keeps different Operations per Task. An Operation the page calls on its own (a detail call for the first item, with no detail page) counts as captured.

## 3. Filter Operations

Read `index.json` and the shape files. Keep:

- every Operation with a field that appears in the Task's output;
- every Operation that supplies a variable to a kept one (the chain), back to a root that comes from `session` (the ids `postLogin` stored) or a constant;
- for a write Task, the write itself.

Drop everything else: analytics, feature flags, page chrome, prefetches, page loads (`navigation: true`) and writes that fire as a side effect of a read Task.

**A site whose data arrives in no JSON call** (a server-rendered page, HTML fragments, HTML inside JSON): keep the Operation marked `html: true` whose HTML holds the Task's output, often the page load itself. It becomes an HTML Operation that picks its values with CSS selectors ([contracts.md](contracts.md#html-operations)). When a JSON call carries the same data, keep that call and drop the page load.

Drop every Operation that `site.ts`'s `never` list matches, as a side effect or not. If the Task cannot be done without one, it is no Task (step 1). `regen` refuses such a Contract anyway.

Operations marked `loginFlow: true` in `index.json` are sign-in steps (a token request, a post-login call, a login host's pages). They are never Operations: they belong in `site.ts`, as `login.tokenRequest` or inside `postLogin` ([contracts.md](contracts.md#sitets)). When the page sends such a POST (or any other non-GET that changes no data) before the Task's data appears, list it in `readOnlyRequests` so `check --writes` lets it through. An Operation marked `effectUnknown: true` is a persisted query: decide its `effect` from what it does. Reuse an existing `operations/<file>.ts` when the Operation is already there; widen its `response` only by the fields this Task reads.

### Next.js sites

A Next.js App Router site sends two kinds of call that can never be Operations:

- **Server actions** (`serverAction: true`): a POST to the page's own path with a `next-action` header and a `text/plain` body. They call the page's server code, and nothing shows whether they write, so a read Capture aborts them and prints `server action aborted` at once. If the page then shows errors, capture again with `--allow-read <its path>`, once you are sure it only reads. Drop them either way.
- **RSC streams** (`rsc: true`): page renders sent as `text/x-component` (`GET /partner/:id?_rsc=…`). They are not JSON, so no Zod Contract can parse them. Drop them.

Keep the plain JSON routes the same page calls (usually `/api/…`). When the data only arrives through a server action or an RSC stream, read the page's JavaScript (the chunk that renders the component, in DevTools' Sources) for the API it calls, and capture a page that calls it, or tell the user the Task has no usable API.

A Pages Router site's data route (`GET /_next/data/:id/en-US/:id2/events.json` as drafted: the JSON its page fetches when the user moves to it in the site) starts with the site's build id, which changes with every deploy of the site. A Contract must never hardcode it, as a path segment or as a `needs` constant: the next deploy would turn it into a 404.

- **Prefer the page itself.** Its HTML carries the same props in `<script id="__NEXT_DATA__">`: make the page load an [HTML Operation](contracts.md#html-operations) that reads `{ css: "script#__NEXT_DATA__", json: true }`, and drop the data route.
- **Or chain the data route to the page.** An HTML Operation on the page reads `__NEXT_DATA__` (`html: { fields: { nextData: { css: "script#__NEXT_DATA__", json: true } } }`, `response: z.object({ nextData: z.object({ buildId: z.string().min(1), locale: z.string().min(1) }) })`; leave `locale` out when the paths hold none), and the data route takes the build id from it through `needs`: `needs: { buildId: { from: "GET /events", pick: (r) => r.nextData.buildId } }`. `needs` feeds `check` only: the command does the same itself, calling the page first and passing its `nextData.buildId` to the data route. Rename the build id's `:id` to `:buildId` in the data route's `name`, `rest.path` and `variables` together, and a locale segment to `:locale` the same way, picked from `r.nextData.locale`, when the site has more than one locale.

### WebMCP tools

Some sites register tools for agents in their pages (WebMCP, `document.modelContext.registerTool`). Chrome has supported it since version 149, and at the time of writing it is behind an origin trial. The Capture lists every tool a page registered in `webmcpTools`: `page`, `name`, `description`, `inputSchema`, `outputSchema` when the page publishes one, and the annotations that are set (`readOnly`, `consequential`). Values are left out, as everywhere in a Capture: only structural keywords are kept (no defaults or examples, no `$comment`, `errorMessage` or `x-` keyword), an `enum` or `const` as how many values it allows, `:value` in a description, title or pattern where the page wrote a value the Capture also saw (often the signed-in user's name), and names that are the user's data (a `properties` keyed by their saved addresses, a `required` list or `$ref` naming one) as `"<n> names, not recorded"`. It never calls one. Read each description and schema, and decide per Task, not per plugin:

- **A public API or a remote MCP server the site offers** beats both below. Build an API as REST Operations (a CLI skill of its own when it is on another domain: [contracts.md](contracts.md#api-on-another-host)). For a remote MCP server, tell the user: their agent can connect to it directly, with no CLI.
- **A one-off action with a user present** (book, order, change their own data) that a tool covers: prefer the tool. The site invited agents to use it, its `inputSchema` changes less often than the frontend's calls, and a change to it is a precise Drift signal. Keep it as a WebMCP Operation ([contracts.md](contracts.md#webmcp-operations)) and drop the recorded calls it replaces. The card's `uses` names the tool.
- **Bulk or scheduled reads** (a daily list, many pages): the recorded calls over plain fetch, as for any Task. A tool needs Chrome with its page open on every call, like `transport: "browser"`.

A tool also stays out when it cannot run in the CLI's headless Chrome: a site whose sign-in is not in its cookies (a token in localStorage), or a tool that asks the user to confirm inside the page. The `consequential` annotation is not that: it only says the tool's effect matters, and such a tool may run headless with no confirmation step. Tell by the tool's `description` (it says the page asks the user, or shows a dialog), or by a read's call that waits for a click in the page until it times out (`browser-tool-timeout`); a write's tool is never called to find out.

One WebMCP Operation makes `regen` set `needsChrome: true` for the whole CLI skill, so `install.sh`, `doctor` and remote mode then require Chrome for every Task, also those that never start it. That changes nothing for a skill that needs Chrome already (`auth: "login"`, a write, `transport: "browser"`), but a read-only `auth: "none"` skill whose Tasks run on a server without Chrome loses that: weigh it, or put the tool's Task in a CLI skill of its own (`add-skill`). When no tool covers the Task, its description and schema may still help you read the recorded calls, since tools often call the same API.

Show the result as two lists, kept and dropped, with a one-line reason per Operation.

## 4. Card

Show one card per Task and wait for the user to accept or edit it. Write nothing before that.

```
Task 1: "see my subscription and price"
  command: subscription show [--all]
  output:  customer: string
           products: [{name: string, status: string, since: date|null, monthlyDKK: number|null}]
           monthlyTotalDKK: number
  uses:    getCustomer → listFtpdProducts   (dropped: 4, with reasons)
  effect:  read
```

`output` is the command's JSON with the nullability you decided, and it becomes the command's `output` Zod schema (step 5), so mark every value that can never be empty or zero (a name, an id, an amount above 0) as such on the card: the schema turns that into `.min(1)` or `.positive()`. `effect` is `write` if any used Operation writes; a write command prints a dry run unless `--confirm` is passed.

## 5. Generate

For each new Operation, draft its Contract into its file with `--out` (an Operation that answered HTML drafts an `html` block from the Capture's outline: the repeated element it ranks first as a list (a comment names the other candidates: check the list against what the user saw), each element with text or a link as a field, an element whose lines repeated `<br>` separates as `lines: true`, a JSON literal or `JSON.parse` payload an inline script assigns to a variable, when it holds a list, as `jsVar`; a variable holding a single value is only named in a comment; HTML inside JSON also drafts `html.extra` from the single values beside the HTML) (not shell redirection: `--out` refuses to overwrite an existing Contract), then cut it down by hand. The file is `<operationName>.ts` for GraphQL and a verb + noun for REST (`getInvoice.ts`; the draft's `file` suggests one). `--name` is for a GraphQL query the Capture could not name (anonymous or persisted); a REST name is always `METHOD /path`, so leave `--name` out.

```sh
bun <gen>/tools/draft-contract.ts <skill>/captures/<slug>/<operation>.shape.json --out <skill>/cli/src/operations/<file>.ts
```

**A path segment that varies with the Task's input:** a Capture sees one value, so a literal segment that is one of a set (a search key, a type, a category) stays fixed in the drafted `path`, and the draft names a segment in capitals. When the Task needs the others, make it a `:variable` in `name`, `rest.path` and `variables` together, give it a `needs` constant (the captured segment: it is the site's code, not the user's data), and copy the other values from the page's JavaScript (DevTools, Sources) into a constant list in `cli/src/lib/` ([contracts.md](contracts.md#an-operation-the-frontend-never-sends), its last bullet). **A GraphQL variable of an enum or input type** (the draft names each): its values or fields come from the frontend's JavaScript ([contracts.md](contracts.md#graphql-enums-and-input-types)).

Write `<skill>/cli/src/commands/<noun>-<verb>.ts`, with an `output` Zod schema written from the confirmed card (except in an older plugin, below; nullability as decided, `.min(1)` or `.positive()` where the card says a value cannot be empty). Where `cli/src/runtime/output.ts` is missing (`regen` says so), do **not** write `output`: the plugin's runtime predates output schemas, its older `Command` type rejects the field and the typecheck fails. Tell the user, and offer to port `runtime/output.ts` and `runTask` from the Starter code as a separate change; never port them unasked. (A plugin whose `main.ts` or `runtime/task.ts` already imports `./runtime/output` but lacks the file is broken, not older: restore the file from the Starter code.) Run `check --writes` afterwards (in a plugin that has the runtime): it refuses a command whose `output` schema would change the value (`transform`, `pipe`, `coerce`, `default`, `catch`, `.trim()`) or cannot be written as JSON Schema (a date, a custom type) before any Operation runs, while `help` and the other commands keep working. The runtime checks the command's result against it, so a field that vanishes and prints `null` or `0` is Drift instead of a wrong answer; `help` and the MCP tool show it. [contracts.md](contracts.md) has the format, the cutting rules and examples. Then:

```sh
bun <gen>/tools/regen.ts --skill-dir <skill>
cd <skill>/cli && bun run typecheck
cd <skill>/cli && bun src/main.ts <noun> <verb> [flags]        # read Task: compare with the card
cd <skill>/cli && bun src/main.ts <noun> <verb> [flags]        # write Task: must print {"dryRun": true, ...}
cd <skill>/cli && bun src/main.ts check --writes
```

Show the user each read command's output shape against the card, not its values. Run a write with `--confirm` only when the user asks for it and agrees to the change on the site. For a command that takes a user-supplied id, also run it with a made-up id: it must exit 2 (input), not 3.

**A read command with filter flags:** run it once with no filter, once per flag, and once per pair of flags the card allows together, with values that narrow differently (a zip code outside the area), and compare only the totals or result counts, never the values. A flag whose total equals the unfiltered one does nothing (try a second value first): drop it. A pair whose total equals one of its flags' alone means the API ignores the other flag beside it (an area filter dropped beside a zip code): refuse that combination in `run()` with `inputFailure` (`--area cannot be combined with --zip`) and say so in both flags' `.describe()`. Nothing else catches it: the Capture records one combination, as shapes, and `check` sends one `needs` sample per variable. When the answer has no total and the first page is full (the count equals the page size), the equal count says nothing: narrow the unfiltered call until it returns fewer than a page, or compare the totals from another field. Never drop a flag only because a full page gave the same count.

`check` passes when it exits 0 with `"ok": true`: every Operation `ok` and no `warnings`. A warning that a `trigger` sent a request `site.never` forbids means the trigger goes too far (a click past the Task's own write): end it before that request. When the write was then never sent, `check` reports trigger Drift with that rule in its diff (`site_never`): fix the trigger if it is what went too far, else treat it as Drift. `"ok": false` with exit 0 means `warnings` lists an Operation `check` could not cover (a read Operation `regen.ts` or `check` calls never checked needs a `needs` entry for each required variable that fits its schema, a constant `{ value }` included: [contracts.md](contracts.md#needs-the-chain)). On exit 3, the Contract is wrong for this account: fix the field (usually nullability) and rerun. A `trigger` Fingerprint ending in `TimeoutError` while plain `check` exits 0 may instead be a wall that refuses the trigger's page to headless Chrome: [fix.md](fix.md#2c-a-bot-block) step 1. With an empty locator (`trigger::TimeoutError`) it may be the trigger's `page.goto` that timed out, on a page whose `load` event never fires: give it `{ waitUntil: "commit" }`.

## 6. Bump and PR

Skip inside `new` and `add-skill`.

```sh
cd <plugin> && bun run bump minor && bun run test
git add -A && git commit -m "add-task: <skill>: <noun> <verb>" && git push -u origin HEAD
gh pr create --title "add-task: <skill>: <noun> <verb>" --body "<the card, kept/dropped Operations, check result>

Fixes #<n>"
```

Review and merge it: [merge.md](merge.md).
