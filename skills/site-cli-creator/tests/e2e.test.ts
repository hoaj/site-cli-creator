// End-to-end test of the generator and a generated plugin, against fixtures/site, for both
// auth modes. Each mode gets its own fixture site, temp dirs and state dir, and drives a
// COMPILED binary for the host platform, the way users run it:
//
//   new.ts → add-skill.ts → fixtures/expected (copy.ts) → bun install → regen.ts → build.ts
//   then: login (login mode), Task commands, a write dry run and --confirm, input errors,
//   every Drift switch, outages, a crashing command (bug key), check (--op, --writes),
//   the built-ins, the Capture tool + draft-contract against a fresh fixture, and install.sh
//   downloading the compiled binary as a public release asset from a local HTTP server.
//
// Needs Google Chrome (login, check --writes, Capture). Without it the suites are skipped.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { copyExpected, OPERATION_NAMES } from "../fixtures/expected/copy";
import { ACCOUNT, INVOICES, newStore, NOTICES, SUBSCRIPTIONS, USER } from "../fixtures/site/data";
import { startFixtureSite, whileDrifted, type Drift, type FixtureSite } from "../fixtures/site/server";
import { findChrome } from "../starter/skill/cli/src/runtime/chrome";
import { generatorVersion, SKILL_ROOT } from "../tools/lib/paths";
import { withFreePort } from "../starter/skill/cli/tests/helpers";
import { mcpCall, setupAction, signIn, upload } from "./remote-client";
import { cleanEnv } from "./tool";

const TOOLS = join(SKILL_ROOT, "tools");
const BUN = process.execPath;
const CHROME = findChrome(process.env).path;
const HAS_CHROME = CHROME !== undefined;
if (!HAS_CHROME) console.warn("e2e.test.ts: skipped, Google Chrome was not found (set SITE_CLI_CHROME to its executable)");

// ---- the host platform ------------------------------------------------------------

function hostTarget() {
  const os = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch;
  const unameOs = os === "darwin" ? "Darwin" : os === "linux" ? "Linux" : "MINGW64_NT-10.0";
  const unameArch = arch === "x64" ? "x86_64" : arch;
  return { platform: `${os}-${arch}`, bunTarget: `bun-${os}-${arch}`, uname: `${unameOs} ${unameArch}`, exe: os === "windows" ? ".exe" : "" };
}
const HOST = hostTarget();

// ---- processes ----------------------------------------------------------------------

type Ran = { code: number; stdout: string; stderr: string };
const live = new Set<ReturnType<typeof Bun.spawn>>();

/** Runs a process without blocking the event loop: the fixture site answers from this process. */
async function spawn(cmd: string[], opts: { cwd?: string; env?: Record<string, string | undefined>; timeout?: number } = {}): Promise<Ran> {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    timeout: opts.timeout ?? 120_000,
    killSignal: "SIGKILL",
  });
  live.add(proc);
  try {
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    return { code, stdout, stderr };
  } finally {
    live.delete(proc);
  }
}

