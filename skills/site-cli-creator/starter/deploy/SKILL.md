---
name: __PLUGIN__-deploy
description: Deploys one of the __PLUGIN__ plugin's CLI skills as a remote MCP server on a host the user controls (Railway first), so claude.ai and the phone can use it, and walks the user through the Owner password, the Session upload and the connector. Use when the user wants __PLUGIN__ on claude.ai or on their phone, asks to deploy, host or put a __PLUGIN__ CLI skill online, or has trouble with its remote server, its Setup page or an expired Session there. Not for using __PLUGIN__ on the user's own computer (that is the CLI skill itself, or its local `mcp`), for anyone else's account, or for hosting it for other people.
---
<!-- version: 0.1.0 -->

# __PLUGIN__ deploy

Runs one of this plugin's CLI skills in remote mode (`<skill> mcp --http`) on a host the Owner controls, so claude.ai and the phone reach the same Tasks as tools. The Owner is the one person this is for: they deploy from their own checkout of `__REPO__`, and the server serves their account only. One CLI skill per server. A site whose Sessions are short or that blocks bots suits remote mode poorly: the server cannot sign in again by itself, so the Owner uploads a new Session each time. For those, use local mode (`<skill> mcp`) instead.

## Pick the CLI skill

The folders under `skills/` that have a `cli/` folder. Ask the Owner which one if there are several. A skill whose `cli/src/site.ts` sets `transport: "browser"` (it sends its requests from Chrome) or `bootstrapNeedsChrome: true` (its bootstrap reads from the site's page in Chrome), or with any Operation in `cli/src/operations/` that has `webmcp:` (it calls a tool on the site's page in Chrome), needs Chrome, which the image does not hold: its server refuses to start. Tell the Owner it cannot be deployed this way and stop. Everything below runs from `skills/<skill>/`, which holds the `Dockerfile` and `.dockerignore`. Nothing host-specific lives there.
#@shared The plugin shares its repo with other plugins: in the Owner's checkout of `__REPO__` it is the folder `__PLUGIN_DIR__`, so `skills/<skill>/` here and in the host guides means `__PLUGIN_DIR__/skills/<skill>/`.

## The contract

Any container host works. The image is built from `skills/<skill>/Dockerfile`, with that folder as the build context.

