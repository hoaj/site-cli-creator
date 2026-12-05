# Bumping the generator

Pick the version first: above `main`'s and above every open generator PR's (`gh pr list --repo hoaj/site-cli-creator --state open --search "site-cli-creator in:title" --json number,headRefName`, then `git show origin/<headRefName>:.claude-plugin/plugin.json`). Unlike a generated plugin's CI, the generator's CI does not check it.

Users install the generator from the `hoaj` marketplace in `hoaj/agent-marketplace`, whose entry points at this repo's root on `main`. Claude Code caches a plugin by its `version`, so the bump below is what makes users pick up a change; the marketplace needs no edit. This repo is also its own marketplace, one file per agent host; those files carry no version, but their descriptions follow `.claude-plugin/plugin.json`'s (`skills-docs.test.ts` checks the three that have one).

## Pins to change

| File | Field |
|---|---|
| `.claude-plugin/plugin.json` | `version` |
| `.cursor-plugin/plugin.json` | `version` |
| `.codex-plugin/plugin.json` | `version` |
| `.codex-plugin/plugin.json` | `version` |
| `.github/plugin/plugin.json` | `version` |

## Tests that assert them

`skills/site-cli-creator/tests/skills-docs.test.ts` pins the generator's version on purpose: update its expectation in the same commit. Other tests read the generator version through `generatorVersion()`.

## Version strings to leave alone

Change only the pins above, the expectation in `skills-docs.test.ts`, and `ARCHITECTURE.md`'s `__GENERATOR_VERSION__` example. A `grep -rn '<old version>' --exclude-dir=node_modules --exclude-dir=.git .` finds many more hits; leave every other one alone. Most are a generated plugin's own starting version, which is `0.1.0` whatever the generator's version is (`INITIAL_VERSION` in `tools/lib/manifests.ts`, the Starter's `package.json`, `site.ts` and `<!-- version: 0.1.0 -->` SKILL.md comments, `reference/new.md`, the generator's SKILL.md, scaffold and fixture tests), and the rest are test data (`starter/plugin/tests/*`).
