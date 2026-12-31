---
name: __SKILL__
#@login
description: Use when the user wants to read or change their own data on __SITE__ through the __SKILL__ CLI. Use the Commands table to see which Tasks it covers.
#@none
description: Use when the user wants to read public pages of __SITE__ through the __SKILL__ CLI. Use the Commands table to see which Tasks it covers.
#@end
---
<!-- version: 0.1.0 -->

# __SKILL__

- `bin/__SKILL__` (`bin/__SKILL__.exe` on Windows) in this skill's folder is a CLI for __SITE__; below, `__SKILL__` means that path. Every command prints exactly one JSON document on stdout; progress goes to stderr.
- Write commands (marked in the table) print a dry run without `--confirm`. Show the user the dry run and get an explicit yes before rerunning with `--confirm`.
- A Task that spans several logins or sites is never one command: chain commands from each CLI skill.
#@login
- A result with `partial: {"reason": "rate-limit"}` is incomplete: the site's rate limit stopped the command part way. Answer from what it holds, tell the user it is incomplete and why, and do not rerun it at once.
#@none
- A result with `partial: {"reason": …}` is incomplete: the site's sign-in wall (`sign-in-wall`) or rate limit (`rate-limit`) stopped the command part way. Answer from what it holds, tell the user it is incomplete and why, and do not rerun it at once.
#@end
- Session, network and input failures are handled here. Only Drift, bugs (a bot block that keeps happening is one), and missing Tasks go to the `__PLUGIN__-feedback` skill.

## Commands

<!-- commands:start -->
| Command | Flags | Does |
|---|---|---|
<!-- commands:end -->

#@login
Built-ins: `help` (commands, flags, exit codes as JSON; `<command> --help` prints one command's flags), `check [--op <name>] [--writes]`, `doctor`, `version` and `login`. Global flags: `--account <id>`, `--confirm`.
#@none
Built-ins: `help` (commands, flags, exit codes as JSON; `<command> --help` prints one command's flags), `check [--op <name>] [--writes]`, `doctor` and `version`. Global flags: `--account <id>`, `--confirm`.
#@end

Run the command the user's question needs. There is no setup step; recover only on failure.

## When it fails

A failure is `{"error": {"kind", "message", "next", ...}}` with a fixed exit code. Do what `next` says:

| Exit / case | kind | Do |
|---|---|---|
| `bin/__SKILL__` missing | | Run `bash <this skill's folder>/install.sh` once (Git Bash on Windows), then retry |
| 1 | bug | Tell the user and offer to file it with `__PLUGIN__-feedback`, passing the envelope. File only on a yes |
| 2 | input | Fix the flags (see `__SKILL__ help`) |
| 2, error lists accounts | input | Ask the user which account, then pass `--account <id>` on this and later calls |
| 3 | drift | Stop. Offer to file it with `__PLUGIN__-feedback`, passing the envelope. File only on a yes |
#@login
| 4 | session | Run `__SKILL__ login`; the user signs in in the Chrome window; rerun the command |
#@end
| 5 | network | Tell the user the site isn't responding, and stop |
| 5, error has `blocked` | network | Tell the user the site refused the request as automated traffic, and stop; do not retry to find out. Ask the user whether it happens every time; if so, offer a bug report with `__PLUGIN__-feedback` (the site blocks the CLI). File only on a yes |
| 5, `blocked` is `rate-limit` | network | Tell the user the site is limiting requests right now, and stop; do not retry in a loop or work around it. Try again later, after a minute or more; no report |
#@none
| 5, `blocked` is `sign-in-wall` | network | Tell the user the site showed its sign-in page instead, as it does to busy signed-out visitors, and stop; do not retry now or work around it. Try again in a few hours; offer a bug report only if it still happens after a day |
#@end
| The CLI can't do what the user asked | | Offer a feature request with `__PLUGIN__-feedback` |
| The user asks whether it works, or a failure looks odd | | Run `__SKILL__ check` and report what it prints |

On Drift the site has changed away from what the CLI understands. Stop the task there. Answer only from what the CLI returns: never work around Drift with `curl`, raw API calls or the browser, because that answer would rest on a response nobody has checked.

## When NOT to use

#@login
- Anyone else's account on __SITE__.
#@end
- Anything the Commands table does not list: offer a feature request instead of improvising, except what the lines at the end of this list name, which can never be a command.
- Bulk scraping or automated polling of the site.
<!-- never:start -->
<!-- never:end -->
