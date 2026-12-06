#!/usr/bin/env bash
# Scaffolds the fixture plugin with the generator's own tools, the way `new` and `add-skill` do,
# fills in the fixture's agent-written files, installs each CLI and regenerates its SKILL.md.
# It adds two CLI skills: `fixture` (auth none, site on port 4310) and `fixture-login` (auth login,
# transport "browser", site on port 4311, sign-in host localhost:4311).
# The smoke and docker jobs of site-cli-creator.yml both build on this; docker builds only skills/fixture,
# so it passes `fixture` to add that CLI skill alone.
# Usage: scaffold-fixture.sh <plugin-dir> [fixture]   (needs SKILL_DIR, relative to the repo root, in the env)
set -euo pipefail

plugin="${1:?usage: scaffold-fixture.sh <plugin-dir> [fixture]}"
only="${2:-}"
if [[ -n "$only" && "$only" != fixture ]]; then echo "usage: scaffold-fixture.sh <plugin-dir> [fixture]" >&2; exit 2; fi
skill_dir="${SKILL_DIR:?SKILL_DIR must name the generator skill folder}"
workspace="${GITHUB_WORKSPACE:-$PWD}"

bun "$skill_dir/tools/new.ts" --dir "$plugin" --plugin smoke --repo hoaj/smoke-plugin \
  --description "Smoke test plugin" --maintainer hoaj --no-labels --skip-checks

# add_fixture <skill> <auth> <origin>
add_fixture() {
  local name="$1" auth="$2" origin="$3"
  local skill="$plugin/skills/$name"
  bun "$skill_dir/tools/add-skill.ts" --dir "$plugin" --skill "$name" --daily-check on \
    --origin "$origin" --auth "$auth"
  # The fixture's agent-written files, with the placeholders add-skill fills.
  SRC="$skill/cli/src" WORKSPACE="$workspace" NAME="$name" AUTH="$auth" ORIGIN="$origin" bun -e '
    const { copyExpected } = await import(process.env.WORKSPACE + "/" + process.env.SKILL_DIR + "/fixtures/expected/copy.ts");
    copyExpected(process.env.AUTH, process.env.SRC, {
      plugin: "smoke", skill: process.env.NAME, repo: "hoaj/smoke-plugin",
      generatorVersion: "0.1.0", origin: process.env.ORIGIN,
    });'
  (cd "$skill/cli" && bun install)
  bun "$skill_dir/tools/regen.ts" --skill-dir "$skill"
}

add_fixture fixture none http://127.0.0.1:4310
if [[ "$only" == fixture ]]; then exit 0; fi
add_fixture fixture-login login http://127.0.0.1:4311
# fixture-login sends its requests from Chrome (transport "browser"), so smoke runs browserTransport
# on every target (#129). No second regen: regen reads transport only for needsChrome, which auth
# login already sets.
# shellcheck disable=SC2016 # the $ is JavaScript's, not the shell's
SITE="$plugin/skills/fixture-login/cli/src/site.ts" bun -e '
  const file = process.env.SITE;
  const text = await Bun.file(file).text();
  const next = text.replace(/(\n[ \t]*needsChrome:[^\n]*\n)/, `$1  transport: "browser",\n`);
  if (next === text) throw new Error("no needsChrome line in " + file);
  await Bun.write(file, next);'
