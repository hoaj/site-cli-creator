# Writing Operations, commands and site.ts

How to write the three kinds of AGENT file in a CLI skill. Each section below has a short complete example, and the fixture's files are tested examples of every pattern; open the one that matches when yours differs:

| Pattern | Fixture file under `<gen>/fixtures/expected/` |
|---|---|
| GraphQL read, variable from the session | `login/operations/getAccount.ts` |
| GraphQL read, variable from another Operation | `login/operations/listSubscriptions.ts` |
| REST read with a query string | `login/operations/listInvoices.ts` |
| REST read with a path param | `login/operations/getInvoice.ts` |
| A server-rendered page (HTML Operation), a list read with CSS selectors | `login/operations/listNotices.ts`, `login/commands/notice-list.ts` |
| GraphQL write with `trigger` | `login/operations/addNote.ts` |
| Read command with a boolean flag | `login/commands/subscription-show.ts` |
| Command with a required flag the user supplies (an id checked against a list) | `login/commands/invoice-show.ts` |
| Write command | `login/commands/note-add.ts` |
| `site.ts` with login and `postLogin` | `login/site.ts` |
| `site.ts` without login, with `bootstrap` | `none/site.ts` |

The fixture's `__ORIGIN__` and other `__TOKENS__` are filled in when it is copied; your files hold real values. `registry.ts` imports every file in `operations/` and every command in `commands/`: run `regen.ts` after adding or renaming one.

## Runtime facts

