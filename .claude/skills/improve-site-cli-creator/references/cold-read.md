# Cold read

One fresh subagent that did not see the failure follows the generator's docs on the fixture site. Its blindness is the point: it catches a fix that only reads well if you already know the problem.

Send it this brief, filled in, as one self-contained prompt. `<worktree>` is your worktree's absolute path; `<gen>` is `<worktree>/skills/site-cli-creator`. Drift switch names are the `DRIFTS` list in `<gen>/fixtures/site/server.ts` (`rename-field`, `type-change`, `remove-rest`, `graphql-validation`, `write-shape`, `ui-change`, `auth`, `server-error`, `rate-limit`, `input-rejected`, `input-rejected-fields`, `bot-wall`, `ua-wall`, `html-layout`, `sign-in-wall`, `page-wall`, `js-var-renamed`, `persisted-hash`, `webmcp-schema` at the time of writing).

```
You are a coding agent whose user asked: "Make me a plugin for the site at <fixture url>
with <my login | no login>. Tasks: see my subscriptions, see one invoice by id, list
invoices, add a note to my account."

Work in a fresh temp dir. Learn ONLY from <worktree>/skills/site-cli-creator/SKILL.md,
its reference/*.md, and each tool's --help. Do not read fixtures/expected/** or tests/**.
Start the fixture: bun <gen>/fixtures/site/server.ts --auth <login|none> --port <free port> (background;
kill it at the end). Read fixtures/site/** only to script the clicks during Captures
(--script, --headless), never to learn the API.

Follow mode `new` (new.ts with --skip-checks --no-labels, repo test-owner/fixture-plugin),
the Task loop for each Task, regen, check --writes. Then restart the fixture with --drift <switch> and follow reference/fix.md to repair it.

This round changed: <the fix, in one paragraph, and the docs/tool sections it touched>.
Original failure: <the step-1 capture: command, raw output, doc section followed>.

Answer one question: would a fresh agent following these docs now avoid that failure, and
does the whole flow still work? Return PASS, or FAIL with the one thing a fresh agent would
still get wrong (file + section + what happened). Kill every process you started.
```

For a PR that fixes several issues, list each change and each original failure. Pick the auth mode and drift switch closest to the reported failure; when the issues need different ones, dispatch one cold read per combination. For an expired session the site serves as anonymous instead of refusing, start the fixture with `--auth login --anonymous`. Four opt-in flags add patterns the default fixture lacks (the header comment of `server.ts` has the details): `--persisted apq|safelist` (the account page's frontend sends every GraphQL operation by its SHA-256 hash alone; `safelist` also refuses query text, and the `persisted-hash` drift changes every hash), `--client-header` (`/graphql` answers 403 with an empty body without the frontend's `apollographql-client-name`), `--next` (a public Next.js-style area: `/find/dk--aarhus` lists events near a place, each linking its group's `/<urlname>/events`; both pages carry `__NEXT_DATA__` and fetch `/_next/data/<build>/en-US/<path>.json`), and `--webmcp` (once the account page `/` has loaded, it registers two WebMCP tools with `document.modelContext.registerTool`, which run with the page's own session in both auth modes: `list_invoices`, a read that takes `{ limit? }` and returns `{ invoices, total }` as `GET /api/invoices` does, and `add_note`, a write annotated `consequentialHint` that takes `{ text }` and returns `{ id, text, createdAt }`; the `webmcp-schema` drift renames `add_note`'s input to `{ note }`). Name the pages and Tasks in the brief, not the pattern: for `--next`, Tasks such as "find events near Aarhus" and "list a group's events"; for `--webmcp`, the default brief's "list invoices" and "add a note to my account", with `webmcp-schema` as the drift. Tell it to use a fresh `--profile <temp dir>` for Captures, so it never touches the maintainer's `~/.site-cli-creator/profile`. A fix that touched only one Task's path may shorten the brief to that Task, but always keep `check --writes` at the end.
