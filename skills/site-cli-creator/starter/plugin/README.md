# __PLUGIN__

__DESCRIPTION__

A plugin for coding agents (Claude Code, Cursor, Codex, GitHub Copilot CLI). Each CLI skill in `skills/` wraps one site with a small compiled CLI that your agent runs for you. It notices when the site changes (Drift) and, once you agree, reports it here so it gets fixed.

#@standalone **Maintainer:** [@__MAINTAINER__](https://github.com/__MAINTAINER__). Generated with [site-cli-creator](https://github.com/hoaj/site-cli-creator).
#@shared **Maintainer:** [@__MAINTAINER__](https://github.com/__MAINTAINER__). Generated with [site-cli-creator](https://github.com/hoaj/site-cli-creator). It lives in `__PLUGIN_DIR__` of [`__REPO__`](https://github.com/__REPO__), alongside other plugins, and ships through that repo's `__MARKETPLACE__` marketplace.

## Requirements

#@standalone - `curl`, which macOS, Linux and Git Bash on Windows already have. The CLI binaries download over HTTPS from this repo's public releases, with no GitHub account.
#@shared - `curl`, which macOS, Linux and Git Bash on Windows already have. The CLI binaries download over HTTPS from the public `__PREFIX__v<version>` releases of [`__REPO__`](https://github.com/__REPO__), with no GitHub account.
- [GitHub CLI](https://cli.github.com), logged in (`gh auth login`), only to report a problem with the Feedback skill, or to install from [`__REPO__`](https://github.com/__REPO__) if it is private (then you also need read access).
- [Google Chrome](https://www.google.com/chrome/), for CLI skills that sign in to a site, have write commands, or send requests from or read the site's pages in Chrome. The skill tells you when it needs it.
- macOS (Apple silicon or Intel), Linux (x64 or arm64) or Windows x64. On Windows the install step runs in Git Bash.

## Install

#@standalone This repo is its own plugin marketplace, named `__MARKETPLACE__`: add the marketplace, then install the plugin from it.
#@shared Add the `__MARKETPLACE__` marketplace (the repo [`__REPO__`](https://github.com/__REPO__)), then install the plugin from it.

### Claude Code

```
/plugin marketplace add __REPO__
/plugin install __PLUGIN__@__MARKETPLACE__
```

### Cursor

Settings → Plugins → Add marketplace → `__REPO__`, then install **__PLUGIN__**.

#@standalone ### Codex
#@standalone
#@standalone ```
#@standalone codex plugin marketplace add __REPO__
#@standalone codex plugin install __PLUGIN__
#@standalone ```
#@standalone
### GitHub Copilot CLI

```
copilot plugin marketplace add __REPO__
copilot plugin install __PLUGIN__@__MARKETPLACE__
```

There is no setup step. The first time your agent uses a CLI skill, it runs that skill's `install.sh`, which downloads the binary matching the skill's version into the skill's `bin/` folder. Skills that need a login open Chrome once for you to sign in.

### Any MCP client (Claude Desktop, Cursor, …)

#@standalone Every CLI skill's binary is also an MCP server: `skills/<skill>/bin/<skill> mcp` serves the same Tasks as tools over stdio, with the same login, Drift checks and dry runs for writes. Clone this repo, get the binary once with `bash skills/<skill>/install.sh`, then add it to your client:
#@shared Every CLI skill's binary is also an MCP server: `skills/<skill>/bin/<skill> mcp` serves the same Tasks as tools over stdio, with the same login, Drift checks and dry runs for writes. Clone [`__REPO__`](https://github.com/__REPO__), get the binary once with `bash __PLUGIN_DIR__/skills/<skill>/install.sh`, then add it to your client:

```json
#@standalone { "mcpServers": { "<skill>": { "command": "/path/to/__PLUGIN__/skills/<skill>/bin/<skill>", "args": ["mcp"] } } }
#@shared { "mcpServers": { "<skill>": { "command": "/path/to/checkout/__PLUGIN_DIR__/skills/<skill>/bin/<skill>", "args": ["mcp"] } } }
```

#@standalone Claude Code: `claude mcp add <skill> -- /path/to/__PLUGIN__/skills/<skill>/bin/<skill> mcp` (the plugin above is the better fit there: it also brings the skills' guidance). Your session stays on your machine, in the same state dir the CLI uses.
#@shared Claude Code: `claude mcp add <skill> -- /path/to/checkout/__PLUGIN_DIR__/skills/<skill>/bin/<skill> mcp` (the plugin above is the better fit there: it also brings the skills' guidance). Your session stays on your machine, in the same state dir the CLI uses.

### Remote mode (claude.ai and the phone)

To use a CLI skill from claude.ai or your phone, it has to run on a server you control. Ask your agent to deploy it: the `__PLUGIN__-deploy` skill walks through Railway, one server per CLI skill. You choose an Owner password that signs your clients in (the skill can generate one), give the server your Session on its Setup page (`/setup`), and add the server's `/mcp` address as a custom connector. It is for your own account only. A connector added in claude.ai also shows up in Claude Code; if you run the CLI skill's local `mcp` there too, turn the claude.ai one off with `/mcp`, or all claude.ai connectors with `"disableClaudeAiConnectors": true` in `~/.claude/settings.json`.

## Update

Update the plugin in your agent's plugin manager (Claude Code: `/plugin update __PLUGIN__`). A new version lands in a new folder, so the agent downloads the matching binary on first use. Right after a release, the binary can take a few minutes to build; `install.sh` says so when it is not there yet.

## Report a problem

#@standalone Ask your agent to "report this". The `__PLUGIN__-feedback` skill drafts a GitHub issue on `__REPO__` from the CLI's error output (shapes and type names, never your data), shows it to you, and files it only when you say yes. It also files requests for things the plugin cannot do yet.
#@shared Ask your agent to "report this". The `__PLUGIN__-feedback` skill drafts a GitHub issue on `__REPO__`, labelled `__PLUGIN__`, from the CLI's error output (shapes and type names, never your data), shows it to you, and files it only when you say yes. It also files requests for things the plugin cannot do yet.

To check whether the site changed or the problem is on your side, ask your agent to run the skill's `check` command.

## Maintaining

#@standalone Changes are made with the site-cli-creator generator (`add-skill`, `add-task`, `fix`). Every change to what is released bumps the version (`bun run bump <patch|minor|major>`); merging it to `main` builds and publishes the release.
#@standalone
#@standalone ### Daily drift check
#@standalone
#@standalone `.github/workflows/drift-check.yml` runs every CLI skill's read-only `check` against its site each morning (and on demand: `gh workflow run drift-check.yml`), with the released binary. Drift opens an issue titled with its Fingerprint and labelled `drift`, the same issue a user's report would file, for `fix`; a failing check opens a `bug`, and an expired CI session a `ci-session` issue.
#@standalone
#@standalone Every CLI skill is in it unless its `site.ts` says `dailyCheck: false` (the answer you gave when it was added; change it there and bump to change it). A skill with a login is checked only with a CI session stored as the secret `SESSION_<PLUGIN>_<SKILL>` (upper case, `-` as `_`), which `drift-check.yml` passes to the check by name (`add-skill` writes the line; a login skill without one turns the run red); until then it is skipped with a notice. Make it with a sign-in of its own, never a copy of your own `session.json` (the two would share a refresh token, and whichever renews first spends the other's):
#@standalone
#@standalone ```sh
#@standalone (cd skills/<skill> && export SITE_CLI_HOME="$(mktemp -d)" && bin/<skill> login && gh secret set SESSION_<PLUGIN>_<SKILL> --repo __REPO__ < "$SITE_CLI_HOME/session.json"; rm -rf "$SITE_CLI_HOME")
#@standalone ```
#@standalone
#@standalone A site whose sign-in lasts only hours, or that rotates its refresh token on every renewal, needs this again when the check opens a `ci-session` issue.
#@standalone
#@standalone A CI login with several accounts is checked for the one in the secret `ACCOUNT_<PLUGIN>_<SKILL>` (an id as `--account` takes it); without it, `check` stops at the account choice and the run opens a `check: … (input)` issue.
#@standalone
#@standalone A site that refuses the runner's address (a datacenter's) can still be checked through a proxy of your own: store it as the secret `SITE_CLI_PROXY` (`gh secret set SITE_CLI_PROXY --repo __REPO__`, which asks for the value: a comma-separated list of `http://user:password@host:port`, `https://…` or `socks5://…`, one picked per run), which `drift-check.yml` passes to every skill's check. Unset, the check uses the runner's own address. The CLI names only the proxy's host:port, never its sign-in.
#@standalone
#@standalone A site that shows signed-out visitors its sign-in page now and then (`signInWall` in `site.ts`) is only in the run's summary on such a day; when the check has seen that page on every run for a day, it opens a `check: … (sign-in-wall)` issue: the site may now want a sign-in for that content. A site whose Imunify360 refuses the runner's address is handled the same way, but opens its `check: … (blocked)` issue only after three days. So is a site with no sign-in that answers some of the check's calls with a bare 403 (no bot protection's page), which `check` reports as Drift: from the runner that is as often a block of its address, so the check keeps it to the run's summary, and after three days opens it as that Drift, with a note that it may be the runner's address. Run `check` from your own machine: when it fails there too, it is Drift, for site-cli-creator's `fix` mode; when it passes, it is the runner's address (a proxy, above). A run without the cache (GitHub evicted it) opens such a 403 as Drift at once.
#@standalone
#@standalone A run that could not check a skill at all (no released binary to install, a crash) is red, so GitHub tells you. GitHub turns a scheduled workflow off after 60 days with no activity in the repo; turn it back on with `gh workflow enable drift-check.yml --repo __REPO__`.
#@shared Changes are made with the site-cli-creator generator (`add-skill`, `add-task`, `fix`), with `__PLUGIN_DIR__` as the plugin root and `__REPO__` as its repo. Every change to what is released bumps the version (`cd __PLUGIN_DIR__ && bun run bump <patch|minor|major>`); merging it to `main` builds and publishes the release `__PREFIX__vX.Y.Z` (`.github/workflows/__PREFIX__release.yml`). CI for the plugin is `.github/workflows/__PREFIX__ci.yml`; both run only when `__PLUGIN_DIR__/` changes.
#@shared
#@shared Issues for this plugin are the ones labelled `__PLUGIN__`: `gh issue list --repo __REPO__ --label __PLUGIN__`.
