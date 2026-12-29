# site-cli-creator

Give your coding agent commands for a website that has no API. You show it a task once in Chrome, and it builds a plugin that you own.

[![CI](https://github.com/hoaj/site-cli-creator/actions/workflows/site-cli-creator.yml/badge.svg?branch=main)](https://github.com/hoaj/site-cli-creator/actions/workflows/site-cli-creator.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fhoaj%2Fsite-cli-creator%2Fmain%2F.claude-plugin%2Fplugin.json&query=%24.version&label=version)](./.claude-plugin/plugin.json)

Many websites have no API, so an agent has to open a browser and click its way through. That is slow. But a website's own pages already fetch their data with calls behind the scenes. site-cli-creator records those calls while you do a task, and turns them into a small command-line program (a CLI) that your agent can run directly.

You get a plugin in your own GitHub repo, with one command per task. The same program is also an [MCP](https://modelcontextprotocol.io) server, so other AI apps can use the commands too. It works with Claude Code, Codex, GitHub Copilot CLI and Cursor.

## See it work

[totalkredit](https://github.com/hoaj/totalkredit-plugin) is a plugin made with site-cli-creator. It reads today's mortgage bond prices from a Danish lender's website. Abridged:

```text
you    > What does a 30-year fixed-rate loan cost at Totalkredit today?
agent  > $ totalkredit fixed-rate list --open
         {
           "updatedAt": "…",
           "loans": [
             { "name": "…", "term": "30 år", "offerPrice": …, "effectiveRatePct": … },
             …
           ]
         }
agent  > There are … open 30-year loans. The lowest effective rate is … %, at a price of …
```

No browser opens. The site needs no account, so you can try the plugin yourself in Claude Code:

```text
/plugin marketplace add hoaj/agent-marketplace
/plugin install totalkredit@hoaj
```

## Is it for you?

It fits when:

- the site has no API you can use,
- you do the same tasks there often, and
- you want your agent to do those tasks as you, with your own account if the site needs one.

Use something else when:

- **the site has an official API or its own agent tools.** Those are made to be used and break less often.
- **you want to collect data at scale.** A plugin acts as one person.
- **the account belongs to someone else.**
- **the site makes a person solve a captcha.** A plugin can send what your own browser sends, and use Chrome when the site insists, but it never solves captchas, switches IP address or fakes a browser's identity.

## How it works

```mermaid
flowchart TD
    A[You do a task in Chrome] --> B[Recording: shapes, not values]
    B --> C[One contract per call]
    C --> D[One command per task]
    D --> E[CLI, also an MCP server]
    E --> F[Checked against the live site]
    F -->|matches| E
    F -->|site changed| G[Drift]
    G --> H[An issue in your repo]
    H --> I[You ask your agent to fix it]
    I --> J[New release]
    J --> E
```

A **shape** is the names and types of the fields in an answer. A **contract** is the shape the CLI expects from a call. Every run, and the daily check, compares the site's answers with the contracts.

## Make your first plugin

### 1. Get the tools

- [Bun](https://bun.sh) 1.4 or newer
- Google Chrome
- the [GitHub CLI](https://cli.github.com), logged in with `gh auth login`

Only the person who makes a plugin needs all three. People who install a finished plugin don't need Bun.

### 2. Install site-cli-creator

Claude Code:

```text
/plugin marketplace add hoaj/agent-marketplace
/plugin install site-cli-creator@hoaj
```

Codex:

```sh
codex plugin marketplace add hoaj/agent-marketplace
codex plugin add site-cli-creator@hoaj
```

GitHub Copilot CLI:

```sh
copilot plugin marketplace add hoaj/agent-marketplace
copilot plugin install site-cli-creator@hoaj
```

Cursor (adding a marketplace needs a Teams or Enterprise plan): Settings, Plugins, Add marketplace, `hoaj/site-cli-creator`, then install **site-cli-creator**.

### 3. Tell your agent what you want

Name the site and the tasks, in plain words:

```text
Make me a plugin for https://www.totalkredit.dk.
I want to see today's prices for fixed-rate loans.
```

Your agent then takes you through these steps:

1. **Setup.** It asks for a name and creates the plugin's GitHub repo. The repo is public unless you say otherwise.
2. **Recording.** Chrome opens, and you do the task as you normally would. If the task changes something, such as cancelling a booking, recording it really does it, once. While you record a task that only reads, changes to the site are blocked.
3. **Your approval.** The agent shows the command it wants to build, and waits for you:

   ```text
   Task 1: "see today's prices for fixed-rate loans"
     command: fixed-rate list [--open]
     output:  updatedAt: string
              loans: [{name: string, term: string,
                       offerPrice: number, effectiveRatePct: number}]
     uses:    GET /api/bondinformation/table   (the rest dropped, with reasons)
     effect:  read
   Accept, edit, or skip?
   ```

4. **Build and test.** The agent writes the code and checks it against the live site.
5. **Release.** GitHub builds the program for macOS, Linux and Windows. After that, anyone can install your plugin from a public repo. For a private repo, they need access to the repo and the GitHub CLI, logged in.

You decide what each command does. One command can combine several of the site's calls, so it can fit your way of working instead of the site's pages.

### 4. Change it later

Ask your agent in the plugin's repo. Each request has its own guide, which the agent follows:

| You want to | Mode | Guide |
|---|---|---|
| start a plugin for a new site | `new` | [new.md](./skills/site-cli-creator/reference/new.md) |
| add another site or login to a plugin | `add-skill` | [add-skill.md](./skills/site-cli-creator/reference/add-skill.md) |
| add another task | `add-task` | [add-task.md](./skills/site-cli-creator/reference/add-task.md) |
| repair a plugin after the site changed, or fix a bug | `fix` | [fix.md](./skills/site-cli-creator/reference/fix.md) |
| get the improvements from a newer site-cli-creator | `upgrade` | [upgrade.md](./skills/site-cli-creator/reference/upgrade.md) |

## When the website changes

Websites change without warning, and a plugin built on a site's internal calls can break. A plugin can't prevent that, but it notices: every command checks that the site's answer still has the expected shape. If not, the command stops and says so, instead of giving your agent wrong data. We call this **Drift**.

| Step | Who does it |
|---|---|
| Notice the change | The command itself, the next time it runs. A plugin in its own repo also gets a daily check on GitHub Actions. |
| Open an issue | The daily check does it by itself. When a command fails for you, your agent asks first. |
| Fix the code | You start it, by asking your agent to fix the issue. The fix is tested against the live site. |
| Release | GitHub builds the new version once the fix is merged. |

Two limits to know about:

- **Sites with a login:** the daily check skips such a site until you store a login for the site as a GitHub secret, and you have to renew that login when it expires. You can also turn the daily check off for a site.
- **Changed meaning:** the check looks at the shape of the answer. A field that keeps its name and type but now means something else can slip through.

The fix doesn't start by itself. If you want that, [hvaskerder](https://github.com/hoaj/hvaskerder/tree/main/maintainer) shows one way to let a cloud agent do it.

## How it compares

| Tool | Choose it when |
|---|---|
| **site-cli-creator** | you want a small plugin for your own tasks, in a repo you control, where every fix is a code change you can review |
| [CLI-Anything](https://github.com/HKUDS/CLI-Anything) | you have the app's source code, as with GIMP or Blender |
| [OpenCLI](https://github.com/jackwener/OpenCLI) or [API Anything](https://github.com/goodnight000/api-anything) | you want one tool with many sites ready to use, and your site is among them |
| [CLI-Anything-WEB](https://github.com/ItamarZand88/CLI-Anything-WEB) | you want a similar approach that generates Python |
| Browser automation, such as Playwright | the task is different every time, or only works by clicking in the page |

## Privacy and safety

- **Recordings leave out the values.** They keep the names and types of fields, not what the fields contain. The addresses of the calls are kept too, with ids removed. A name can still slip through in an address, so your agent should read the addresses before anything is pushed.
- **Your login stays on your computer,** in folders only your user can read, unless you choose to run the plugin on a server or store a login for the daily check. The folder is `~/.site-cli-creator/clis/<plugin>/`, or `~/.site-cli-creator/clis/<plugin>-<skill>/` for a further site in the same plugin. If you make plugins, the Chrome used for recording also stays signed in, in `~/.site-cli-creator/profile/`.
- **Commands that change something show a preview first.** They only go through when run with `--confirm`, which your agent should do only after you say yes.
- **Issues hold no data either,** only field names and types.
- **A public repo shows how the site's internal calls look.** Make the repo private if you don't want that; the people you share it with then need the GitHub CLI, logged in.

Use a plugin only with your own account, and read the site's terms first. A plugin sends the same kind of requests as the site's own pages, but whether that is allowed depends on the site. This is not legal advice.

Report security problems privately; see [SECURITY.md](./SECURITY.md).

## Questions

**Do I have to sign in again all the time?**
Usually not. You sign in once in Chrome. When the login expires, the CLI tries to renew it in the background, and opens Chrome only if that fails. An expired login is not treated as a change on the site.

**Does it need a browser?**
You need Chrome to make a plugin, and to use one that signs in, has commands that change something, or reads a site that only accepts a real browser. Even then, most commands run without opening it.

**Can I use a plugin in Claude Desktop, on claude.ai or on my phone?**
Yes. On your computer, any MCP client can start the CLI with `mcp`. For claude.ai and your phone, the plugin has to run on a server you control (`mcp --http`), for you alone. Each plugin has a Deploy skill that walks you through it.

**Does it work on Windows?**
Yes. A plugin runs on macOS, Linux and Windows. On Windows the install script runs in Git Bash.

**What about WebMCP?**
With [WebMCP](https://developer.chrome.com/docs/ai/webmcp), a site offers its own tools to agents in the browser. If your site does that, start there. site-cli-creator doesn't use WebMCP tools today. It is for the sites that have none, and for tasks their tools don't cover.

## More examples

- [hvaskerder](https://github.com/hoaj/hvaskerder): events in Copenhagen, from many sites in one plugin.
- [boligher](https://github.com/hoaj/boligher): rental homes from Danish landlords.
- [logbuy](https://github.com/hoaj/logbuy-plugin): employee deals, on a site that needs a login.

## Words used in the docs

[CONTEXT.md](./CONTEXT.md) has the full glossary. These are the ones you meet first:

- **Task**: something you want your agent to do on a site. Each Task becomes one command.
- **Capture**: the recording of the site's calls while you do a Task.
- **Operation**: one of those calls.
- **Contract**: what the CLI expects an Operation to look like.
- **Drift**: the site has changed and no longer matches a Contract.

## Documentation

- [SPEC.md](./SPEC.md): what site-cli-creator does and why.
- [ARCHITECTURE.md](./ARCHITECTURE.md): how the code is laid out.
- [SKILL.md](./skills/site-cli-creator/SKILL.md): what your agent reads.

This repo is itself the plugin. [skills/](./skills) is what you install, with the generator in [site-cli-creator](./skills/site-cli-creator).

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). Found a problem? Ask your agent to "report this", or [open an issue](https://github.com/hoaj/site-cli-creator/issues/new/choose).

## License

[MIT](./LICENSE)