- Imports, from a file in `operations/` or `commands/`: `defineOperation` (and `pickFrom`, for [`needs`](#needs-the-chain)) from `../runtime/operation`, another Operation from its file in `operations/` (`import listInvoices from "./listInvoices"`), shared code from its file in `cli/src/lib/` (`import { eventFields } from "../lib/events"`, [below](#commands)), `defineCommand`, `inputFailure` and `CALL_EACH_MAX` from `../runtime/command`, `z` from `zod`. `site.ts` imports `defineSite` from `./runtime/site`.
- `call(op, vars)` validates `vars` with `op.variables`, sends the request with the session's headers, classifies the outcome and returns the **parsed `response`** (the Zod output, typed). A GraphQL response keeps its `data` wrapper. A read whose Contract declares `notFound` returns `null` for that answer ([Commands](#commands)).
- A command with no flags has `args: z.object({})`. `--account` and `--confirm` are global: never declare them.
- `inputFailure(message)` ends the command with exit 2 (input). Use it when a value the user gave does not exist; never throw your own errors for that (anything else thrown is a bug, exit 1).
- `trigger(page)` starts on `about:blank` in a fresh page: navigate first (`await page.goto("/")`, or `await page.goto("/", { waitUntil: "commit" })` on a page whose `load` event never fires, where the plain one times out). Relative URLs resolve against the site's origin.
- In `site.ts` hooks, `ctx.fetch` is plain `fetch`: it adds no headers and keeps no cookie jar. Pass `ctx.headers` (the captured `authorization` and `cookie`) yourself. A bot wall's answer or a 429 never reaches the hook: `ctx.fetch` throws it as a block (exit 5 with `blocked`), with no wait or retry.
- With `transport: "browser"`, `ctx.fetch` is the Chrome tab the Operations use, so a hook needs no workaround for a bot wall. It follows redirects as `fetch` does, but it takes text or `URLSearchParams` bodies only, and a call to another host must pass that host's CORS rules. `ctx.decodeJwt(token)` takes the token with or without `Bearer `.
- **Read a cookie the site sets with `ctx.cookies()`**, never from `Set-Cookie`. It holds the cookies `ctx.fetch`'s answers set, and with `transport: "browser"` everything Chrome holds for the origin. That matters there: the tab loads the front page before the hook runs, so a site that sets a cookie only when the browser lacks it sends no `Set-Cookie` to the hook.
- There is no cookie jar anywhere: what a call needs (a cookie, a CSRF header) is what `bootstrap` returns in `headers`, or what `login` captured.
- Host names in `login.hosts` (and `capture.ts --login-host`) are host names without scheme or port: `login.example.com`.

## Operations (Contracts)

One file per Operation: `cli/src/operations/<file>.ts`, `export default defineOperation({...})`.

| Field | Rule |
|---|---|
| `name` | GraphQL: the frontend's `operationName`, unchanged (one the frontend never sends: its root field, [below](#an-operation-the-frontend-never-sends)). REST: `"GET /api/invoices/:id"`, with `:name` params filled from `variables`; `:name+` takes one or more segments, for a path whose depth varies (`rest.path: "/:category+/"` with `category: "<a>/<b>/<c>"` sends `/<a>/<b>/<c>/`). Use it when the Captures show the same call or page at several depths (`/:id/`, `/:id/:id2/`): one Contract with `:name+`, not one per depth. `draft-contract` folds them: when the skill's Captures hold one method and host at several depths, each path a literal prefix followed only by `:id` segments, and every depth answers alike (the same JSON keys, at the top, one level down in its objects and lists of objects, and in the items of a top-level array of objects, where `null` or an empty list inside an object, as at a tree's leaf, matches any; or for HTML the same drafted list item, so pages without a repeated list outside their menus, header, footer and modals never fold; a top-level array seen only empty or of scalars, any top-level JSON other than an object with keys or an array of objects (a scalar, an empty object, a record keyed by ids, a union), and an answer that is neither JSON nor HTML, never fold), it drafts one Contract with `:path+` (only depths that end as the drafted one does, with or without a trailing slash, fold, and the slash is kept), lists the depths and their shape files in a comment and names a depth whose answer or trailing slash differs without folding it; a call folded where a page load sits under the same prefix is named apart with ` (xhr)`; name `:path+` after what it holds. When depths named as different fold among themselves too (the comment says so), they draft as a second Contract with the same name, so give each Contract's `:path+` its own name, in `name` and `rest.path`. A depth whose words the Capture kept as literals folds only once they are `:id` (`rename-segment.ts`, [add-task.md](add-task.md) step 2). Each segment is encoded; a value with an empty segment, `.` or `..` is an input error (exit 2), for `:name` too. In a Fingerprint the params are written `{name}` (`:name+` too): `shop:shop:GET /api/invoices/{id}:http::404`. A call (XHR or fetch) to the path of a page load the skill also captured is `"GET /webshop (xhr)"`, so the two never share a name (`regen` refuses that). |
| `effect` | `write` when the call changes the user's data on the site, whatever its method; else `read` |
| `graphql` | the frontend's operation with every selection the command does not read removed; keep its name, arguments and variable definitions |
| `persistedQuery` | only for a server that refuses query text: `{ sha256Hash }`, the frontend's hash, sent instead of the text ([Persisted queries](#persisted-queries)) |
| `rest` | `{ method, path, host?, sends?, query?: (vars) => ({...}), body?: (vars) => ({...}), bodyType?: "json" \| "form" }`; build the body the Capture shows from `variables` (below). A query value that is an array repeats its key (`categories[]=a&categories[]=b`); undefined is left out; `host`/`sends`: an API on another host of the site's domain ([Another host of the site's domain](#another-host-of-the-sites-domain)) |
| `html` | the answer is HTML: `{ fields, from? }` picks the values with CSS selectors ([HTML Operations](#html-operations)) |
| `webmcp` | instead of `graphql` or `rest`: a tool the site's page registers, `{ page, tool, inputSchema, outputSchema?, from? }` ([WebMCP Operations](#webmcp-operations)) |
| `variables` | every input the call takes, as Zod; a failure is exit 2 (input) and nothing is sent |
| `response` | only the fields the command reads (below) |
| `notFound` | reads with `rest` only: `{ status?: [404, 410], redirectTo?: "/listings" }`, how the site answers an id that names nothing (its own status, or a redirect to a fixed path on the origin, or on its `rest.host`). `call` then returns `null` instead of Drift; `check` still reports it as Drift. `redirectTo` is never `/`, a `login.paths` page or a `signInWall` page (regen and the CLI refuse it). On a login skill a redirect there before the run has shown the sign-in current (a sign-in or renewal, `login.sessionProbe` 2xx, or an earlier Operation the site answered with the Session, which a `rest.host` one without `sends.cookie` or `sends.authorization` is not) renews it (else signs in again) and sends the request once more; only the same redirect then is `null`. Declare only what you saw it answer a made-up id with ([add-task.md](add-task.md#5-generate)) |
| `needs` | where each variable comes from (below) |
| `trigger` | writes only (below) |

**File names.** GraphQL: `<operationName>.ts`. REST: a camelCase verb + noun, because `METHOD /path` cannot be a file name: `GET /api/invoices` is `listInvoices.ts`, `GET /api/invoices/:id` is `getInvoice.ts`, `POST /api/notes` is `createNote.ts`. A POST the Capture let through with `--allow-read` is drafted as a read and named like one (`POST /api/search` is `getSearch.ts`), within three limits, each keeping it a write: one ordinary write among the observations merged into the draft; any other method (`DELETE`, `PUT`, `PATCH`); a GraphQL `mutation`. The noun skips a segment in capitals when another comes before it (`GET /api/search/SEARCH_KEY` is `getSearch.ts`). `draft-contract.ts` suggests this name in its `file` field; the Contract's `name` stays `METHOD /path` either way.

Start each file with a one-line comment naming the Capture it came from (`// From captures/<task>/<file>.shape.json.`).

```ts
// From captures/invoice-show/GET-api-invoices-id.shape.json.
import { z } from "zod";
import { defineOperation } from "../runtime/operation";

export default defineOperation({
  name: "GET /api/invoices/:id",
  effect: "read",
  rest: { method: "GET", path: "/api/invoices/:id" },
  variables: z.object({ id: z.string().min(1) }),
  response: z.object({ id: z.string(), dueDate: z.string().nullable(), amountDKK: z.number() }),
  needs: { id: { from: "GET /api/invoices", pick: (r) => r.invoices[0]?.id } },
});
```

### REST request bodies

Every body field is a variable of its own, next to the path params and the query: `body: (v) => ({ name: v.name, qty: v.qty })` with `variables: z.object({ orderId, name, qty })`. `check --writes` reads the intercepted request the same way (path params, query and body fields merged into one object) and checks it against `variables`, so a nested `body` variable would be Drift on every check. Only a body that is no object (a JSON array or scalar) is the one variable `body`, sent with `body: (v) => v.body`. `draft-contract.ts` drafts it this way.

`bodyType` says how the body is sent: `"json"` (the default, `application/json`) or `"form"` (`application/x-www-form-urlencoded`, a flat object of strings, numbers, booleans or arrays of them). Keep the one the Capture's request used; the draft sets `"form"` from its content-type. Form values arrive as strings, so their variables are `z.string()`. `check --writes` reads the intercepted body by its content-type, and a page that switches encoding is request Drift (`body_type`).

### Cutting `response` down

`draft-contract.ts` drafts every field it saw, merged over every Capture of the skill that holds the same Operation. Cut it to what the command reads:

- Delete every field the command never reads, so changes to them can never cause Drift. Keep objects as plain `z.object`: unknown keys are stripped, so new fields are harmless.
- Decide nullability per field, because one Capture shows one account. Use `.nullable()` when another customer could have no value (dates, prices, optional relations), `.optional()` when the key itself may be absent. Leave a field required when the command cannot produce its output without it.
- **Other people's data is personal data too.** On a public site, an output field shaped like a private person's address, phone number, email or name (a seller's location, a contact, an author) may hold one for some records even when the Capture showed something harmless (a business's postcode and town). Ask what a private person's record could hold there, not what the Capture showed, and flag the field on the card ([add-task.md](add-task.md#4-card)): whoever accepts the card keeps it, coarsens it (a postcode and town instead of a street, parsed in `run()` and said so in the field's `.describe()` on the `output` schema) or drops it. The signed-in user's own data on their own account is no such field.
- **A choice that depends on a value** (which of two fields holds the country, which `__typename` values occur): the Capture keeps types only, so look at the values by running the read command from source with a loose schema ([add-task.md](add-task.md#5-generate)), never with a script of your own.
- A field seen only as `null` drafts as `z.unknown().nullable() /* TODO … */`: give it a type (usually the type the same field has elsewhere, nullable). Never leave `z.null()` or `z.unknown()` on a field the command reads.
- The draft notes a string's format in a comment (`/* numeric string */`, `/* ISO date string */`): keep it in mind when the command converts the value.
- Use `z.string()` over `z.enum([...])` unless the command branches on the value: a new status on the site should not break a command that only prints it.
- An object keyed by data (ids, emails, phone numbers) is a `z.record(z.string(), …)`. Keep it a record: the runtime writes its keys as `{}` in a Fingerprint, so they never reach an issue.
- **A tree of unknown depth** (groups inside groups, a category's children): one schema, defined once, that refers to itself through `z.lazy`, so every level the site sends is read and a change at any depth is Drift. Never a fixed number of levels (`nest(nest(leaf))`) nor a function that builds a new schema per level: a level deeper than you wrote is dropped without a word. The draft names such a field in a comment, in a REST JSON answer and from the levels the Capture saw, also when the names alternate by level (`categories[].groups[].categories`): then write one `z.lazy` schema per name, each referring to the other. It cannot name a tree the Capture saw one level of (a list seen only empty, or children the page never opened), nor one inside an HTML Operation's JSON field: there, look for a list whose items carry their parent's keys again (a name, an id, a list of their own), and for a level the site's page shows that the Capture did not open. The same `filter` works in a command's `output`.

  ```ts
  type Filter = { name: string; filterOptions?: Filter[] };
  const filter: z.ZodType<Filter> = z.lazy(() => z.object({ name: z.string(), filterOptions: z.array(filter).optional() }));
  // response: z.object({ filters: z.array(filter) })
  ```
- GraphQL: keep the `data` wrapper in `response`; the runtime parses the whole body. If the draft's query starts with `# number literals were redacted to 0`, put the real literals (or variables) back and delete that line.

### Persisted queries

Some frontends send a GraphQL read with no query text: only its `operationName`, `variables` and a hash in `extensions.persistedQuery`. The Capture marks it `effectUnknown` and a read Task aborts it; capture again with `--allow-read <operationName>` once you know it only reads, so its answer is recorded ([add-task.md](add-task.md#2-capture-each-task)). Then:

1. **Write the query from the response shape.** `draft-contract.ts` rebuilds one from the shape file's field paths and says so in a comment. Add the root field's arguments and the variable definitions with their types (`$first: Int`), then cut it to the fields the command reads like any other query. A frontend that hashes its queries in the browser (Apollo's automatic persisted queries) still ships their text in its JavaScript: search the page's scripts for the `operationName` (DevTools, Sources) to copy the arguments and types.
2. **Send it as text under the frontend's `operationName`.** The Contract's `name` stays that name, as for any GraphQL Operation; the runtime sends `{ operationName, query, variables }`, with no hash.
3. **Check once that the server takes text:** run the command once. Most servers that accept persisted queries (Apollo's included) also take query text. A server that only runs queries it knows by their hash (a safelist, an allowlist, trusted documents) refuses every text query, whatever its fields, and the command exits with Drift `graphql::PERSISTED_QUERY_REQUIRED` (its Fingerprint's end; the runtime knows the refusals of Apollo Router, GraphQL Yoga, Hive Gateway, Envelop and Hasura, and any message naming persisted queries or trusted documents, or a query with a safelist or an allowlist): go to step 4. A server with wording of its own gives another Drift (`input-rejected` or `graphql`, path empty); when the same Drift comes back with the query cut to a single field, it refuses text too: go to step 4.
4. **If it refuses text, send the hash:** add `persistedQuery: { sha256Hash: "<the hash>" }` to the Contract. The runtime then sends `{ operationName, variables, extensions: { persistedQuery: { version: 1, sha256Hash } } }` and no `query`, as the frontend does. Keep `graphql` (the query you wrote, cut to what the command reads): it says what the Operation reads, and `site.never` and `check --writes` match on its names. The Capture records it in the shape file's `graphql.persistedQuery.sha256Hash` (with its `version`): copy it from there. The hash is the frontend's build artefact, not the user's data, so it may be committed. Its cost: the frontend's next build that changes the query sends a new hash, and the old one then answers `PersistedQueryNotFound`, which the CLI reports as Drift `graphql::PERSISTED_QUERY_NOT_FOUND`; `fix` takes the new hash from the re-capture's shape file the same way, and the query text again from the new answer's shape.

### GraphQL enums and input types

A variable whose type is no built-in scalar (`Int`, `Float`, `String`, `Boolean`, `ID`) is an enum (`$sort: SearchSorting`), an input object (`$filters: SearchFiltersInput`) or a custom scalar; the draft names each one in a comment. The Capture records shapes, never values: an enum's value as a string, and of an input object only the fields the page sent. A flag built on one (a sort order, a filter the page did not use) needs the other values or fields from elsewhere:

1. **The frontend's JavaScript.** Its query documents and the code that builds their variables hold an enum's values as string literals and an input type's field names, near the type's name or the `operationName`: search the page's scripts for them (DevTools, Sources). Don't count on introspection (`__schema`, `__type`): production servers usually turn it off.
2. **A probe, only when the JavaScript has nothing.** Only through a read Operation, by running the command you are writing: one guessed value or field per run, a handful of runs at most. A value or field the server refuses ends in Drift (exit 3, `input-rejected` or `graphql`); one it takes answers as usual. Never probe through a write.

Keep the variable in the Contract as drafted, typed by what the page sent: an enum is `z.string()`, a list of enums (`[Enum!]`, shown with its brackets in the draft's comment) `z.array(z.string())`, and a custom scalar the type of its value, `z.number()` for a numeric one (a price, a timestamp sent as a number). Keep an enum's allowed values in a constant list in `cli/src/lib/`, as for [a list the frontend hardcodes](#an-operation-the-frontend-never-sends): the command refuses a value outside it, for a list each item, with `inputFailure` (exit 2), and the flag's `.describe()` says the list is copied from the site and may fall behind.

### An Operation the frontend never sends

Sometimes the frontend hardcodes what its API also offers: a list of categories with their ids, which a `--category` flag needs to turn a name or slug into the id the Task's Operation takes. No Capture holds that call, since the page never makes it.

- **When:** only a **read** the site's own API offers, on the skill's origin and with its Session (the same `graphqlPath`, or a REST path there), that a command needs, such as resolving a flag's value. Never a write: `check --writes` can only intercept what the site's own UI sends.
- **Name:** a GraphQL Contract's `name` is otherwise the frontend's `operationName`; this one has none, so name it after its root field (`categories`, file `categories.ts`), use that name as the query's operation name too (`query categories { categories { id name slug } }`: the runtime sends `name` as `operationName`, and the server runs the definition it names), and mark it as our own in the comment that starts the file (`// From captures/categories/categories.shape.json. Our own Operation: the frontend never sends it (it hardcodes the list).`). A REST one is named `METHOD /path` as always.
- **Drafting:** record the call once with the Capture, so you draft from shapes as usual and its answer is never written to disk: `capture.ts --task <its name, kebab-case> --url <a page on the site> --script <file.ts> --headless`, whose script sends it from the page, `await page.evaluate(() => fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operationName: "categories", query: "query categories { categories { id name slug } }" }) }))`. That `fetch` carries the page's cookies but none of its headers, so the script must send what the page's own calls send, or the API answers as to a signed-out stranger (a 401, a 403, an empty list). Read the header names from the shape files of the page's other calls in the Capture (`request.headers`, and `request.bearerClaims` for a bearer); `site.headers` holds the fixed ones. For a token, find where the frontend keeps it (DevTools, Application: `localStorage`, `sessionStorage`, or a cookie such as the one `bootstrap` reads) and read it there in the script: `headers: { "content-type": "application/json", authorization: "Bearer " + localStorage.getItem("<key>"), "x-csrf-token": document.cookie.match(/(?:^|; )<cookie>=([^;]*)/)?.[1] ?? "" }`. It lands in `captures/<its name>/`; run `draft-contract.ts` on its shape file as for any Operation. No script is kept: the Contract holds what it sends.
- **A Drift on it:** re-capture it the same way, into the same `captures/<its name>/`, with a script that sends what the Contract sends now (its `name` and `graphql` to `graphqlPath`, or its `rest` method and path, with the page's headers as above). Never through a Task, nor with [fix.md](fix.md#2a-drift)'s waiting script: no page sends it, so that Capture would not record it, and one written into its folder would replace the Capture that holds it.
- **The same to the runtime:** nothing in the generated CLI reads `captures/`, so `check` calls it through its `needs` like any read Operation, and a changed answer is Drift with the usual Fingerprint (`<plugin>:<skill>:categories:zod:…`), checked daily like the rest.
- **The alternative, a constant list in `cli/src/lib/`** (copied from the page's JavaScript): use it only when the API offers no such read. Nothing checks it, so when the site adds, renames or removes an entry there is no Drift: a new value is refused as input (exit 2) and a stale id may quietly match nothing. Say so in the flag's `.describe()`.

The command then checks the user's value against the list before the call that takes the id, as for any value the user supplies that names something on the site ([Commands](#commands)).

### `needs`: the chain

Each variable says where it comes from, so `check` calls read Operations in order with no user input:

```ts
needs: { customerId: { from: "session", key: "customerId" } }                          // an id postLogin stored
needs: { accountId: { from: "getAccount", pick: (r) => r.data.getAccount.id } }        // another Operation's result
needs: { id: { from: "GET /api/invoices", pick: (r) => r.invoices[0]?.id } }           // first item of a list
needs: { id: pickFrom(listInvoices, (r) => r.invoices.find((i) => i.status === "open")?.id) } // a pick with a callback
needs: { limit: { value: "1" }, sortBy: { value: "BestMatch" } }                       // constants: limit is z.string(), as drafted
```

`from` is the other Operation's `name`; `pick` gets its parsed `response`, typed `any`. A pick that does more than read a property (`map`, `find`, `filter`) is written with `pickFrom(<the other Operation>, pick)`, imported from `../runtime/operation` with the other Operation's default export from its file: it fills in `from` and types `r` by that Operation's `response`, so a callback's parameter is typed (with `r: any` a strict typecheck refuses it as implicit `any`) and a field the response lacks fails the typecheck, not `check`. `key: "account"` means the selected `--account`. `value` is a constant (any JSON value) for a fixed parameter the command always passes (a page size, a sort order), or a harmless sample for one only the user can supply (a search word, a choice): keep the Contract's `variables` as the site wants them and put check's input here, not in Zod defaults. A constant must fit its variable's schema: `draft-contract` drafts REST query variables as `z.string()` (a query value is text), so a page size is `{ value: "1" }`, not `{ value: 1 }`. To keep a number variable instead, make it `z.coerce.number()` (or `z.number()`) with `{ value: 1 }`, and turn it into a string in `rest.query` (`limit: String(v.limit)`).

Every required variable of a read Operation needs an entry that fits it, or `check` can never call it: it skips the Operation as `never checkable`, lists it in its output's `warnings` and prints `"ok": false` (still exit 0) (`no needs entry for <variable>`, or `the needs entry for <variable> does not fit variables` for a constant the schema rejects), and `regen.ts` prints the same warnings (`warnings` in its JSON). Fix each one before `check`.

### HTML Operations

Some sites send their data in no JSON call: a server-rendered page (the Capture's page load, `navigation: true`), an HTML fragment a call fetches (htmx, jQuery's `.load()`), or HTML inside a JSON answer (Drupal's `/views/ajax`). The Capture marks each such Operation `html: true` in `index.json`: a page with text in its HTML (not an app's empty shell), a fragment, or a JSON answer whose HTML is most of it (a JSON API with one rich-text field drafts as JSON, its HTML paths named in a comment). Make it an HTML Operation only when no JSON call carries the same data: a JSON call is typed and changes less often.

```ts
// From captures/notice-list/GET-notices.shape.json: the page itself carries the notices.
export default defineOperation({
  name: "GET /notices",
  effect: "read",
  rest: { method: "GET", path: "/notices", query: (v) => ({ area: v.area }) },
  html: {
    fields: {
      notices: {
        each: "li.notice",
        in: "ul.notices", // on the page even when there are no notices
        fields: {
          id: { css: ":scope", attr: "data-id" },
          title: "h3.title",
          startsAt: { css: "p.when time", attr: "datetime" },
        },
      },
    },
  },
  variables: z.object({ area: z.string().min(1).optional() }),
  response: z.object({
    notices: z.array(z.object({ id: z.string().min(1), title: z.string().min(1), startsAt: z.string().nullable() })),
  }),
});
```

`html.fields` picks the values; `response` then parses the picked object exactly as it parses a JSON body, and `call` returns it. Each field is one of:

| Field | Picks |
|---|---|
| `"h3.title"` | the first match's text (whitespace collapsed, `<br>` a space), or null when nothing matches |
| `{ css, lines: true }` | the first match's lines, as a list: its text split at `<br>` and block boundaries (a newline in the text is a space, even in `<pre>` or where CSS such as `white-space: pre-line` shows it), each line collapsed and trimmed, empty ones left out; null when nothing matches, `[]` when the element has no lines. For values only `<br>` separates (a block of names or prices) |
| `{ css, attr: "href" }` | the first match's attribute, or null |
| `{ css, all: true }` | every match's text (or `attr`), as a list |
| `{ css: 'script[type="application/ld+json"]', json: true }` | the first match's text parsed as JSON: inline state (`__NEXT_DATA__`, schema.org data). A raw line break or tab inside a string (a template that prints a description as it is) is read as `\n`, as Google's structured-data parser reads it; JSON broken in any other way is `invalid_json` |
| `{ css: 'script[type="application/json"]', json: true, find: "viewer" }` | the value under the key `find` names, looked up depth-first through each matching script's JSON in page order: the first hit, or with `all: true` every hit (nested ones too) as a list. For a page that carries its data in many JSON blobs at paths that change between loads (a Relay page). A script that does not parse is skipped; no hit at all is Drift (`no_match`), not null |
| `{ css: 'script[type="application/ld+json"]', json: true, where: { "@type": "Product" } }` | the first object, a whole script's JSON or one inside it (an entry of `@graph`), that has every key `where` names with exactly that value (a string, number, boolean or null; an array `@type` does not match): the one JSON-LD block of a type among several. With `find` too, that object's value under `find`; with `all: true`, every such object. The same rules as `find` |
| `{ css: "script", jsVar: "events" }` | the value the first matching script assigns to `events` (`var`/`let`/`const events = …` or `window.events = …`), parsed: a JSON literal (`[...]`, `{...}`), a `JSON.parse("...")` payload (one quoted string, unescaped as JavaScript: React Router's hydration data), or a single value (a number, a JSON string, `true`, `false` or `null`: `window.total = 83;`); null when none does. The value must end the statement: one the expression goes on after, on its line or the next (`[...].concat(more)`, `JSON.parse("...").items`, `83 + n`), is computed and reads null too; a next line that starts with `,` (a leading-comma `var` list), `++` or `--` ends the value, as does a closing `)`, `]` or `}` (`f(window.total = 83)`), and a comment after it ends nothing early (a `/* … */` one with a line break in it counts as a line break). In a `var a = …, b = …` list only the first name is read. A literal or payload in any matching script wins over a single value of the same name (a `var state = null;` placeholder before the data). For data a CMS plugin writes into a script among other code (a calendar's events, a map's places). A literal that is JavaScript but no JSON (unquoted keys, single quotes), or a payload that is no JSON, cannot be read, nor can a later one when a script first assigns the name such a literal, so the outline leaves those out. When the outline's `jsVarsRepeated` names the variable, narrow `css` to the script that holds the data (`script#calendar-js-extra`) |
| `{ each, in, fields }` | a list: one object per element matching `each` inside the first element matching `in`, with `fields` picked inside each item |
| `{ each, in, empty, fields }` | the same list, `[]` only when `each` finds nothing and the page shows `empty`, the site's no-results element (`div.no-results`); with neither, or with both (items and `empty`), Drift |
| `{ css: ":scope", attr }` | inside a list, the item element itself |

- **Selectors** come from the outline in the shape file: `responses[].body.outline` for a page or fragment, `responses[].htmlInJson[].outline` for HTML inside JSON. It lists tags, ids (`:id` when the id is data), classes and attribute names; `text: true` marks an element with text of its own, `many: true` a repeated element (a list item), `json` the Shape of inline JSON, and `jsVars` the Shape of what an inline script assigns to each variable (a JSON literal, a `JSON.parse` payload, or a single value), by name (`jsVarsRepeated`: names the page assigns more than once). It never holds text, so check which element holds which value by running the command (`bun src/main.ts <noun> <verb>`) and comparing with what the user saw. Prefer classes and ids to positions (`:nth-child`), which move with every new item. The drafted list is a guess without item counts: the repeated element ranked first (outside menus, hidden elements, modals and widgets; one with a link first; then the most kinds of values, a card before a box it repeats). A comment names the other candidates and any repeated element inside the item; check which one holds what the user saw.
- **A selector** is any CSS selector css-select supports, a list too: `"time, em"` picks the first match in the page's order (a date, or the word shown when there is none).
- **Every list names its container** in `in`: an element the page has even when the list is empty. Without it, a new layout reads as an empty list instead of Drift; `regen.ts` warns about each list without one. `in` alone still reads `[]` when the items move out of a container that stays: `empty`, next, closes that.
- **A search's list also names its no-results element** in `empty`, when the site shows one (search the Capture for a query with no hits, or try one): then `[]` means no results and nothing else. A site may swap the whole list for that box, so `in` may be gone on an empty search: with `empty` that is still `[]`, without it Drift. And when malformed HTML (a stray `</div>`) closes the container before its items, they are no longer inside `in`: with `empty` that is Drift (`no_match`), without it a silently empty list. `empty` must be an element the page has only when there are no results: one it always has, hidden with CSS or `hidden`, matches beside the items, which is Drift on every page with results, so `check` shows it at once. Narrow it (`div.no-results:not([hidden])`) or leave `empty` out.
- **A declarative shadow root** (`<template shadowrootmode="open">`, a web-component page) is read in place: its content is matched as if it were the host element's children, and the outline shows it there. A plain `<template>`'s content is never matched.
- **Values are strings or null** (lists of strings for `all` and `lines`; `json`, `find`/`where` and `jsVar` give the parsed JSON, so their Zod is the Shape's). A field the command cannot do without is `z.string().min(1)`, so an element that moved or emptied is Drift; one another page may lack is `.nullable()`. A `lines` list is null when its element moved, as text is, and `[]` when the element is there with no lines: one the command cannot do without is `z.array(z.string()).min(1)`; one some items leave empty (the element there, no lines) is a plain `z.array(z.string())`, so a moved element is still Drift; `.nullable()` only for an element another page may lack. An `all` list reads `[]` both when the page has no values and when its elements moved, so a needed one is `.min(1)` too. Convert numbers and dates in the command (`Number(x)`, `new Date(x)`), and strip a label the page puts in the text (`"Område: Aarhus C"`, or a `lines` list's first line when it is a label) there too.
- **HTML inside JSON:** `from(body)` gets the parsed JSON and returns the HTML string; parse with Zod. A `from` that throws or returns no string is Drift. `draft-contract` drafts it from the path in `htmlInJson`:

  ```ts
  html: {
    from: (body) => z.array(z.object({ command: z.string(), data: z.unknown().optional() })).parse(body).find((c) => c.command === "insert")?.data,
    fields: { titles: { css: "h2.title", all: true } },
  },
  ```

  `extra(body)`, beside `from`, returns an object of the JSON values next to the HTML (a total, a page count): they join the picked object before `response` parses it, so a missing or changed one is `zod` Drift at its name. Read them with plain property access, no Zod, and name each apart from `html.fields`' names (a shared name is a Contract error); `extra` that throws or returns no object is Drift (`html:extra:no_match`). `draft-contract` drafts it from the single values beside the HTML.

  ```ts
  html: {
    from: (body: any) => body?.data,
    extra: (body: any) => ({ total: body?.total, totalPages: body?.total_pages }),
    fields: { titles: { css: "h2.title", all: true } },
  },
  response: z.object({ titles: z.array(z.string()).min(1), total: z.number(), totalPages: z.number() }),
  ```
- **Query keys** that are no identifiers are quoted: `query: (v) => ({ "dates[min]": v.from, "categories[]": v.categories })`.
- **Large pages:** picking parses the page (tens of milliseconds a megabyte), once per answer, shared with `signInWall.selector` and `login.signedOutSelector`. An Operation whose every field is `{ css: "script#<id>", json: true }` or `{ css: "script#<id>", jsVar: "<name>" }` reads the page without parsing it, and a sign-in selector of tags, ids and classes only (`div.sign-in-wall`) skips the parse on a page whose text lacks the id or class it names. For a command that opens many large pages, prefer those.
- **The request** asks for HTML (`accept: text/html`) and carries the session's headers like any call (with `from`, it asks for JSON). A redirect to a login host is signed out, as for an API.
- **Drift** has its own Fingerprints: `html:<list>:no_match` (a container gone), `html::not_html` (the answer is no longer HTML), `html:from:not_html`, `html:extra:no_match` (`html.extra` threw or returned no object), a `find` or `where` that finds nothing (`html:<field>:no_match`), `html:<field>:invalid_json` (inline JSON, or a `jsVar` literal or `JSON.parse` payload, that no longer parses); a missing or emptied field is ordinary `zod` Drift on the picked object (`zod:notices[].title:invalid_type`), and so is a `jsVar` variable no script assigns any more (null: `zod:<field>:invalid_type`).
- **Out of reach:** values a page's scripts compute with no call, no inline JSON and no JSON literal assigned to a variable; a literal that is no JSON, a bare or member assignment (`events = [...]`, `obj.events = [...]`) and a `JSON.parse` of anything but one quoted string (`JSON.parse(text)`, a template literal); XML feeds; and anything behind a captcha.

### WebMCP Operations

A tool a page of the site registers for agents (the Capture's `webmcpTools`), chosen for the Task in [add-task.md](add-task.md#webmcp-tools). The CLI opens the tool's page in headless Chrome with the Session's cookies, waits up to 10 s for the page to register the tool, and calls it with the variables as its input. It never sends a request of its own. The user's Chrome needs version 149 or later (it has WebMCP): an older one fails with an input error that says to update Chrome, and `doctor` says whether it has WebMCP. `draft-contract` does not draft one, so write it by hand from the Capture's entry:

- `name`: the tool's name. The file: `<tool name>.ts`.
- `webmcp.page`: the entry's `page`, a path on the origin. A `:id` there stands for a value the Capture redacted: pick a page that registers the same tool with no value in its path (often the front page).
- `webmcp.tool`, `webmcp.inputSchema` (and `webmcp.outputSchema` when the entry has one): copied from the entry as they are, `:value` and `not recorded` included: never write the live text or names in. `check` compares them with what the page publishes, and so does every call before it calls the tool, ignoring descriptions, titles, patterns, which values an `enum` or `const` allows (the entry writes only how many) and names the entry does not record (a `"2 names, not recorded"` in place of a `properties`, `required` or `$ref`). Only structural keywords count: the entry has no other, and `check` ignores any the live schema adds. A `properties` not recorded is the user's data keyed by name: write it in `variables` as a `z.record`. In `variables`, such a field is a `z.enum` only when its values are the site's own (sort orders, found on the site); a list from the user's own data (their saved addresses) stays `z.string()`. A changed schema is Drift with the schema key as its path (`<tool>:webmcp:inputSchema.properties.date:removed`), and the tool is not called; so is a tool gone from its page (`webmcp::missing`).
- `variables`: the `inputSchema` written as Zod. Chrome does not check the input against the schema, so this does.
- `response`: the shape of what the tool returns, cut down as for any response. The Capture never calls a tool, so read the shape from one run of the command (`bun src/main.ts <noun> <verb>`, a read only). A write without an `outputSchema` cannot be run to see it: start `response` from what the tool's description says it returns, or as `z.unknown()`, and tighten it after the user's first run with `--confirm`. When the value sits inside the result (an MCP-style `{ content: [{ type: "text", text: "<JSON>" }] }`), `webmcp.from` picks it, and `response` parses what it returns.
- `effect`: from what the tool does to the user's data, as for any Operation (its `readOnly` annotation is a hint, not proof). A write keeps the dry run and `--confirm`, and needs no `trigger`: `check` compares its tool without calling it, even without `--writes`. A write whose tool reports an error, never answers, or loses Chrome on the way may have done its work, so the CLI does not send it again.
- `needs`: as for any read, so `check` can call it.

```ts
// From captures/note-find/index.json (webmcpTools).
export default defineOperation({
  name: "find_notes",
  effect: "read",
  webmcp: {
    page: "/notes",
    tool: "find_notes",
    inputSchema: { type: "object", properties: { word: { type: "string" } }, required: ["word"] },
    from: (output: any) => JSON.parse(output.content[0].text),
  },
  variables: z.object({ word: z.string().min(1) }),
  response: z.object({ notes: z.array(z.object({ id: z.string(), title: z.string() })) }),
  needs: { word: { value: "a" } },
});
```

A tool's error text is never passed on (a `tool_error` Drift names only the tool), and every request the page or the tool sends that `site.never` forbids is aborted and ends the call as a bug.

### Writes and `trigger`

A write Operation also gets `trigger(page)`: Playwright steps that drive the site's own UI up to the moment it sends this request. `check --writes` runs it, intercepts the request, compares its shape with `variables` and aborts it, so nothing is written. Use label and role locators taken from the page (`getByLabel`, `getByRole`), not CSS classes. A `trigger` that can't find its element is Drift, and the Fingerprint names the locator it waited for.

```ts
// From captures/note-add/addNote.shape.json (the user's one real write).
export default defineOperation({
  name: "addNote",
  effect: "write",
  graphql: `mutation addNote($accountId: ID!, $text: String!) { addNote(accountId: $accountId, text: $text) { id } }`,
  variables: z.object({ accountId: z.string().min(1), text: z.string().min(1).max(500) }),
  response: z.object({ data: z.object({ addNote: z.object({ id: z.string() }) }) }),
  needs: { accountId: { from: "getAccount", pick: (r) => r.data.getAccount.id } },
  trigger: async (page) => {
    await page.goto("/"); // starts on about:blank
    await page.getByLabel("Ny note").fill("check");
    await page.getByRole("button", { name: "Tilføj note" }).click();
  },
});
```

## Commands

One file per Task: `cli/src/commands/<noun>-<verb>.ts`, `export default defineCommand({...})`.

- `name` is `<noun> <verb>` in English and matches the file name. `summary` becomes the command's row in SKILL.md; `regen.ts` marks writes (`**Write.**`) and adds "Dry run unless `--confirm`" itself, so don't say either in `summary`.
- `args` is a `z.object`: camelCase keys, kebab-case flags (`invoiceId` is `--invoice-id`), booleans are presence flags. Add `.describe("…")` to each flag; `help` prints it.
- `uses` lists every Operation `run` calls.
- `output` is a Zod schema of what `run` returns, written from the confirmed card, with the card's nullability: `.nullable()` where the card says `|null`, and `.min(1)` (a string or an array) or `.positive()` (a number) where it says a value cannot be empty. The runtime checks the result against it before printing, on the CLI and over MCP, and a mismatch is `output` Drift. It is what catches a field that disappeared and now prints `null`, `0` or `[]` through a fallback in `run`. The result still prints as `run` returned it, so `output` may leave out keys the command prints. Take nothing that changes the value (`transform`, `pipe`, `z.preprocess`, `z.coerce`, `default`, `catch`, `.trim()`, `.toLowerCase()`) and no date or custom type: the schema describes what is printed, so conversions and fallbacks belong in `run()`. A command with such a schema fails with a message saying so, and `check` refuses it before any Operation runs. Name the shape, never a value (no `z.literal` of a site's data).
- `run(args, { call, callEach, session, account, note })` returns exactly the card's `output`: rename and reshape freely, and the CLI prints it as JSON. `session.ids` holds the chain-root ids, `account` the selected account, `note()` writes progress to stderr, `callEach` reads one Operation per item ([A detail call per result](#a-detail-call-per-result)).
- Call writes with `call` like reads. Without `--confirm`, `call` stops at the first write and the CLI prints the dry run, so build the write's full variables before calling it.
- **A value the user supplies that names something on the site** (an id, a number) must end with `inputFailure` (exit 2) when it names nothing, never with Drift (exit 3, "stop and file it"). Two ways:
  - **The site tells:** it answers a made-up id with its own status (404, 410) or a redirect to a fixed page on the origin (never `/` or a sign-in page) (a listing site sends a listing that does not exist to its list). Declare that as the lookup's `notFound` and end with `inputFailure` when `call` returns `null` (second example below). `check` still reports that answer as Drift on its own `needs` id, so an endpoint the site removed (which also answers 404) is still caught by the daily check, though the command then says the item does not exist.
  - **A list holds every id** (an account's own invoices): check the value against the list Operation before the lookup, as `invoice show` below does, so a 404 stays Drift in the command too. Prefer this where such a list exists.
- **Filter flags:** an API can ignore one filter when another is given (an area beside a zip code) and still answer 200 with the same shape, so neither the Contract nor `check` sees it. Test each pair the command allows ([add-task.md](add-task.md#5-generate)), and refuse a pair the API ignores with `inputFailure`, said in the flags' `.describe()`.

```ts
import { z } from "zod";
import { defineCommand, inputFailure } from "../runtime/command";
import getInvoice from "../operations/getInvoice";
import listInvoices from "../operations/listInvoices";

export default defineCommand({
  name: "invoice show",
  summary: "One invoice with its lines",
  args: z.object({ id: z.string().min(1).describe("invoice id, as listed by `invoice list`") }),
  uses: [listInvoices, getInvoice],
  output: z.object({ id: z.string().min(1), due: z.string().nullable(), amountDKK: z.number().positive() }),
  run: async ({ id }, { call, session }) => {
    const { invoices } = await call(listInvoices, { accountId: session.ids.accountId });
    if (!invoices.some((i) => i.id === id)) inputFailure("No invoice with that --id: run `invoice list` to see the ids.");
    const invoice = await call(getInvoice, { id });
    return { id: invoice.id, due: invoice.dueDate, amountDKK: invoice.amountDKK };
  },
});
```

A lookup whose `notFound` says an id names nothing:

```ts
// cli/src/operations/getListing.ts
import { z } from "zod";
import { defineOperation, pickFrom } from "../runtime/operation";
import searchListings from "./searchListings";

export default defineOperation({
  name: "GET /listing/:id",
  effect: "read",
  rest: { method: "GET", path: "/listing/:id" },
  html: { fields: { title: "h1.title", price: ".price" } },
  notFound: { redirectTo: "/listings" },
  variables: z.object({ id: z.string().min(1) }),
  response: z.object({ title: z.string().min(1), price: z.string().nullable() }),
  needs: { id: pickFrom(searchListings, (r) => r.results[0]?.id) },
});

// cli/src/commands/listing-show.ts, its `run`:
//   run: async ({ id }, { call }) => {
//     const listing = await call(getListing, { id });
//     if (!listing) inputFailure("No listing with that --id: run `listing search` to find one.");
//     return { id, title: listing.title, price: listing.price };
//   },
```

### A detail call per result

- A command that reads a detail Operation once per search result (a field the list lacks) calls `callEach(op, varsList)`, never its own loop or `Promise.all` over `call`.
- It sends at most 3 at once (the first one alone) and returns `[{ vars, result }]` in the order of `varsList`.
- At most `CALL_EACH_MAX` (50) items: give the command a `--limit` with a small default (the site's page size or less) and `.max(CALL_EACH_MAX)`, and pass only that many; more is a bug.
- Reads sent as requests only (REST, GraphQL, HTML): no write, no WebMCP Operation.
- An item gone between the search and its detail call (sold, deleted) is skipped when the detail Operation declares how the site says so (`notFound`); without it, that answer is Drift and ends the command.
- A 429 pauses every call once for its `Retry-After` (60 s at most); a 429 after that wait ends the run with exit 5 and `blocked: "rate-limit"`.
- When a sign-in wall or that rate limit stops it after at least one item, it returns what it got, and the CLI adds `partial: { reason: "sign-in-wall" | "rate-limit" }` to the command's output (after the `output` check, so `output` need not name it) and says so on stderr. So a command that uses `callEach` returns an object, never a list, with no `partial` key of its own. Anything else (a bot block, Drift, a lost session, nothing gathered) fails the command as `call` would. A command never catches a failure to go on (it has no import for one): this is the only way to return less than all.

```ts
// cli/src/commands/listing-search.ts
import { z } from "zod";
import { CALL_EACH_MAX, defineCommand } from "../runtime/command";
import getListing from "../operations/getListing";
import searchListings from "../operations/searchListings";

export default defineCommand({
  name: "listing search",
  summary: "Listings that match a text, each with its price",
  args: z.object({
    query: z.string().min(1).describe("text to search for"),
    limit: z.number().int().min(1).max(CALL_EACH_MAX).default(10).describe("how many listings to read"),
  }),
  uses: [searchListings, getListing],
  output: z.object({ listings: z.array(z.object({ id: z.string().min(1), title: z.string().min(1), price: z.string().nullable() })) }),
  run: async ({ query, limit }, { call, callEach }) => {
    const { results } = await call(searchListings, { query });
    const details = await callEach(getListing, results.slice(0, limit).map((r) => ({ id: r.id })));
    return { listings: details.map(({ vars, result }) => ({ id: vars.id, title: result.title, price: result.price })) };
  },
});
```

**Shared code between commands or Operations** (an output mapper, a URL builder, an HTML `fields` map or a response schema two Operations share) goes in `cli/src/lib/<name>.ts`, never in `operations/` (`regen.ts` refuses a file there that is no Operation) or `commands/`: `regen.ts` registers only `commands/` files whose default export is a command, and warns about any other file there, and about a command file not named `<noun>-<verb>.ts` after its command (`warnings` in its JSON).

```ts
// cli/src/lib/deals.ts, imported by commands/deal-search.ts as `import { toDeal } from "../lib/deals";`
export const toDeal = (d: { id: string; name: string }) => ({ id: d.id, name: d.name, url: `https://shop.example/deal/${d.id}` });
```

## site.ts

`add-skill.ts` writes `plugin`, `skill`, `repo`, `version`, `generatedWith` (the generator version whose Starter code it copied), `origin`, `site` (the site the user knows: `--site`, else the origin; keep it), `auth` and `dailyCheck` (the maintainer's answer to the daily-check question; the CLI never reads it, but the daily drift check does: keep the line as it is when you rewrite site.ts); `regen.ts` sets `needsChrome`. Write the rest from the Capture.

| Hook | When | Returns |
|---|---|---|
| `login` | `auth: "login"` | `{ startUrl, hosts, tokenRequest, sessionProbe?, paths?, signedOutSelector?, timeoutMs, postLogin, refresh? }` |
| `login.refresh.renew(ctx)` | the session expired (a 401/403, a login redirect, the `sessionProbe`), before Chrome is tried | `{ headers, refresh? }`, or `null` when the refresh token no longer works |
| `login.postLogin(ctx)` | after each login and refresh | the chain-root ids that `needs` reads with `from: "session"` |
| `bootstrap(ctx)` | `auth: "none"`, before the first call and after a 401/403 | `{ headers, ids? }`: what every call must send (a cookie, a CSRF token) |
| `bootstrapNeedsChrome` | `auth: "none"`, `bootstrap` calls `ctx.pageRequest` (below) | `true`; `regen` then sets `needsChrome` |
| `accounts(ctx)` | one login holds several accounts | `[{ id, label }]`; with more than one, commands need `--account` |
| `readOnlyRequests` | the pages send non-GET requests that change no data (token refresh (on the CLI's own profile, `check --writes` aborts a refresh grant to `login.refresh.from` anyway), post-login, analytics the page waits for) | a list of URL path substrings or RegExps (a RegExp is tested against the whole URL) |
| `headers` | the site refuses plain fetch for want of headers its own pages send (`origin`, `referer`, `sec-fetch-*`, `x-requested-with`, client hints, headers that name the frontend app such as `apollographql-client-name`, which the Capture's hints list; [fix.md](fix.md#2c-a-bot-block)) | a map of header names to values, sent with every request to the origin under the session's and the Operation's own; never `cookie` or `authorization`. Also: `accept-language` pinned to the language of the site's content (`"accept-language": "da-DK,da;q=0.9"`) when the site answers in the visitor's language ([add-skill.md](add-skill.md#4-fill-in-sitets)), so the CLI reads what the Capture saw whatever the locale of the machine that runs it; and a `user-agent` of the plugin's own, when it sends one instead of the user's Chrome's. They go to the origin only (and to an Operation's `rest.host` only those `rest.sends.siteHeaders` names): a hook's `ctx.fetch` to another host gets none of them, so pass them there yourself (`ctx.fetch(url, { headers: { "user-agent": UA } })`) |
| `signInWall` | `auth: "none"`, a public site that shows a busy signed-out visitor its sign-in page instead of the content (Facebook) | `{ paths?, selector? }`: its sign-in paths (as `login.paths`) and/or a selector only that page has; such an answer exits 5 with `blocked: "sign-in-wall"`, not Drift |
| `redirectHosts` | a read the site redirects to one of its own other domains (an item served on its country domain), which is Drift without it | a RegExp matched against the whole host name of the redirect's target |
| `never` | always: what the maintainer decided the plugin must never do (place an order, pay, delete the account) | a list of `{ method?, host?, path, except?, why }` or `{ graphql, why }` |

`ctx` is `{ fetch, cookies, origin, headers, ids, refresh, decodeJwt, call }`: `headers` holds the captured `authorization` and `cookie`, `ids` what `postLogin` returned, `cookies()` the cookies the site set (below), `refresh` what `login.refresh.keep` kept, and `call` performs an Operation like a command does. `bootstrap`'s `ctx` also has `pageRequest(url, match)` (below).

- `startUrl`: the page that leads into the site's login. `hosts`: every host the login flow passes through (host names, no port); a redirect to one means logged out. A write redirected to one is not sent again: it exits 4 (`session`) at once, with the same `next` as a write that gets the site's own sign-in page (`paths` below; in remote mode its second half names the Owner's new Session instead of `login`). Such a write (on a login host or the site's own sign-in page) still makes the CLI renew the sign-in, without sending the write again: with `refresh` when this run has not renewed yet, else (no `refresh`, or the renewal does not succeed) with the headless refresh from the profile, never a Chrome window (remote mode has no Chrome, so only `refresh` there). Once that succeeds `next` says to run the write again, only if it did not take effect, and to run `login` first only if it ends this way again. When this run already signed in, or neither succeeds, `next` names `login` (in remote mode, the Owner's new Session). When renewing itself fails as a bug (its request is one `site.never` forbids), the run ends as that bug, still saying the write may have taken effect.
- `tokenRequest`: a substring or RegExp of a request with an `authorization` header that **every** load of the start page sends, even when already signed in: frontends often cache their token, so a token or post-login call seen in the first Capture may never come again. Compare two Captures of the same page and pick one that is in both (usually the API or GraphQL endpoint). Of those, match the **first** one the page sends with an `authorization` header: `login` waits for the first request it matches, and a call sent only after the page's data loads (`/api/me`) never comes when that data call fails, so `login` could not save a session during an auth Drift. A Capture's `hints` name that first request when `tokenRequest` misses it ([add-skill.md](add-skill.md#4-fill-in-sitets)). For cookie-only sites, a path that only answers 2xx when logged in.
- `sessionProbe`: only for a site that serves a signed-out request as an anonymous user (200 with empty results, or 404) instead of refusing it with 401, 403 or a redirect to a login host. The CLI recognises an expired sign-in only by such a refusal, so on that site an expired sign-in reaches the user as an empty list, "no such item" (exit 2) or false Drift (exit 3). Set it to the path (starting with `/`, on the origin) of a GET that answers 2xx only while signed in: a "who am I" call the frontend makes, such as `/api/me` (or the `tokenRequest`, when that is such a GET). The CLI sends it once per run before the first Operation, with the session's headers, and signs in again (or exits 4) when it answers anything but 2xx; a 5xx, a 429 or a failed connection is ignored. How to tell and pick one: [add-skill.md](add-skill.md#4-fill-in-sitets).
- `paths`: only for a site that answers an expired sign-in with a redirect to **its own host** (`302 Location: /login`), which no entry of `hosts` names. Without it the CLI follows the redirect to the 200 sign-in form and reports false Drift (`html:<list>:no_match`, `zod`) instead of signing in again. List the pathname of that sign-in page (`["/login"]`, each starting with a single `/`): a redirect to exactly that path (a trailing slash, a query and a fragment ignored; `/login` is not `/login-help`) counts as signed out, and so does a `sessionProbe` redirected there. The redirect's host must be the origin's own, exactly (scheme, host and port: `www.x` is not `x`); a sign-in page on any other host belongs in `hosts`, never in `paths`. A read (GET or HEAD) that is redirected through a `paths` page and forwarded on to the page it asked for (a valid session passing through) is a normal answer; it is signed out only when its chain ends on a `paths` page. A write stops at its first hop onto one.
  - **A write that gets the sign-in page** (a redirect to a `paths` entry, or a `signedOutSelector` match) is never sent again, on any send: it exits 4 (`session`) at once, and its `next` tells the agent: "the write may already have taken effect and was not sent again; ask the user to check on the site; do not run it again until they confirm it did not take effect; if it did not, run it again" (when the CLI renewed the sign-in there, as `hosts` above says; otherwise it says to run `<skill> login` first, an MCP client: call the login tool). Never rerun such a write on your own after exit 4: check first. Leave it out when the site refuses with 401, 403 or a redirect to a host in `hosts`.
- `signedOutSelector`: only for a site that answers an expired sign-in with 200 and its **sign-in form in place**, no redirect (an HTML Operation then reads `html:<list>:no_match`). A CSS selector of an element only that page has (`form#login`, `input[name=password]`); on an HTML answer, before `html.fields`, a match means signed out, and a `sessionProbe` that answers HTML is checked the same way. It is never checked on a JSON answer. Pick one the signed-in pages never contain. If the CLI is still signed out after its one sign-in, it exits 4 (`session`), not Drift. A write that gets the sign-in page (either field) is not sent again: it exits 4 at once, saying it may have taken effect.
- `refresh`: set it when the site's sign-in hands out a refresh token. Then an expired session is renewed with plain `fetch` in a second, with no Chrome, also on a remote server, where nothing else can renew it.
  - **When:** a login-flow call in the Capture (`loginFlow: true`, usually `POST /oauth/token` or `.../token/refresh`) answers with a `refresh_token` field, or sets a cookie named like one.
  - **`from`:** that call's path (substring or RegExp). Leave it out when the refresh token is a cookie: the session's cookie header already carries it.
  - **`keep`:** picks what renewing needs from that request's body and its answer (each parsed: JSON, a form as an object). Usually that is the refresh token and the client id the frontend sent. Parse with Zod, so a changed shape keeps nothing instead of the wrong thing.
  - **`renew`:** sends the same call, with the content-type the Capture's request used, using `ctx.fetch` and `ctx.refresh`, as the frontend would when its token runs out. The grant is `grant_type: "refresh_token"`, the OAuth standard; the Capture shows only that the field is a string. It returns every header to send from now on (`{ ...ctx.headers, authorization: ... }`) and the new refresh record when the answer carries a new refresh token (most sites rotate it).
    - **`null`** only when the site refuses the refresh token (usually 400 or 401): the CLI drops it and signs in with Chrome.
    - **Throw** on anything else (a 5xx, an answer that does not parse). The CLI then signs in with Chrome. It drops the refresh token, since the site may have rotated it, unless the request never left (connection refused, DNS): such a request is tried again and the token kept. Pass `ctx.fetch` the init you need; the CLI adds the signal that cancels a renew after 30 s. A 429 or a bot wall never reaches renew's code: `ctx.fetch` and `ctx.call` throw it as a block, and the CLI keeps the refresh token and signs in with Chrome, also when renew catches that block and then returns `null` or throws.
  - **The frontend's copy:** the site's own pages may hold the same refresh token. On the CLI's own profile, `check --writes` aborts a page's refresh grant to `from` (`grant_type: "refresh_token"`, or a field named like a refresh token) whatever `readOnlyRequests` lists, and ends as `session` when its trigger then sent no write; seeded from the Capture's profile (`login --from-profile`) it passes as before. A sign-in whose page sends a refresh grant never keeps the old record, whatever the answer, and keeps a new one only when every such grant was answered within 5 s.
  - **Check it** once the first Contract exists: `login --from-profile`, then `session.json` must list the record's keys (`bun -e 'console.log(Object.keys(JSON.parse(await Bun.file("<stateDir>/session.json").text()).refresh ?? {}))'`). Set the `authorization` header in `session.json` to a made-up token, then `SITE_CLI_NONINTERACTIVE=1 bun src/main.ts check` must exit 0, and its stderr must say "renewing the sign-in" and nothing about signing in again from a Chrome profile. That line is the proof: a broken `renew` falls back to a silent headless sign-in, which also exits 0.

  ```ts
  // The sign-in POSTs { client_id } to /oauth/token, whose answer carries refresh_token (rotated on use).
  refresh: {
    from: "/oauth/token",
    keep: ({ request, response }) => ({
      clientId: z.object({ client_id: z.string() }).parse(request).client_id,
      refreshToken: z.object({ refresh_token: z.string() }).parse(response).refresh_token,
    }),
    renew: async (ctx) => {
      const res = await ctx.fetch(`${ctx.origin}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: ctx.refresh.refreshToken ?? "", client_id: ctx.refresh.clientId ?? "" }).toString(),
      });
      if (res.status === 400 || res.status === 401) return null; // the refresh token is spent or revoked
      if (!res.ok) throw new Error(`token endpoint answered HTTP ${res.status}`); // Chrome next; the record is dropped (the site may have rotated it)
      // refresh_token is optional: a site that does not rotate leaves it out, and the old one stays.
      const t = z.object({ access_token: z.string(), refresh_token: z.string().optional() }).parse(await res.json());
      return {
        headers: { ...ctx.headers, authorization: `Bearer ${t.access_token}` },
        ...(t.refresh_token && { refresh: { ...ctx.refresh, refreshToken: t.refresh_token } }),
      };
    },
  },
  ```
- `postLogin` returns ids and nothing else. Which JWT claims it needs is in the Capture: `request.bearerClaims` in a shape file lists the bearer's claim names and types (never values; a claim whose name is itself a value, such as an email, shows as `:id`). A post-login response often carries names, national ids, addresses, emails and phone numbers: parse the one field you need with Zod and drop the rest.
- `bootstrap` calls the site with `ctx.fetch` and reads the cookie it needs with `ctx.cookies()` (the example below), which works with either transport. Which cookie it needs is in the Capture: `responses[].setCookies` names the cookies a response set (the front page, usually), and the API shapes list the request headers that carry it back (`cookie`, `x-csrf-token`). A site that needs a real browser or a solved challenge to answer is behind a bot wall: see `transport` below.
  - **From the site's page in Chrome:** when what the calls need appears only in a request the page's own scripts send (not in the page's source or a script it serves, not in a cookie), call `ctx.pageRequest(<the page's URL>, <a substring or RegExp of that request's URL>)` and set `bootstrapNeedsChrome: true`. It opens the page in a headless Chrome kept in memory and returns the first matching request's `{ url, headers, body? }` (never a page load, so the page's own URL may contain the match). Nothing is clicked or typed, and it gives up 30 s after the page loaded, so a page that sends the request only after a click or typing is out of its reach. A request of the page that `site.never` forbids is aborted and fails the bootstrap (exit 1, `bug`): pick a page that sends none. Without `bootstrapNeedsChrome` it is refused (exit 1, `bug`), so that `regen`, `install.sh`, `doctor` and remote mode know the skill needs Chrome. `transport: "browser"` does not help here: its tab opens on the origin. The usual case: [API on another host](#api-on-another-host).
- `transport: "browser"`: leave it out unless the site refuses plain `fetch` where Chrome gets through. It sends every request from a Chrome tab open on the origin, with Chrome's own TLS, headers and cookies (also the ones its scripts set). Contracts, `check` and Drift work as before. The cost is that Chrome starts on every run (seconds), and remote mode then needs Chrome in its image.
  - **Before this:** plain fetch already sends your Chrome's user-agent and an `accept-language`, and `headers` in `site.ts` adds the rest of what the page's requests carry (`origin`, `referer`, `sec-fetch-*`, `x-requested-with`, client hints) to every request to the origin; a Contract's or session's own header wins. Try those first ([fix.md](fix.md#2c-a-bot-block)). Never put `cookie` or `authorization` there: the session holds them. Under `transport: "browser"` Chrome sets `user-agent`, `origin`, `referer` and `sec-*` itself, so those entries do nothing there.
  - **When:** a call answers in the Capture but, sent by the CLI, is refused as automated traffic. The CLI names a wall it recognises: exit 5 with `blocked` in the envelope (`"cloudflare"`, `"datadome"` …). A wall it does not recognise still shows as a 403 (exit 3, `auth` Fingerprint) or an HTML page where the Contract expects JSON (exit 3, `zod` Fingerprint with an empty path). The same `curl` as in [add-skill.md](add-skill.md#4-fill-in-sitets) step 4 shows either: a 403, or an HTML challenge page ("checking your browser", "just a moment").
  - **Then:** set `transport: "browser"` and run `check` again; it must exit 0.
  - **Still refused:** add `browserWindow: true`, for a site that refuses headless Chrome (a window then opens on every run, and `check --writes` runs its triggers in one too).
  - **Still refused after that:** only a captcha a person must solve is out of scope; a request the page signs one by one may sometimes be ported, case by case. Tell the user which.
- `signInWall`: only for `auth: "none"`, and only for a site that answers a signed-out visitor with its sign-in page now and then, not always: when its address has asked much lately (Facebook does, whatever the browser looks like). Without it that page is Drift (a redirect off the Contract's path, or an HTML Operation reading `no_match`) or a wrong input error. Read both shapes from a `curl` of a page that answered with data, repeated until the wall shows: a `302` to a path on the origin (`paths: ["/login"]`), or a `200` HTML page holding the sign-in form (`selector`, from its form tags only, as for `login.signedOutSelector` in [add-skill.md](add-skill.md#4-fill-in-sitets) step 4), one the content pages never contain. Such an answer exits 5 with `blocked: "sign-in-wall"`; the agent is told to stop and try again in a few hours, so a scheduled caller should read it as a passing failure. A site that always wants a sign-in is `auth: "login"`.
- `redirectHosts`: only for a site that answers a read with a redirect to another of its own hosts (`www.example.com/item/1` → `301` → `www.example.dk/item/1`, an item served on its country domain). Any other redirect off the origin is Drift (exit 3, an `http` Fingerprint with the 3xx status). A RegExp of those host names (`/www\.example\.(com|dk|se)/`), read from a `curl -s -o /dev/null -w '%{http_code} %{redirect_url}'` of the Contract's URL for items from more than one country. It is matched against the **whole** host name, as if written `^(?:…)$`: `/example\.dk/` matches `example.dk` only, never `www.example.dk` or `example.dk.elsewhere.test`. Only a read (GET or HEAD) to an `https` host follows such a redirect; a write, an `http` target and every other host stay Drift. `never` applies there as on the origin, and the hop goes without the session's `authorization`, and without its cookie when the host is off the origin's domain (as `fetch` drops them); every other header the request carries goes along, so list only the site's own hosts. Under `transport: "browser"` the hop goes from a tab Chrome opens on that host (its front page loaded first, as the origin's), so the host needs no CORS headers and its own bot wall sees Chrome.
- `readOnlyRequests`: while `check --writes` runs a `trigger`, GET requests pass, and so do non-GET requests to a login host, to `tokenRequest` (login skills), to a declared read Operation and to a `readOnlyRequests` entry. Every other non-GET request is aborted, so an undeclared write never reaches the site. A declared write Operation is aborted even when one of these rules matches its URL. A GraphQL request (a POST to `graphqlPath`, or a GraphQL document sent anywhere) is decided by its documents alone, never by `tokenRequest` or `readOnlyRequests`: it passes only when every document runs a query (the definition its `operationName` selects, else its only one; a fragment first does not hide a mutation) or is named as a declared read Operation. A persisted query sent as a hash only passes when its `operationName` is a declared read, so declare the page's persisted reads as Operations. List a request here only when it changes no data; when a page waits for an aborted POST, its `trigger` times out and `check` reports trigger Drift. Capture's `loginFlow: true` calls usually belong here or in `postLogin`.
- `never`: the requests the CLI must never send, whatever a later Task needs. `add-skill` asks the maintainer for them ([add-skill.md](add-skill.md) step 1). An `--confirm` guards one call; this list guards the plugin.
  - **Entries:** `path` is a glob over the URL path, with no `?` or `#` (the query string is never matched). `*` spans any run of characters, `/` included; a whole segment written `:name` matches exactly one segment, so `/1/indexes/:index` covers `/1/indexes/items` but not `/1/indexes/items/queries`. Matching ignores case and a trailing slash. `host` is optional: a bare host name (`search.example.com`: no scheme, port or path), matched case-insensitively. **An entry without `host` applies on every host** the CLI and its Chrome windows reach: the origin, an API or search host, and in `transport: "browser"`'s tab and the sign-in window a third party's too (a `POST /api/*` entry also aborts a bot challenge's `POST /api/v1`). Give an entry the host it is meant for when its path means something else, or nothing, on another host. `except` is optional: paths (each starting with `/`, the same glob, no `?` or `#`) the entry lets through, for a broad entry beside a read the skill needs (`{ method: "POST", path: "/*", except: ["/api/search"], why: … }`); a path it covers passes this entry only. `host` and `except` go only with a `path`. `method` is optional: leave it out to forbid every method, page loads included. `graphql` is an operation name: it matches the `operationName`, every definition's name and every mutation's root field (case-insensitive, so `PlaceOrder` also covers `mutation Checkout { placeOrder { id } }`), in a batch, a multipart upload or a GET's query string too. `why` names the action and the reason, in one line, because it is what the user reads: `"Placing an order: the user always pays"`. `regen` adds "The CLI never sends `<request>`." after it, so leave that out of `why`. Say that the user does it on the site only where they can (`"Placing an order: the user does it on the site"`), never for a request nobody sends by hand (a write to the site's search index, an API-key or tracking call). Entries whose `why` is the same, word for word, share one line naming every request (`POST /*`, `PUT /*` and `DELETE /*` for "Writing to the site in any way"), so give the entries of one rule the same `why`.
  - **What it cannot say:** an action that only a query string or a body field tells apart (`POST /api/cart?step=place`, or `{ action: "checkout" }` in a body) has no entry of its own. Forbid the whole path only when every request to it is one the plugin must never send; otherwise tell the maintainer the site's API does not allow the rule.
  - **Where the paths come from:** the requests the Capture aborted or recorded (a read Capture lists every write it aborted). Write the entry for what the site really sends, broad enough to cover its variants (`/api/order/place*`, `/checkout/*`), and add the GraphQL name too when the site sends one.
  - **What enforces it:**
    - `regen` refuses an Operation that matches (on its `rest.host` when it names one), naming the entry, and writes nothing.
    - The CLI refuses a matching request before it leaves (exit 1, `bug`, with its own `next`). That covers a command's `call` before any dry run, a redirect, and the `ctx.fetch` that `postLogin`, `bootstrap`, `accounts` and `refresh.renew` get.
    - The sign-in window `login` opens (with `--from-profile` too, and the headless sign-in that renews a session) aborts a matching request, a redirect hop included, and names it once on stderr (`the sign-in window sent a request site.never forbids (<METHOD> <host><path>, <entry>: <why>); it was aborted and the sign-in goes on. If the sign-in stalls, the host may be a sign-in provider: add it to login.hosts.`). The sign-in goes on: the user signs in by hand, and the page may work without it. It applies to every host but a login host (`login.hosts`): a sign-in provider's own request on a login host goes through, so a broad rule such as `POST /*/password*` cannot stall the sign-in there; list the provider's host in `login.hosts` when the rule would match its steps. An aborted request never signs in. When the sign-in then ends without a session and one of its aborted requests would have ended it (`login.tokenRequest` matches it and it carries an `authorization` header) or is `login.refresh.from`'s refresh grant, `login` fails with `site.never forbids <METHOD> <host><path> (<entry>: <why>), which login.tokenRequest needs: narrow the never rule.` (the headless sign-in that renews a session prints it on stderr and exits 4): narrow the rule so it leaves that request out. An aborted refresh grant is no exchange. A rule that only shares the token request's text (a GraphQL mutation on the same `/graphql`) does not stop a sign-in that goes on to send the token request.
    - `check` refuses a registry that holds one. `check --writes` aborts a trigger request that matches, even a GET or a `readOnlyRequests` entry, and lists it in `warnings`. A write that was then never sent is trigger Drift as before (the site may have changed), with the rules the page hit in its diff (`site_never`).
    - A command or hook that catches the refusal (a fallback) still fails with it, so no Task quietly does less than it says.
    - The plugin's `tests/never-sent.test.ts` scans the registry and the string literals of `operations/`, `commands/`, `lib/` and `site.ts` (its hooks and the requests it sends, such as `sessionProbe`; not `never`, `graphqlPath`, the sign-in `paths`, or for `auth: "none"` the `login` block), so CI fails on a match: a literal request path (or a URL or template with its origin taken off) the glob covers, sent with the rule's method (the quoted method written next to it, else GET), or the GraphQL name after `mutation`/`query` or as an `operationName` value. Comments, regexes and other text are not read. So `{ path: "/*", why: … }` passes in an `auth: "none"` skill that sends the site nothing (no Operations), and fails as soon as an Operation or a literal path appears.
  - **Shown to agents:** `regen` writes one line per `why` under the skill's `## When NOT to use` (entries with the same `why` share it), and `help` and the MCP server's instructions list them the same way. Each request is named as `regen`, `check` and the refusal name it: `POST /* except /api/search`, `POST /1/indexes/:index on search.example.com`.

  ```ts
  never: [
    { method: "POST", path: "/api/order/place*", why: "Placing an order: the user always pays" },
    { path: "/api/account/*/delete", why: "Deleting the account" },
    { graphql: "SetDeliveryAddress", why: "Changing the delivery address" },
    { method: "POST", path: "/*", except: ["/api/search"], why: "Writing to the site in any way: the skill only reads" },
    { method: "POST", host: "search.example.com", path: "/1/indexes/:index", why: "Adding to the site's search index" },
  ],
  ```
- `accounts` labels are what the user recognises (a product name, the last digits of a number), never a full personal identifier. Only the ids are saved; labels are fetched again when the user must choose.

```ts
// auth "none": the front page sets a csrf_token cookie (setCookies in GET-root.shape.json), and
// every API call sends it back as the cookie and in x-csrf-token (the API shapes' request headers).
bootstrap: async (ctx) => {
  const res = await ctx.fetch(`${ctx.origin}/`, { redirect: "manual" });
  if (!res.ok) throw new Error(`front page answered HTTP ${res.status}`);
  const token = (await ctx.cookies()).csrf_token; // also under transport "browser", whose tab may have taken it
  if (!token) throw new Error("front page set no csrf_token cookie");
  return { headers: { cookie: `csrf_token=${token}`, "x-csrf-token": decodeURIComponent(token) } };
},
```

## Another host of the site's domain

The pages are on `www.<site>` and the frontend asks `api.<site>`. The Capture records those calls, their Operations stay in this skill, and `origin` stays the pages' host.

- **`rest.host`:** a host name such as `api.example.com`, without a scheme, port or path. It must be on the site's domain (the origin's host without `www.`, or a subdomain of it) and not the origin's own host; the CLI refuses any other at startup, and `regen` refuses it. `draft-contract` writes it when the shape's `host` differs from the origin's.
- **Headers:** the Session's other headers go there. Its cookie, its `authorization` and each of `site.headers` go only as `sends` says: `cookie: true` and `authorization: true` when the shape's `request.headers` has that name; `siteHeaders` lists the `site.headers` names the shape's request has with the same value (or with no value kept, `null`), never `origin`, `referer` or `sec-fetch-*`, which say which page sent the request. `draft-contract` writes `sends`, so don't add what the shape lacks.
- **`site.never`** applies there as on the origin. `regen`, `check` and `call` judge such an Operation by its `rest.host`: an entry with `host: "api.<site>"` refuses it and not the same path on the origin, and an entry without `host` refuses both by path.
- **`check --writes`** matches the write's request on that host, and under **`transport: "browser"`** it is fetched from the origin's tab, with the Session's cookies set for that host only with `sends.cookie` (a hook's own `ctx.fetch` there never sets them), else with none, as the page's own fetch sends it, so an API that allows any origin answers it.
- **Tests:** under `SITE_CLI_ORIGIN` the request stays on the test origin.
- **REST and HTML only:** GraphQL goes to `graphqlPath` on the origin.
- **An API on another domain** takes no `rest.host`: it is a CLI skill of its own ([below](#api-on-another-host)).

```ts
rest: { method: "GET", path: "/api/items/:id", host: "api.example.com", sends: { cookie: true, siteHeaders: ["x-requested-with"] } },
```

## API on another host

Some sites' pages hold no data: their frontend asks a hosted search or data service on another host, with a public client key the page's script holds. Plain fetch of the site's pages may even be refused while the service answers.

- **`origin`:** the service's host (`add-skill --origin https://<service host> --site https://<the site>`: the skill's SKILL.md and site.ts's `site` then name the site the user knows, not the service). The site itself appears only in `bootstrap`.
- **Capture:** `--url <the site's page that asks the service>`. A search sent as a POST is aborted in a read Task: add `--allow-read <its path>`. A one-digit version the service puts first in every path (`/1/indexes/…`) stays in the Operation's path; two or more digits there become `:id`.
- **`auth`:** `none`.
- **`bootstrap`:** gets the key. When the page's source, or a script it serves, holds it as it is sent, `ctx.fetch` that and read it. Otherwise `ctx.pageRequest` the page, with `bootstrapNeedsChrome: true`, and read the key where its request carries it: the query string or a header. Return it as the headers the service accepts (many take a key as a header as well as a query parameter).
- **A key that only works from the site's pages** (the service checks `origin` or `referer`): put those fixed values in `site.ts`'s `headers`, which go to the origin (the service) only.
- **Remote mode** then needs Chrome in its image; the Deploy skill says so.

```ts
// The events page asks the search service (the origin) with a key its script builds: no page text holds it.
bootstrapNeedsChrome: true,
bootstrap: async (ctx) => {
  const r = await ctx.pageRequest("https://www.site.example/events", "/1/indexes/");
  const key = new URL(r.url).searchParams.get("x-search-key") ?? r.headers["x-search-key"];
  if (!key) throw new Error("the events page's search request carries no x-search-key");
  return { headers: { "x-search-key": key } };
},
```