- `OWNER_PASSWORD` (12+ characters) **or** `OWNER_PASSWORD_HASH`. Without one the server refuses to start.
- `PUBLIC_URL`: the https address clients use. Some hosts' generated domains are used automatically (Railway's is).
- Optional: `PORT` (default 8080), `TRUST_PROXY` (a number of proxies; default 1 when `PUBLIC_URL` is https, for one proxy in front, else 0), `EXTRA_REDIRECT_URIS` (comma-separated exact callback URLs; claude.ai's and loopback ones need none).
- `SITE_CLI_PROXY`, only when the server needs a proxy (below). Without it the server sends from the host's own address.
- A persistent volume mounted on `/data`. All state lives there; without it every deploy loses the Session and every client's sign-in.
- Exactly one replica (Railway's default), and a health check on `GET /healthz` (recommended). The host guide says how.

## A proxy

Hosts send from datacenter addresses, which many sites rate-limit or block. Ask the Owner, as its own question, whether the server needs a proxy: the skill's `add-skill` answer was yes, or the site blocks or rate-limits the host's address (the tools answer a bot block, or the sign-in wall, from the server but not from the Owner's computer). No (the default): set nothing. Yes: the Owner sets `SITE_CLI_PROXY` on the host as a secret variable (the host guide says how), a comma-separated list of `http://user:password@host:port`, `https://…` or `socks5://…` from their own proxy provider, one picked per run (a `,`, `@`, `:`, `/` or `#` in the user or password %-encoded). You never need its value: never ask for it, write it into a file, a commit or a command, or repeat it. The server's log names only the proxy's host:port; an entry that is no proxy URL stops the server at start, naming `SITE_CLI_PROXY`. Added or changed later, it applies on the next deploy.

## The Owner password

12+ characters. Two options; offer A.

**Option A (recommended): generate.** Generate it with a CSPRNG and hash it in one command, so the password passes through the chat only once. `bin/<skill>` is missing until `bash install.sh` has run; that downloads the binary for this plugin version (release `__PREFIX__v<version>`). With no release yet, build it: `cd cli && bun install && bun build.ts <bun-target> ../bin/<skill>` (targets: `bun-darwin-arm64`, `bun-darwin-x64`, `bun-linux-x64`, `bun-linux-arm64`, `bun-windows-x64`).

`pw=$(openssl rand -base64 24) && printf 'Owner password: %s\n' "$pw" && printf '%s' "$pw" | bin/<skill> mcp --hash-password`

It prints the password, then `{"OWNER_PASSWORD_HASH": "..."}`. Never make one up from your own text. Show the password to the Owner **once** and ask them to store it in their password manager before going on. Do not repeat it or type it into a later command. Set `OWNER_PASSWORD_HASH` on the host.

**Option B: the Owner's own password.** They run `bin/<skill> mcp --hash-password` in their own terminal (type it, then Ctrl-D) and give you only the hash. Set `OWNER_PASSWORD_HASH` as in A. A plain `OWNER_PASSWORD` is also allowed; the Owner sets it in the host's own dashboard, never by typing it into a command.

Never write the password into a file in the repo, a commit, a log, or the chat beyond Option A's one display.

It is the sign-in page's password when connecting claude.ai or the phone, and the password of every Setup page action. To rotate it, set a new value and restart the server (the host guide says how): every client is signed out and signs in again.

## Pick a host

| Host | Guide |
|---|---|
| Railway | [hosts/railway.md](hosts/railway.md) |
| Any other container host | No guide yet. Build `skills/<skill>/Dockerfile` with that folder as the context, meet the contract above, then carry on from "Give the server a Session". |

The guide covers the host's steps, in order, from the project to the first check of `/healthz`, and gives the server's https address: `<domain>` below. This skill owns the order around it and the remote-mode specifics.

## Give the server a Session

Skills whose Tasks need a sign-in only; the others skip this. Which `session.json` to upload depends on the skill's `cli/src/site.ts`:

- **No `login.refresh`:** on the Owner's computer run `bin/<skill> login`, then upload the `session.json` from the CLI skill's state dir (`~/.site-cli-creator/clis/__PLUGIN__/` when the skill is named `__PLUGIN__`, else `~/.site-cli-creator/clis/__PLUGIN__-<skill>/`).
- **With `login.refresh`:** the server needs a sign-in of its own. A refresh token usually works once, so a copy the computer also holds is spent by whichever renews first. Run `SITE_CLI_HOME="$(mktemp -d)" bin/<skill> login`: Chrome opens on a fresh profile, the Owner signs in, and the output's `stateDir` names a throwaway dir. Upload `<stateDir>/session.json`, then delete that dir (`rm -rf <stateDir>`). The computer's own sign-in is untouched.

Upload it on `https://<domain>/setup` with the Owner password. The page answers one of:

- "Session stored and checked against <site>." It works.
- "Session stored, but not checked: ..." Fine. The page then shows the Session as unchecked.
- "Not stored: <reason>." The old Session is kept. Fix the reason and upload again.

The Session is never shown again; the Owner uploads a fresh one when it expires. A skill with `login.refresh` renews it on the server for as long as its refresh token lasts, so that is rare; upload a fresh one the same throwaway way. Do not read or print the file yourself.

## Connect claude.ai and the phone

Add a custom connector in claude.ai with the URL `https://<domain>/mcp`, and sign in with the Owner password on the page that opens. The phone uses the same account, so it has the connector too. Claude Code can add it as well: `claude mcp add --transport http --scope user <name> https://<domain>/mcp`. The first use opens the sign-in page (Owner password); start it from `/mcp` in Claude Code.

A connector added in claude.ai also shows up in Claude Code (same account) as `claude.ai <name>`. If a local `<skill> mcp` is set up there too, the same Tasks appear twice. Turn the claude.ai one off with `/mcp`, or all claude.ai connectors with `"disableClaudeAiConnectors": true` in `~/.claude/settings.json`.

## Later

- A new plugin version: `git pull`, then redeploy from the same folder as the host guide says. The volume keeps the Session and the sign-ins.
- An expired Session: the tools say so and point at `/setup`. Upload a new one.
- A new password: as above. Logs: see the host guide.
- Drift or a bug in a Task: that is the `__PLUGIN__-feedback` skill.

## When NOT to use

- Local use: that is the CLI skill, or `<skill> mcp` with no server.
- Anyone else's account, or hosting for other people: out of scope until the plugin decides to publish.