/** stdout must be exactly one JSON document, whatever the outcome. */
function oneJson(r: Ran, what: string): any {
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new Error(`${what}: stdout is not exactly one JSON document (exit ${r.code})\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
  }
}

async function tool(name: string, args: string[], opts: { env?: Record<string, string>; timeout?: number } = {}) {
  const r = await spawn([BUN, join(TOOLS, name), ...args], { env: { ...cleanEnv(), ...opts.env }, timeout: opts.timeout });
  return { ...r, out: oneJson(r, `${name} ${args.join(" ")}`) };
}

// ---- values that must never leave the site --------------------------------------------

const NOTE_TEXT = "Ring mig efter frokost";

function leafValues(value: unknown, out: (string | number)[] = []): (string | number)[] {
  if (typeof value === "string" || typeof value === "number") out.push(value);
  else if (Array.isArray(value)) for (const v of value) leafValues(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) leafValues(v, out);
  return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every string and number in the fixture's data, as patterns that match it as a whole word. */
const FIXTURE_VALUES: { value: string; re: RegExp }[] = [
  ...new Set(leafValues([USER, ACCOUNT, SUBSCRIPTIONS, INVOICES, NOTICES, newStore().notes, NOTE_TEXT])),
]
  .filter((v) => (typeof v === "number" ? Math.abs(v) >= 100 : v.length >= 3))
  .map((v) => {
    const s = String(v);
    const re = typeof v === "number" ? new RegExp(`(?<![\\d.])${escape(s)}(?![\\d.])`) : new RegExp(`(?<![\\p{L}\\p{N}_])${escape(s)}(?![\\p{L}\\p{N}_])`, "u");
    return { value: s, re };
  });

/** The Chrome cookie files under a profile dir that hold a cookie named `name`. */
function cookieFilesHolding(dir: string, name: string): string[] {
  const files = (d: string): string[] =>
    existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)])) : [];
  return files(dir).filter((f) => basename(f).startsWith("Cookies") && readFileSync(f).includes(name));
}

function leaks(text: string): string[] {
  return FIXTURE_VALUES.filter(({ re }) => re.test(text)).map(({ value }) => value);
}

const TYPE_NAMES = new Set(["undefined", "null", "string", "number", "boolean", "object", "array", "bigint", "symbol", "function"]);

/** A diff names paths, codes and type names only. */
function expectTypeOnlyDiff(diff: unknown) {
  expect(Array.isArray(diff)).toBe(true);
  for (const entry of diff as Record<string, unknown>[]) {
    for (const key of Object.keys(entry)) expect(["path", "code", "expected", "received"]).toContain(key);
    if (entry.received !== undefined) expect(TYPE_NAMES.has(String(entry.received))).toBe(true);
    if (entry.expected !== undefined) expect(TYPE_NAMES.has(String(entry.expected))).toBe(true);
  }
}

test("the value scanner finds fixture values as whole words only", () => {
  expect(FIXTURE_VALUES.length).toBeGreaterThan(40);
  expect(leaks(JSON.stringify({ data: { listSubscriptions: [{ status: "active", price: 399 }] } }))).toEqual(["active", "399"]);
  expect(leaks(JSON.stringify(USER))).toEqual(expect.arrayContaining([USER.cpr, USER.email, USER.customerId]));
  expect(leaks('{"url":"http://127.0.0.1:53990","note":"opens","type":"number","code":"invalid_type"}')).toEqual([]);
});

// ---- a gh that must not run: a public release downloads over HTTPS -----------------------

const FAKE_GH = `#!/usr/bin/env bash
echo "gh $*" >>"$E2E_GH_LOG"
echo "gh must not run for a public release" >&2
exit 99
`;

// ---- one suite per auth mode -------------------------------------------------------------

const PLUGIN = "shop";
const REPO = "acme/shop-plugin";
const OPS = OPERATION_NAMES;

for (const auth of ["none", "login"] as const) {
  // The login skill is named after its plugin, as `new` names a plugin's first skill; the other
  // is not. Between them they cover both state dir names (SPEC §7).
  const skill = auth === "login" ? PLUGIN : `shop-${auth}`;
  const prefix = `${PLUGIN}:${skill}:`;
  const title = `e2e, auth ${auth}${HAS_CHROME ? "" : " (skipped: Google Chrome not found)"}`;

  describe.skipIf(!HAS_CHROME)(title, () => {
    let site: FixtureSite;
    let work: string;
    let pluginDir: string;
    let skillDir: string;
    let cliDir: string;
    let home: string;
    let binary: string;
    let built = false;
    const extraSites: FixtureSite[] = [];

    beforeAll(() => {
      site = startFixtureSite({ auth });
      work = mkdtempSync(join(tmpdir(), `e2e-${auth}-`));
      pluginDir = join(work, "plugin");
      skillDir = join(pluginDir, "skills", skill);
      cliDir = join(skillDir, "cli");
      home = join(work, "state");
      binary = join(work, "dist", `${skill}-${HOST.platform}${HOST.exe}`);
    });

    afterAll(() => {
      for (const p of live) p.kill("SIGKILL");
      site?.stop();
      for (const s of extraSites) s.stop();
      if (work) rmSync(work, { recursive: true, force: true });
    });

    const cliEnv = (extra: Record<string, string> = {}) => ({
      ...cleanEnv(),
      SITE_CLI_TEST: "1",
      SITE_CLI_HOME: home,
      SITE_CLI_CHROME: CHROME!,
      ...extra,
    });

    /** Runs the compiled binary; stdout must be one JSON document in every case. */
    async function cli(args: string[], opts: { env?: Record<string, string>; bin?: string; timeout?: number } = {}) {
      if (!built) throw new Error("the scaffold test did not produce a binary");
      const r = await spawn([opts.bin ?? binary, ...args], { env: cliEnv(opts.env), timeout: opts.timeout ?? 120_000 });
      return { ...r, out: oneJson(r, `${skill} ${args.join(" ")}`) };
    }

    /** Runs the compiled binary's `mcp` with these messages on stdin; every stdout line must be one JSON-RPC message. */
    async function mcp(messages: object[]) {
      if (!built) throw new Error("the scaffold test did not produce a binary");
      const proc = Bun.spawn([binary, "mcp"], { env: cliEnv() as Record<string, string>, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 120_000, killSignal: "SIGKILL" });
      live.add(proc);
      try {
        proc.stdin.write(messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
        await proc.stdin.end();
        const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        const code = await proc.exited;
        const docs = stdout.trim().split("\n").map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            throw new Error(`${skill} mcp: a stdout line is no JSON (exit ${code})\n--- stdout\n${stdout}\n--- stderr\n${stderr}`);
          }
        });
        return { code, stdout, stderr, byId: new Map<number, any>(docs.map((d) => [d.id, d])) };
      } finally {
        live.delete(proc);
      }
    }

    const withDrift = <T,>(drift: Drift, body: () => Promise<T>) => whileDrifted(site, drift, body);

    const writesSeen = () => site.requests().filter((r) => r.operationName === "addNote").length;

    // 1. scaffold ------------------------------------------------------------------------

    test("new, add-skill, the expected code, regen and a compiled binary for the host", async () => {
      const created = await tool("new.ts", [
        "--dir", pluginDir, "--plugin", PLUGIN, "--repo", REPO, "--description", "Shop account", "--maintainer", "octo", "--no-labels", "--skip-checks",
      ]);
      expect(created.code, created.stderr).toBe(0);
      expect(created.out).toMatchObject({ plugin: PLUGIN, repo: REPO, version: "0.1.0", labels: "skipped" });

      const added = await tool("add-skill.ts", ["--dir", pluginDir, "--skill", skill, "--origin", site.url, "--auth", auth, "--daily-check", "on"]);
      expect(added.code, added.stderr).toBe(0);
      expect(added.out).toMatchObject({ plugin: PLUGIN, skill, auth, version: "0.1.0" });

      const copied = copyExpected(auth, join(cliDir, "src"), { plugin: PLUGIN, skill, repo: REPO, generatorVersion: generatorVersion(), origin: site.url });
      expect(copied).toContain("site.ts");
      expect(copied.filter((f) => f.startsWith("commands/")).length).toBe(5);

      const install = await spawn([BUN, "install"], { cwd: cliDir, env: cleanEnv(), timeout: 240_000 });
      expect(install.code, install.stderr).toBe(0);

      const regen = await tool("regen.ts", ["--skill-dir", skillDir]);
      expect(regen.code, regen.stderr).toBe(0);
      expect(regen.out.needsChrome).toBe(true); // login, and a write Operation in both modes
      expect(regen.out.commands).toEqual([
        { name: "invoice list", write: false },
        { name: "invoice show", write: false },
        { name: "note add", write: true },
        { name: "notice list", write: false },
        { name: "subscription show", write: false },
      ]);
      expect(readFileSync(join(cliDir, "src", "site.ts"), "utf8")).toMatch(/needsChrome:\s*true\b/);
      const registry = readFileSync(join(cliDir, "src", "registry.ts"), "utf8");
      for (const f of copied.filter((f) => f !== "site.ts")) expect(registry).toContain(`./${f.replace(/\.ts$/, "")}"`);

      const skillMd = readFileSync(join(skillDir, "SKILL.md"), "utf8");
      const table = skillMd.slice(skillMd.indexOf("<!-- commands:start -->"), skillMd.indexOf("<!-- commands:end -->"));
      const rows = table.split("\n").filter((l) => l.startsWith(`| \`${skill} `));
      expect(rows.map((r) => /^\| `[^`]+? ([a-z]+ [a-z]+)`/.exec(r)?.[1])).toEqual(["invoice list", "invoice show", "note add", "notice list", "subscription show"]);
      for (const row of rows) expect(row.includes("**Write.**")).toBe(row.includes(" note add`"));
      expect(rows.find((r) => r.includes(" invoice show`"))).toContain("`--id <id>`");
      expect(rows.find((r) => r.includes(" subscription show`"))).toContain("`[--all]`");
      expect(rows.find((r) => r.includes(" notice list`"))).toContain("`[--area <area>]`");

      mkdirSync(join(work, "dist"), { recursive: true });
      const build = await spawn([BUN, "build.ts", HOST.bunTarget, binary], { cwd: cliDir, env: cleanEnv(), timeout: 240_000 });
      expect(build.code, build.stderr).toBe(0);
      expect(existsSync(binary)).toBe(true);
      built = true;
    }, 600_000);

    // 2. login --------------------------------------------------------------------------------

    if (auth === "login") {
      test("login signs in (headless under SITE_CLI_TEST) and keeps only chain-root ids, private", async () => {
        const r = await cli(["login"]);
        expect(r.code, r.stderr).toBe(0);
        expect(r.out).toEqual({ loggedIn: true, stateDir: home, ids: ["customerId"] });
        const file = join(home, "session.json");
        expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(statSync(home).mode & 0o777).toBe(0o700);
        const saved = readFileSync(file, "utf8");
        const session = JSON.parse(saved);
        expect(session.ids).toEqual({ customerId: USER.customerId });
        expect(Object.keys(session.headers).sort()).toEqual(["authorization", "cookie"]);
        for (const v of [USER.cpr, USER.email, ACCOUNT.name]) expect(saved).not.toContain(v);
      }, 120_000);

      test("an expired access token is renewed with the kept refresh token: no Chrome, the token rotates (#94)", async () => {
        const file = join(home, "session.json");
        const before = JSON.parse(readFileSync(file, "utf8"));
        expect(Object.keys(before.refresh ?? {}).sort()).toEqual(["clientId", "refreshToken"]);
        site.expireAccessTokens();
        // No Chrome to sign in with, and no waiting for one: only the refresh token can bring it back.
        const r = await cli(["subscription", "show"], { env: { SITE_CLI_CHROME: join(work, "no-chrome"), SITE_CLI_NONINTERACTIVE: "1" } });
        expect(r.code, r.stderr).toBe(0);
        expect(r.out.customer).toBe(ACCOUNT.name);
        const after = JSON.parse(readFileSync(file, "utf8"));
        expect(after.refresh.refreshToken).not.toBe(before.refresh.refreshToken);
        expect(after.headers.authorization).not.toBe(before.headers.authorization);
        expect(after.ids).toEqual(before.ids);
        expect(r.stdout + r.stderr).not.toContain(before.refresh.refreshToken);
        expect(r.stdout + r.stderr).not.toContain(after.refresh.refreshToken);
      }, 120_000);

      test("a command without a session signs in by itself (no exit 4)", async () => {
        unlinkSync(join(home, "session.json"));
        const r = await cli(["subscription", "show"]);
        expect(r.code, r.stderr).toBe(0);
        expect(r.out.customer).toBe(ACCOUNT.name);
        expect(JSON.parse(readFileSync(join(home, "session.json"), "utf8")).ids).toEqual({ customerId: USER.customerId });
      }, 120_000);

      test("a sign-in that never completes fails with exit 4, kind session", async () => {
        const impatient = { SITE_CLI_LOGIN_TIMEOUT_MS: "1500" };
        site.revokeSessions();
        site.blockSignIn(true);
        try {
          const login = await cli(["login"], { env: impatient });
          expect(login.code, login.stderr).toBe(4);
          expect(login.out.error.kind).toBe("session");
          expect(login.out.error.next).toContain(`${skill} login`);

          const command = await cli(["invoice", "list"], { env: impatient });
          expect(command.code, command.stderr).toBe(4);
          expect(command.out.error.kind).toBe("session");
        } finally {
          site.blockSignIn(false);
        }
        const again = await cli(["invoice", "list"]);
        expect(again.code, again.stderr).toBe(0);
      }, 180_000);

      test("a site that serves an expired session as anonymous: login.sessionProbe makes it exit 4, not Drift (#91)", async () => {
        const signedIn = await cli(["invoice", "list"]);
        expect(signedIn.code, signedIn.stderr).toBe(0);
        expect(signedIn.out.invoices.length).toBeGreaterThan(0);
        site.serveAnonymous(true);
        try {
          site.revokeSessions();
          site.blockSignIn(true);
          try {
            // Without the probe, getAccount's anonymous answer (data null) is Drift (exit 3).
            for (const args of [["invoice", "list"], ["invoice", "show", "--id", INVOICES[0]!.id]]) {
              const r = await cli(args, { env: { SITE_CLI_NONINTERACTIVE: "1", SITE_CLI_LOGIN_TIMEOUT_MS: "1500" } });
              expect(r.code, r.stdout + r.stderr).toBe(4);
              expect(r.out.error.kind).toBe("session");
            }
          } finally {
            site.blockSignIn(false);
          }
          // The probe sends the CLI through sign-in again, and the command sees the invoices.
          const again = await cli(["invoice", "show", "--id", INVOICES[0]!.id]);
          expect(again.code, again.stdout + again.stderr).toBe(0);
        } finally {
          site.serveAnonymous(false);
        }
      }, 180_000);

      test("login --from-profile reuses a Capture's sign-in: no second sign-in, session.json only (#38)", async () => {
        // The maintainer signs in once, during a Capture, on the Capture's own profile.
        const capProfile = join(work, "capture-profile");
        const capSkill = join(work, "capture-skill");
        mkdirSync(capSkill, { recursive: true });
        const scripts = join(work, "scripts");
        mkdirSync(scripts, { recursive: true });
        writeFileSync(join(scripts, "signed-in.ts"), `export default async (page) => {\n  await page.waitForSelector("body[data-state=loaded]", { timeout: 30000 });\n};\n`);
        const captured = await tool(
          "capture.ts",
          ["--skill-dir", capSkill, "--task", "sign-in", "--url", `${site.loginUrl}/login?autologin=1`, "--headless", "--script", join(scripts, "signed-in.ts"), "--profile", capProfile, "--origin", site.url, "--login-host", new URL(site.loginUrl).hostname],
          { env: { SITE_CLI_CHROME: CHROME! }, timeout: 180_000 },
        );
        expect(captured.code, JSON.stringify(captured.out) + captured.stderr).toBe(0);

        // From here on no new sign-in can complete: a plain login on a fresh state dir fails.
        const freshHome = join(work, "state-from-profile");
        site.blockSignIn(true);
        try {
          const plain = await cli(["login"], { env: { SITE_CLI_HOME: freshHome, SITE_CLI_LOGIN_TIMEOUT_MS: "3000" } });
          expect(plain.code, plain.stderr).toBe(4);

          const r = await cli(["login", "--from-profile", capProfile], { env: { SITE_CLI_HOME: freshHome } });
          expect(r.code, r.stdout + r.stderr).toBe(0);
          expect(r.out).toEqual({ loggedIn: true, fromProfile: true, stateDir: freshHome, ids: ["customerId"] });
          const file = join(freshHome, "session.json");
          expect(statSync(file).mode & 0o777).toBe(0o600);
          const session = JSON.parse(readFileSync(file, "utf8"));
          expect(session.ids).toEqual({ customerId: USER.customerId });
          // Cookie values never reach stdout or stderr.
          const sid = /shop_sid=([^;]+)/.exec(session.headers.cookie)?.[1];
          expect(sid).toBeDefined();
          expect(r.stdout + r.stderr).not.toContain(sid!);
          // The session works.
          const offline = { SITE_CLI_HOME: freshHome, SITE_CLI_NONINTERACTIVE: "1" };
          const sub = await cli(["subscription", "show"], { env: offline });
          expect(sub.code, sub.stderr).toBe(0);

          // check --writes drives the write trigger signed in from the Capture's profile: still one sign-in (#46).
          const notes = site.notes().length;
          const writes = writesSeen();
          const checked = await cli(["check", "--writes"], { env: offline, timeout: 180_000 });
          expect(checked.code, checked.stdout + checked.stderr).toBe(0);
          expect(checked.out.operations.find((o: { operation: string }) => o.operation === OPS.addNote)?.status).toBe("ok");
          expect(writesSeen()).toBe(writes);
          expect(site.notes().length).toBe(notes);
          // The bearer expires: the silent refresh signs in from the Capture's profile too.
          site.revokeTokens();
          const refreshed = await cli(["subscription", "show"], { env: offline });
          expect(refreshed.code, refreshed.stdout + refreshed.stderr).toBe(0);
          // The CLI's own profile never received the sign-in.
          expect(cookieFilesHolding(join(freshHome, "profile"), "shop_sid")).toEqual([]);

          const missing = await cli(["login", "--from-profile", join(work, "no-such-profile")], { env: { SITE_CLI_HOME: freshHome } });
          expect(missing.code).toBe(2);
          expect(missing.out.error.message).toContain("no such Chrome profile");
        } finally {
          site.blockSignIn(false);
        }
      }, 300_000);

      test("without SITE_CLI_HOME, login and login --from-profile keep state in ~/.site-cli-creator/clis/<plugin>/; an older build's dir moves there once (#44, #243)", async () => {
        const newDir = (h: string) => join(h, ".site-cli-creator", "clis", PLUGIN);
        const inHome = (h: string, extra: Record<string, string> = {}) => ({ env: { SITE_CLI_HOME: "", HOME: h, USERPROFILE: h, ...extra } });
        const mode = (p: string) => statSync(p).mode & 0o777;

        const plain = join(work, "home-login");
        const login = await cli(["login"], inHome(plain));
        expect(login.code, login.stderr).toBe(0);
        expect(login.out.stateDir).toBe(newDir(plain));
        expect(mode(newDir(plain))).toBe(0o700);
        expect(mode(join(plain, ".site-cli-creator"))).toBe(0o700);
        expect(mode(join(newDir(plain), "session.json"))).toBe(0o600);
        expect(existsSync(join(plain, `.${PLUGIN}`))).toBe(false);
        expect(existsSync(join(plain, `.${PLUGIN}-${skill}`))).toBe(false);

        const fromProfile = join(work, "home-from-profile");
        const carried = await cli(["login", "--from-profile", join(work, "capture-profile")], inHome(fromProfile));
        expect(carried.code, carried.stdout + carried.stderr).toBe(0);
        expect(carried.out.stateDir).toBe(newDir(fromProfile));
        expect(mode(join(newDir(fromProfile), "session.json"))).toBe(0o600);

        // Users of older builds: signed in, with the state in ~/.shop/ (before 0.37.0) or ~/.shop-shop/ (before 0.2.1).
        for (const old of [`.${PLUGIN}`, `.${PLUGIN}-${skill}`]) {
          const upgraded = join(work, `home-upgraded${old}`);
          const oldDir = join(upgraded, old);
          mkdirSync(oldDir, { recursive: true, mode: 0o700 });
          copyFileSync(join(newDir(plain), "session.json"), join(oldDir, "session.json"));
          chmodSync(join(oldDir, "session.json"), 0o600);
          const sub = await cli(["subscription", "show"], inHome(upgraded, { SITE_CLI_NONINTERACTIVE: "1" }));
          expect(sub.code, sub.stderr).toBe(0); // still signed in: without a session this exits 4
          expect(sub.stderr).toContain(newDir(upgraded));
          expect(existsSync(oldDir)).toBe(false);
          expect(mode(newDir(upgraded))).toBe(0o700);
          expect(mode(join(newDir(upgraded), "session.json"))).toBe(0o600);
          const doctor = await cli(["doctor"], inHome(upgraded));
          expect(doctor.out.stateDir).toBe(newDir(upgraded));
          expect(doctor.out.oldStateDir).toBeUndefined();

          // Both exist (an older build ran again): the new one is used, the old one is left alone, and doctor says so.
          mkdirSync(oldDir, { mode: 0o700 });
          writeFileSync(join(oldDir, "session.json"), "{}");
          const again = await cli(["subscription", "show"], inHome(upgraded, { SITE_CLI_NONINTERACTIVE: "1" }));
          expect(again.code, again.stderr).toBe(0);
          expect(readFileSync(join(oldDir, "session.json"), "utf8")).toBe("{}");
          const both = await cli(["doctor"], inHome(upgraded));
          expect(both.out.stateDir).toBe(newDir(upgraded));
          expect(both.out.oldStateDir).toContain(oldDir);
        }
      }, 180_000);
    } else {
      test("there is no login command without a login", async () => {
        const r = await cli(["login"]);
        expect(r.code).toBe(2);
        expect(r.out.error.kind).toBe("input");
      }, 60_000);
    }

    // 3. Task commands ----------------------------------------------------------------------

    test("Task commands read through the chain", async () => {
      const shown = await cli(["subscription", "show"]);
      expect(shown.code, shown.stderr).toBe(0);
      const active = SUBSCRIPTIONS.filter((s) => s.status === "active");
      expect(shown.out).toEqual({
        customer: ACCOUNT.name,
        subscriptions: active.map((s) => ({ name: s.name, status: s.status, since: s.startDate, monthlyDKK: s.price })),
        monthlyTotalDKK: active.reduce((sum, s) => sum + (s.price ?? 0), 0),
      });

      const all = await cli(["subscription", "show", "--all"]);
      expect(all.code, all.stderr).toBe(0);
      expect(all.out.subscriptions.map((s: { name: string }) => s.name)).toEqual(SUBSCRIPTIONS.map((s) => s.name));

      const list = await cli(["invoice", "list"]);
      expect(list.code, list.stderr).toBe(0);
      expect(list.out).toEqual({
        invoices: INVOICES.map((i) => ({ id: i.id, number: i.number, issued: i.issuedAt, due: i.dueDate, amountDKK: i.amountDKK, status: i.status })),
      });

      const invoice = INVOICES[1]!;
      const one = await cli(["invoice", "show", "--id", invoice.id]);
      expect(one.code, one.stderr).toBe(0);
      expect(one.out).toMatchObject({ id: invoice.id, number: invoice.number, issued: invoice.issuedAt, due: null, amountDKK: invoice.amountDKK, status: invoice.status });
      expect(one.out.lines.map((l: { text: string; amountDKK: number }) => [l.text, l.amountDKK])).toEqual(invoice.lines.map((l) => [l.text, l.amountDKK]));

      // An HTML Operation (#102): the notices come only as a server-rendered page, read by the compiled binary.
      const notices = await cli(["notice", "list"]);
      expect(notices.code, notices.stderr).toBe(0);
      expect(notices.out).toEqual({ notices: NOTICES.map((n) => ({ id: n.id, title: n.title, area: n.area, streets: n.streets, startsAt: n.startsAt, when: n.startsText })) });
      const aarhus = await cli(["notice", "list", "--area", "Aarhus C"]);
      expect(aarhus.out.notices.map((n: { id: string }) => n.id)).toEqual(NOTICES.filter((n) => n.area === "Aarhus C").map((n) => n.id));
    }, 120_000);

    test("a write is a dry run without --confirm, and writes once with it", async () => {
      const notes = site.notes().length;
      const writes = writesSeen();
      const dry = await cli(["note", "add", "--text", "x"]);
      expect(dry.code, dry.stderr).toBe(0);
      expect(dry.out).toEqual({ dryRun: true, would: { operation: "addNote", variables: { accountId: ACCOUNT.id, text: "x" } } });
      expect(site.notes().length).toBe(notes);
      expect(writesSeen()).toBe(writes);

      const done = await cli(["note", "add", "--text", "x", "--confirm"]);
      expect(done.code, done.stderr).toBe(0);
      expect(done.out.note).toMatchObject({ text: "x" });
      expect(site.notes().length).toBe(notes + 1);
      expect(site.notes().at(-1)!.text).toBe("x");
      expect(writesSeen()).toBe(writes + 1);
    }, 120_000);

    // 4. input -------------------------------------------------------------------------------

    test("an invoice id that does not exist is input (exit 2), not Drift, and GET /api/invoices/:id is never sent", async () => {
      const before = site.requests().length;
      const r = await cli(["invoice", "show", "--id", "NOPE"]);
      expect(r.code, r.stderr).toBe(2);
      expect(r.out.error.kind).toBe("input");
      expect(r.out.error.message).toContain("invoice list");
      expect(r.out.error.fingerprint).toBeUndefined();
      expect(site.requests().slice(before).some((q) => /^\/api\/invoices\/[^/]+$/.test(q.path))).toBe(false);
    }, 120_000);

    test("an unknown command, an unknown flag or a missing flag is input, and nothing is sent", async () => {
      for (const argv of [["invoice", "pay"], ["subscription", "show", "--nope"], ["invoice", "show"], ["note", "add", "--text", ""]]) {
        const before = site.requests().length;
        const r = await cli(argv);
        expect({ argv, code: r.code }).toEqual({ argv, code: 2 });
        expect(r.out.error.kind).toBe("input");
        expect(r.out.error.next).toContain(`${skill} help`);
        expect(site.requests().length).toBe(before);
      }
    }, 120_000);

    // 5. Drift and outages ---------------------------------------------------------------------

    const DRIFTS: [Drift, string[], string][] = [
      ["rename-field", ["subscription", "show"], `${prefix}listSubscriptions:zod:data.listSubscriptions[].status:invalid_type`],
      ["type-change", ["subscription", "show"], `${prefix}listSubscriptions:zod:data.listSubscriptions[].price:invalid_type`],
      ["remove-rest", ["invoice", "show", "--id", INVOICES[0]!.id], `${prefix}GET /api/invoices/{id}:http::404`],
      ["graphql-validation", ["subscription", "show"], `${prefix}listSubscriptions:graphql:Subscription.price:GRAPHQL_VALIDATION_FAILED`],
      // The first call with variables is rejected: getAccount (login) or listSubscriptions (none: getAccount takes none).
      ["input-rejected", ["subscription", "show"], `${prefix}${auth === "login" ? "getAccount" : "listSubscriptions"}:input-rejected::BAD_USER_INPUT`],
      ["auth", ["subscription", "show"], `${prefix}getAccount:auth::401`],
      // A new layout of a server-rendered page: Drift at the list's container, never an empty list (#102).
      ["html-layout", ["notice", "list"], `${prefix}GET /notices:html:notices:no_match`],
    ];

    for (const [drift, argv, fingerprint] of DRIFTS) {
      test(`drift ${drift}: exit 3 with its Fingerprint, a type-only diff and no site values`, async () => {
        const r = await withDrift(drift, () => cli(argv));
        expect(r.code, r.stderr).toBe(3);
        const e = r.out.error;
        expect(e.kind).toBe("drift");
        expect(e.fingerprint).toBe(fingerprint);
        expectTypeOnlyDiff(e.diff);
        if (drift === "rename-field") expect(e.diff).toContainEqual(expect.objectContaining({ path: "data.listSubscriptions[].status", code: "invalid_type", received: "undefined" }));
        if (drift === "type-change") expect(e.diff).toContainEqual(expect.objectContaining({ path: "data.listSubscriptions[].price", received: "string" }));
        if (drift === "graphql-validation") expect(e.diff).toEqual([{ path: "Subscription.price", code: "GRAPHQL_VALIDATION_FAILED" }]);
        expect(e.next).toContain(`${PLUGIN}-feedback`);
        expect(e.next).toMatch(/^Stop/);
        expect(e).toMatchObject({ version: "0.1.0", os: HOST.platform });
        expect(leaks(r.stdout)).toEqual([]);
      }, 120_000);
    }

    for (const [drift, argv] of [["server-error", ["invoice", "list"]], ["rate-limit", ["subscription", "show"]]] as const) {
      test(`${drift}: exit 5, kind network`, async () => {
        const r = await withDrift(drift, () => cli([...argv]));
        expect(r.code, r.stderr).toBe(5);
        expect(r.out.error.kind).toBe("network");
        expect(r.out.error.blocked).toBe(drift === "rate-limit" ? "rate-limit" : undefined);
        expect(r.out.error.fingerprint).toBeUndefined();
        expect(leaks(r.stdout)).toEqual([]);
      }, 120_000);
    }

    // 7. check ---------------------------------------------------------------------------------

    const readOps = [OPS.getAccount, OPS.listSubscriptions, OPS.listInvoices, OPS.getInvoice, OPS.listNotices];

    test("check: every read Operation is ok, the write is skipped", async () => {
      const r = await cli(["check"]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.out.ok).toBe(true);
      const rows = Object.fromEntries(r.out.operations.map((o: { operation: string; status: string }) => [o.operation, o.status]));
      expect(rows).toEqual({ ...Object.fromEntries(readOps.map((o) => [o, "ok"])), [OPS.addNote]: "skipped" });
    }, 120_000);

    test("check with a drift switch: exit 3 with drifts for exactly the affected Operations", async () => {
      const renamed = await withDrift("rename-field", () => cli(["check"]));
      expect(renamed.code, renamed.stderr).toBe(3);
      expect(renamed.out.error.kind).toBe("drift");
      expect(renamed.out.error.drifts.map((d: { operation: string; fingerprint: string }) => [d.operation, d.fingerprint])).toEqual([
        [OPS.listSubscriptions, `${prefix}listSubscriptions:zod:data.listSubscriptions[].status:invalid_type`],
      ]);
      for (const d of renamed.out.error.drifts) expectTypeOnlyDiff(d.diff);
      expect(leaks(renamed.stdout)).toEqual([]);

      const removed = await withDrift("remove-rest", () => cli(["check"]));
      expect(removed.code, removed.stderr).toBe(3);
      expect(removed.out.error.drifts.map((d: { operation: string; fingerprint: string }) => [d.operation, d.fingerprint])).toEqual([
        [OPS.getInvoice, `${prefix}GET /api/invoices/{id}:http::404`],
      ]);
      expect(leaks(removed.stdout)).toEqual([]);
    }, 120_000);

    test("check --op checks one Operation with its chain, in either name form", async () => {
      for (const op of [OPS.getInvoice, "GET /api/invoices/{id}"]) {
        const r = await cli(["check", "--op", op]);
        expect(r.code, r.stderr).toBe(0);
        expect(r.out.operations.map((o: { operation: string; status: string }) => `${o.operation}:${o.status}`)).toEqual([
          `${OPS.getAccount}:ok`,
          `${OPS.listInvoices}:ok`,
          `${OPS.getInvoice}:ok`,
        ]);
      }
      const drifted = await withDrift("remove-rest", () => cli(["check", "--op", "GET /api/invoices/{id}"]));
      expect(drifted.code).toBe(3);
      expect(drifted.out.error.drifts.map((d: { operation: string }) => d.operation)).toEqual([OPS.getInvoice]);
      const unknown = await cli(["check", "--op", "nope"]);
      expect(unknown.code).toBe(2);
      expect(unknown.out.error.kind).toBe("input");
    }, 120_000);

    test("check --writes drives the trigger in Chrome and never sends the write", async () => {
      const notes = site.notes().length;
      const writes = writesSeen();
      const r = await cli(["check", "--writes"], { timeout: 180_000 });
      expect(r.code, r.stderr).toBe(0);
      const rows = Object.fromEntries(r.out.operations.map((o: { operation: string; status: string }) => [o.operation, o.status]));
      expect(rows).toEqual(Object.fromEntries([...readOps, OPS.addNote].map((o) => [o, "ok"])));
      expect(writesSeen()).toBe(writes);
      expect(site.notes().length).toBe(notes);
    }, 240_000);

    // 8. built-ins ---------------------------------------------------------------------------

    test("help, version and doctor print one JSON document and exit 0", async () => {
      const help = await cli(["help"]);
      expect(help.code, help.stderr).toBe(0);
      expect(help.out.commands.map((c: { name: string; write: boolean }) => [c.name, c.write])).toEqual([
        ["invoice list", false],
        ["invoice show", false],
        ["note add", true],
        ["notice list", false],
        ["subscription show", false],
      ]);
      // Every expected command exports an output schema (#96): help shows its shape.
      const shapes = Object.fromEntries(help.out.commands.map((c: { name: string; output?: string }) => [c.name, c.output]));
      expect(shapes["subscription show"]).toBe("{customer: string, subscriptions: [{name: string, status: string, since: string|null, monthlyDKK: number|null}], monthlyTotalDKK: number}");
      expect(shapes["note add"]).toBe("{note: {id: string, text: string, createdAt: string}}");
      for (const [name, shape] of Object.entries(shapes)) expect(shape, name).toStartWith("{");
      expect(help.out.exitCodes.map((e: { code: number; kind: string }) => `${e.code}:${e.kind}`)).toEqual(["0:ok", "1:bug", "2:input", "3:drift", "4:session", "5:network"]);
      const builtins = help.out.builtins.map((b: { name: string }) => b.name);
      expect(builtins).toEqual(auth === "login" ? ["help", "login", "check", "doctor", "version", "mcp"] : ["help", "check", "doctor", "version", "mcp"]);
      expect(builtins).not.toContain("selftest");

      const version = await cli(["version"]);
      expect(version.code, version.stderr).toBe(0);
      expect(version.out).toEqual({ plugin: PLUGIN, skill, version: "0.1.0" });
      expect((await cli(["--version"])).out).toEqual(version.out);

      const doctor = await cli(["doctor"]);
      expect(doctor.code, doctor.stderr).toBe(0);
      expect(typeof doctor.out).toBe("object");
      expect(JSON.stringify(doctor.out)).toContain(`${skill} check`);
      expect(leaks(doctor.stdout)).toEqual([]);
      expect(doctor.out.stateDir).toBe(home);

      // Without SITE_CLI_HOME: ~/.site-cli-creator/clis/<plugin>/ for a skill named after its plugin, else .../<plugin>-<skill>/ (SPEC §7).
      const fakeHome = join(work, "home-doctor");
      const named = await cli(["doctor"], { env: { SITE_CLI_HOME: "", HOME: fakeHome, USERPROFILE: fakeHome } });
      expect(named.out.stateDir).toBe(join(fakeHome, ".site-cli-creator", "clis", skill === PLUGIN ? PLUGIN : `${PLUGIN}-${skill}`));
    }, 120_000);

    // 6. a bug ---------------------------------------------------------------------------------

    test("mcp serves the same Tasks as tools over stdio: results, dry runs and Drift match the CLI, with no site values in errors", async () => {
      const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } } };
      const call = (id: number, name: string, args: object = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
      const writes = writesSeen();
      const r = await mcp([init, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }, call(3, "subscription_show", { all: true }), call(4, "note_add", { text: "x" })]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.byId.get(1).result.serverInfo).toEqual({ name: skill === PLUGIN ? PLUGIN : `${PLUGIN}-${skill}`, version: "0.1.0" });
      expect(r.byId.get(2).result.tools.map((t: { name: string }) => t.name)).toEqual([
        "invoice_list",
        "invoice_show",
        "note_add",
        "notice_list",
        "subscription_show",
        ...(auth === "login" ? ["login"] : []),
        "check",
        "doctor",
      ]);
      // Each read Task tool advertises its output schema (#96); a write tool advertises none.
      const listed = Object.fromEntries(r.byId.get(2).result.tools.map((t: { name: string }) => [t.name, t]));
      expect(listed.subscription_show.outputSchema.properties.customer).toEqual({ type: "string", minLength: 1 });
      expect(JSON.stringify(listed.subscription_show.outputSchema)).not.toContain("additionalProperties");
      expect("outputSchema" in listed.note_add).toBe(false); // a write tool: its dry run is not its output
      expect(listed.check.outputSchema).toBeUndefined();
      const shown = r.byId.get(3).result;
      expect(shown.isError, JSON.stringify(shown)).toBeUndefined();
      expect(shown.structuredContent).toEqual((await cli(["subscription", "show", "--all"])).out);
      expect(r.byId.get(4).result.structuredContent).toEqual({ dryRun: true, would: { operation: "addNote", variables: { accountId: ACCOUNT.id, text: "x" } } });
      expect(writesSeen()).toBe(writes);

      const drifted = await withDrift("type-change", () => mcp([init, call(5, "subscription_show")]));
      const failed = drifted.byId.get(5).result;
      expect(failed.isError).toBe(true);
      // An error result never claims to match the advertised outputSchema: no structuredContent, the envelope is in the text (#96).
      expect(failed.structuredContent).toBeUndefined();
      const failure = JSON.parse(failed.content[0].text).error;
      expect(failure).toMatchObject({ kind: "drift", fingerprint: `${prefix}listSubscriptions:zod:data.listSubscriptions[].price:invalid_type` });
      expect(failure.next).toContain(`${PLUGIN}-feedback`);
      expect(leaks(drifted.stdout)).toEqual([]);
    }, 120_000);

    test("mcp --http serves the same Tasks remotely: sign-in, Setup page upload, tool call", async () => {
      const password = "e2e-owner-password";
      const remoteHome = mkdtempSync(join(work, "remote-state-"));
      // The suite's own working Session, taken before the server starts; the server gets it by upload.
      if (auth === "login") expect((await cli(["subscription", "show"])).code).toBe(0);
      const sessionText = auth === "login" ? readFileSync(join(home, "session.json"), "utf8") : "";
      const sessionValues = auth === "login" ? Object.values(JSON.parse(sessionText).headers as Record<string, string>) : [];
      // One mode sets the plain password, the other a hash made by the compiled binary, as the Deploy skill says.
      let ownerEnv: Record<string, string> = { OWNER_PASSWORD: password };
      if (auth === "login") {
        const hasher = Bun.spawn([binary, "mcp", "--hash-password"], { env: cliEnv() as Record<string, string>, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
        live.add(hasher);
        hasher.stdin.write(password);
        await hasher.stdin.end();
        const hashed = JSON.parse(await new Response(hasher.stdout).text());
        expect(await hasher.exited).toBe(0);
        live.delete(hasher);
        expect(hashed.OWNER_PASSWORD_HASH).toStartWith("scrypt$");
        ownerEnv = { OWNER_PASSWORD_HASH: hashed.OWNER_PASSWORD_HASH };
      }
      // A start that dies with the port already taken (freePort frees it before this binds) is tried again on a new port.
      const launch = async (port: number) => {
        const base = `http://127.0.0.1:${port}`;
        const proc = Bun.spawn([binary, "mcp", "--http", "--port", String(port)], {
          env: cliEnv({ SITE_CLI_HOME: remoteHome, ...ownerEnv, PUBLIC_URL: base }) as Record<string, string>,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        live.add(proc);
        const stderrText = new Response(proc.stderr).text();
        // Race the wait against the process, so a server that dies at start-up fails at once with its stderr.
        const deadline = Date.now() + 30_000;
        let up = false;
        const died = proc.exited.then(async (code) => {
          if (!up) throw new Error(`the server exited with ${code} before /healthz answered: ${await stderrText}`);
        });
        died.catch(() => {});
        const healthy = (async () => {
          for (;;) {
            if (await fetch(`${base}/healthz`).then((r) => r.ok, () => false)) return;
            if (proc.killed || proc.exitCode !== null) return;
            if (Date.now() > deadline) throw new Error("the server did not answer /healthz in 30 s");
            await Bun.sleep(100);
          }
        })();
        healthy.catch(() => {});
        try {
          await Promise.race([healthy, died]);
        } catch (err) {
          proc.kill("SIGKILL");
          live.delete(proc);
          throw err;
        }
        up = true;
        return { proc, base, stderrText };
      };
      const { proc, base, stderrText } = await withFreePort(launch);
      const bodies: string[] = [];
      let failed = true;
      try {
        const accessToken = await signIn(base, password);
        const call = async (method: string, params?: unknown) => {
          const r = await mcpCall(base, accessToken, method, params);
          expect(r.status, r.text).toBe(200);
          return { ...r.json.result, raw: r.text };
        };
        const names = (await call("tools/list")).tools.map((t: { name: string }) => t.name);
        expect(names).toEqual(["invoice_list", "invoice_show", "note_add", "notice_list", "subscription_show", "check"]);

        const setup = await (await fetch(`${base}/setup`)).text();
        bodies.push(setup);
        if (auth === "login") {
          expect(setup).toContain("Session: missing");
          const stored = await upload(base, password, sessionText);
          bodies.push(stored.text);
          expect(stored.status, stored.text).toBe(200);
          expect(stored.text).toContain("Session stored and checked");
        } else {
          expect(setup).toContain("needs no sign-in");
        }

        const shown = await call("tools/call", { name: "subscription_show", arguments: { all: true } });
        expect(shown.isError, JSON.stringify(shown)).toBeUndefined();
        expect(shown.structuredContent).toEqual((await cli(["subscription", "show", "--all"])).out);

        if (auth === "login") {
          const deleted = await setupAction(base, "delete", password);
          bodies.push(deleted.text);
          expect(deleted.status, deleted.text).toBe(200);
          const gone = await call("tools/call", { name: "subscription_show" });
          bodies.push(gone.raw);
          expect(gone.isError).toBe(true);
          const goneError = JSON.parse(gone.content[0].text).error;
          expect(goneError.kind).toBe("session");
          expect(goneError.next).toContain("/setup");
        }
        failed = false;
      } finally {
        proc.kill("SIGTERM");
        const [stderr, stdout] = await Promise.all([stderrText, new Response(proc.stdout).text()]);
        const code = await proc.exited;
        live.delete(proc);
        bodies.push(stderr, stdout);
        // Only when the try block passed: otherwise this would mask the original error.
        if (!failed) expect(code, stderr).toBe(0);
      }
      for (const body of bodies) {
        expect(leaks(body)).toEqual([]);
        for (const v of sessionValues) expect(body).not.toContain(v);
      }
    }, 120_000);

    test("a crashing command exits 1 with the bug key and a stack of src/-relative frames", async () => {
      const crash = join(cliDir, "src", "commands", "crash-now.ts");
      writeFileSync(
        crash,
        `import { z } from "zod";
import { defineCommand } from "../runtime/command";

function explode(input: { deep?: { value: string } }): string {
  return input.deep!.value.toUpperCase();
}

export default defineCommand({
  name: "crash now",
  summary: "Throws a TypeError (e2e test only)",
  args: z.object({}),
  uses: [],
  run: async () => explode({}),
});
`,
      );
      const bugBinary = join(work, "dist-bug", `${skill}${HOST.exe}`);
      try {
        const regen = await tool("regen.ts", ["--skill-dir", skillDir]);
        expect(regen.code, regen.stderr).toBe(0);
        expect(regen.out.commands.map((c: { name: string }) => c.name)).toContain("crash now");
        mkdirSync(join(work, "dist-bug"), { recursive: true });
        const build = await spawn([BUN, "build.ts", HOST.bunTarget, bugBinary], { cwd: cliDir, env: cleanEnv(), timeout: 240_000 });
        expect(build.code, build.stderr).toBe(0);
      } finally {
        rmSync(crash, { force: true });
        const restored = await tool("regen.ts", ["--skill-dir", skillDir]);
        expect(restored.code, restored.stderr).toBe(0);
        expect(restored.out.commands.length).toBe(5);
      }

      const r = await cli(["crash", "now"], { bin: bugBinary });
      expect(r.code, r.stderr).toBe(1);
      const e = r.out.error;
      expect(e.kind).toBe("bug");
      expect(e.fingerprint).toBe(`${prefix}bug:crash-now:TypeError:commands/crash-now.ts#explode`);
      expect(e.next).toContain(`${PLUGIN}-feedback`);
      expect(e.stack.length).toBeGreaterThan(0);
      expect(e.stack[0]).toMatch(/^commands\/crash-now\.ts(:\d+){0,2}#explode$/);
      for (const frame of e.stack as string[]) {
        expect(frame).toMatch(/^(?:[\w.-]+\/)*[\w.-]+\.ts(?::\d+){0,2}#\S+$|^node_modules\/\S+#\S+$/);
        expect(frame).not.toContain(work);
        expect(frame).not.toMatch(/\$bunfs|~BUN|^\//);
      }
      expect(r.stdout).not.toContain(work);
    }, 600_000);

    test("bot-wall: plain fetch is a bot block (exit 5, #95); rebuilt with transport browser, the same command answers from a Chrome tab (#93)", async () => {
      // Reported as a bot block (#95): network with `blocked`, no Fingerprint, no sign-in spent on it.
      const refused = await withDrift("bot-wall", () => cli(["subscription", "show"]));
      expect(refused.code, refused.stderr).toBe(5);
      expect(refused.out.error).toMatchObject({ kind: "network", blocked: "cloudflare" });
      expect(refused.out.error.fingerprint).toBeUndefined();
      expect(refused.out.error.next).toContain(`${PLUGIN}-feedback`);
      expect(refused.stderr).not.toContain("signing in again");
      expect(leaks(refused.stdout)).toEqual([]);

      const siteFile = join(cliDir, "src", "site.ts");
      const original = readFileSync(siteFile, "utf8");
      const browserBinary = join(work, "dist-browser", `${skill}${HOST.exe}`);
      try {
        writeFileSync(siteFile, original.replace(/(\n[ \t]*needsChrome:[^\n]*\n)/, `$1  transport: "browser",\n`));
        expect(readFileSync(siteFile, "utf8")).toContain('transport: "browser",');
        mkdirSync(join(work, "dist-browser"), { recursive: true });
        const build = await spawn([BUN, "build.ts", HOST.bunTarget, browserBinary], { cwd: cliDir, env: cleanEnv(), timeout: 240_000 });
        expect(build.code, build.stderr).toBe(0);
      } finally {
        writeFileSync(siteFile, original);
      }

      const plain = await cli(["subscription", "show"]);
      expect(plain.code, plain.stderr).toBe(0);
      // auth none: no saved session, so bootstrap runs in the tab, whose page load already took the
      // CSRF cookie: ctx.cookies() must still find it (#95, cold read).
      if (auth === "none") rmSync(join(home, "session.json"), { force: true });
      const walled = await withDrift("bot-wall", () => cli(["subscription", "show"], { bin: browserBinary }));
      expect(walled.code, walled.stderr).toBe(0);
      expect(walled.out).toEqual(plain.out);
      expect((await cli(["doctor"], { bin: browserBinary })).out.transport).toBe("browser");
    }, 600_000);

    test("ua-wall: plain fetch sends a browser user-agent by default, so a wall that refuses Bun/ lets the compiled CLI through (#111)", async () => {
      const plain = await cli(["subscription", "show"]);
      expect(plain.code, plain.stderr).toBe(0);
      const walled = await withDrift("ua-wall", () => cli(["subscription", "show"]));
      expect(walled.code, walled.stderr).toBe(0);
      expect(walled.out).toEqual(plain.out);
    }, 120_000);

    // 9. Capture + draft-contract -----------------------------------------------------------------

    test("capture records a read Task and a write Task as shapes without values; draft-contract drafts from one", async () => {
      const fresh = startFixtureSite({ auth });
      extraSites.push(fresh);
      const scripts = join(work, "scripts");
      mkdirSync(scripts, { recursive: true });
      writeFileSync(join(scripts, "read.ts"), `export default async (page) => {\n  await page.waitForSelector("body[data-state=loaded]", { timeout: 30000 });\n};\n`);
      writeFileSync(
        join(scripts, "write.ts"),
        `export default async (page) => {
  await page.waitForSelector("body[data-state=loaded]", { timeout: 30000 });
  await page.getByLabel("Ny note").fill(${JSON.stringify(NOTE_TEXT)});
  await page.getByRole("button", { name: "Tilføj note" }).click();
  await page.waitForSelector(${JSON.stringify(`#notes li:has-text(${JSON.stringify(NOTE_TEXT)})`)}, { timeout: 30000 });
};
`,
      );
      const start = auth === "login" ? `${fresh.loginUrl}/login?autologin=1` : `${fresh.url}/`;
      const capture = (task: string, script: string, extra: string[] = []) =>
        tool(
          "capture.ts",
          ["--skill-dir", skillDir, "--task", task, "--url", start, "--headless", "--script", join(scripts, script), "--profile", join(work, `profile-${task}`), "--origin", fresh.url, ...extra],
          { env: { SITE_CLI_CHROME: CHROME! }, timeout: 180_000 },
        );
      const filesOf = (task: string) => {
        const dir = join(skillDir, "captures", task);
        return { dir, text: (f: string) => readFileSync(join(dir, f), "utf8") };
      };
      /** Shape files and stdout, minus the temp paths the tool prints. */
      const scanned = (stdout: string, task: string, files: string[]) =>
        [stdout.replaceAll(work, "<work>"), ...files.map((f) => filesOf(task).text(f))].join("\n");

      // A read Task: writes are aborted, sign-in steps (login) go through.
      const notesBefore = fresh.notes().length;
      const read = await capture("subscription-show", "read.ts");
      expect(read.code, JSON.stringify(read.out) + read.stderr).toBe(0);
      const readOps = read.out.operations as { operation: string; effect: string; file: string; loginFlow?: boolean; aborted: number }[];
      for (const name of ["getAccount", "listSubscriptions", "GET /api/invoices", "GET /api/invoices/:id"]) {
        expect(readOps.find((o) => o.operation === name), name).toMatchObject({ effect: "read", aborted: 0 });
      }
      if (auth === "login") {
        expect(readOps.filter((o) => o.loginFlow && o.effect === "write").map((o) => o.operation)).toEqual(["POST /oauth/token", "POST /api/session/post-login"]);
        // The login host's own pages are sign-in steps too, not Operations.
        expect(readOps.filter((o) => o.loginFlow && o.effect === "read").length).toBeGreaterThan(0);
      }
      const readFiles = [...readOps.map((o) => o.file), "index.json"];
      for (const f of readFiles) expect(existsSync(join(filesOf("subscription-show").dir, f)), f).toBe(true);
      const subs = JSON.parse(filesOf("subscription-show").text("listSubscriptions.shape.json"));
      expect(subs.operation).toBe("listSubscriptions");
      expect(subs.kind).toBe("graphql");
      const item = subs.responses[0].body.shape.fields.data.fields.listSubscriptions;
      expect(item.type).toBe("array");
      expect(JSON.stringify(item)).toContain('"price"');
      expect(JSON.stringify(item)).toContain('"number"');
      expect(JSON.parse(filesOf("subscription-show").text("GET-api-invoices-id.shape.json")).operation).toBe("GET /api/invoices/:id");
      expect(leaks(scanned(read.stdout, "subscription-show", readFiles))).toEqual([]);
      expect(fresh.notes().length).toBe(notesBefore);

      // A write Task with --write: the user's one write goes through for real.
      const write = await capture("note-add", "write.ts", ["--write"]);
      expect(write.code, JSON.stringify(write.out) + write.stderr).toBe(0);
      const writeOps = write.out.operations as { operation: string; effect: string; file: string; aborted: number }[];
      expect(writeOps.find((o) => o.operation === "addNote")).toMatchObject({ effect: "write", file: "addNote.shape.json", aborted: 0 });
      expect(write.out.wrote).toBe("addNote");
      expect(fresh.notes().length).toBe(notesBefore + 1);
      expect(fresh.notes().at(-1)!.text).toBe(NOTE_TEXT);
      const add = JSON.parse(filesOf("note-add").text("addNote.shape.json"));
      expect(add.request.variables.fields).toEqual({ accountId: { type: "string" }, text: { type: "string" } });
      expect(add.responses[0].body.shape.fields.data.fields.addNote.fields).toMatchObject({ id: { type: "string" }, text: { type: "string" } });
      const writeFiles = [...writeOps.map((o) => o.file), "index.json"];
      expect(leaks(scanned(write.stdout, "note-add", writeFiles))).toEqual([]);

      // An explore Capture (#84), then split-capture copies one chosen Task's Operations into its own Capture.
      const explored = await tool(
        "capture.ts",
        ["--skill-dir", skillDir, "--explore", "--url", start, "--headless", "--script", join(scripts, "read.ts"), "--profile", join(work, "profile-explore"), "--origin", fresh.url],
        { env: { SITE_CLI_CHROME: CHROME! }, timeout: 180_000 },
      );
      expect(explored.code, JSON.stringify(explored.out) + explored.stderr).toBe(0);
      expect(explored.out).toMatchObject({ task: "explore", explore: true });
      const explorePages = explored.out.pages as { path: string; operations: string[] }[];
      const accountPage = explorePages.find((p) => p.operations.includes("getAccount"));
      expect(accountPage?.operations).toEqual(expect.arrayContaining(["getAccount", "listSubscriptions", "GET /api/invoices"]));
      // Sign-in steps and page loads are never offered as a Task's Operations.
      expect(explorePages.flatMap((p) => p.operations)).not.toContain("POST /oauth/token");
      const exploreFiles = [...(explored.out.operations as { file: string }[]).map((o) => o.file), "index.json"];
      expect(leaks(scanned(explored.stdout, "explore", exploreFiles))).toEqual([]);
      const split = await tool("split-capture.ts", ["--skill-dir", skillDir, "--task", "account-show", "--op", "getAccount"]);
      expect(split.code, JSON.stringify(split.out) + split.stderr).toBe(0);
      expect(split.out).toMatchObject({ task: "account-show", startPath: accountPage!.path, operations: [{ operation: "getAccount", file: "getAccount.shape.json" }] });
      expect(filesOf("account-show").text("getAccount.shape.json")).toBe(filesOf("explore").text("getAccount.shape.json"));

      // draft-contract --out writes a module Bun can import, and never overwrites it.
      const drafts = join(cliDir, "src", "drafts");
      mkdirSync(drafts, { recursive: true });
      try {
        const out = join(drafts, "listSubscriptions.ts");
        const shape = join(filesOf("subscription-show").dir, "listSubscriptions.shape.json");
        const drafted = await tool("draft-contract.ts", [shape, "--out", out]);
        expect(drafted.code, drafted.stderr).toBe(0);
        // The same Operation in the note-add Capture (one page loads everything) is merged in.
        expect(drafted.out).toEqual({ operation: "listSubscriptions", file: out, written: out, mergedFrom: ["captures/note-add/listSubscriptions.shape.json"] });
        const again = await tool("draft-contract.ts", [shape, "--out", out]);
        expect(again.code).toBe(1);
        expect(again.out.error.message).toContain("refusing to overwrite");
        expect(leaks(readFileSync(out, "utf8"))).toEqual([]);
        const op = (await import(out)).default;
        expect(op).toMatchObject({ name: "listSubscriptions", effect: "read" });
        expect(op.graphql).toContain("listSubscriptions(accountId: $accountId)");
        expect(op.variables.safeParse({ accountId: "x" }).success).toBe(true);
        expect(op.variables.safeParse({}).success).toBe(false);
        expect(typeof op.response.safeParse).toBe("function");
      } finally {
        rmSync(drafts, { recursive: true, force: true });
      }
    }, 600_000);

    // 10. install.sh -----------------------------------------------------------------------------

    test("install.sh downloads the public release over HTTPS without gh, installs it and it runs", async () => {
      const fakeBin = join(work, "fake-bin");
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(join(fakeBin, "gh"), FAKE_GH);
      chmodSync(join(fakeBin, "gh"), 0o755);
      const log = join(work, "gh.log");
      const asset = `${skill}-${HOST.platform}${HOST.exe}`;
      const releasePath = `/${REPO}/releases/download/v0.1.0/${asset}`;
      const requests: string[] = [];
      // GitHub answers a release asset with a redirect to its storage; curl must follow it.
      const releases = Bun.serve({
        port: 0,
        fetch(req) {
          const path = new URL(req.url).pathname;
          requests.push(path);
          if (path === releasePath) return Response.redirect(new URL(`/storage/${asset}`, req.url).href, 302);
          if (path === `/storage/${asset}`) return new Response(Bun.file(binary));
          return new Response("Not Found", { status: 404 });
        },
      });
      const sep = process.platform === "win32" ? ";" : ":";
      try {
        const r = await spawn(["bash", join(skillDir, "install.sh")], {
          env: {
            ...cleanEnv(),
            PATH: `${fakeBin}${sep}${process.env.PATH}`,
            SITE_CLI_INSTALL_UNAME: HOST.uname,
            SITE_CLI_INSTALL_BASE_URL: `http://127.0.0.1:${releases.port}`,
            SITE_CLI_CHROME: CHROME!,
            E2E_GH_LOG: log,
          },
          timeout: 120_000,
        });
        expect(r.code, r.stderr).toBe(0);
      } finally {
        releases.stop(true);
      }
      expect(requests).toEqual([releasePath, `/storage/${asset}`]);
      expect(existsSync(log)).toBe(false);
      const installed = join(skillDir, "bin", `${skill}${HOST.exe}`);
      expect(existsSync(installed)).toBe(true);
      expect(statSync(installed).mode & 0o111).not.toBe(0);

      const version = await cli(["version"], { bin: installed });
      expect(version.code, version.stderr).toBe(0);
      expect(version.out).toEqual({ plugin: PLUGIN, skill, version: "0.1.0" });
    }, 180_000);
  });
}
