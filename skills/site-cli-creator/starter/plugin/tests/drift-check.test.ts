import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSkill, classify, discover, fileIssues, fixedIn, isolatedEnv, KILLED, lastingWall, main, planIssues, secretName, sessionText, TIMED_OUT, type Exec, type Result, type Skill } from "../scripts/drift-check";

const tmp = mkdtempSync(join(tmpdir(), "drift-check-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const SKILL: Skill = { plugin: "shop", skill: "shop", dir: "/x", version: "1.2.3", auth: "login", dailyCheck: true };
const FP = "shop:shop:listOrders:zod:items[].price:invalid_type";

/** A plugin root with one CLI skill, plus the Feedback and Deploy skills, which have no CLI. */
function pluginRoot(name: string, auth: "login" | "none", dailyCheck = "true"): string {
  const root = join(tmp, name);
  const skill = join(root, "skills", "shop");
  mkdirSync(join(skill, "cli", "src"), { recursive: true });
  writeFileSync(join(skill, "install.sh"), "");
  writeFileSync(join(skill, "cli", "src", "site.ts"), `export default defineSite({\n  plugin: "shop",\n  skill: "shop",\n  version: "1.2.3",\n  auth: "${auth}" as Auth,\n  needsChrome: false,\n  dailyCheck: ${dailyCheck},\n});\n`);
  for (const other of ["shop-feedback", "shop-deploy"]) mkdirSync(join(root, "skills", other), { recursive: true });
  return root;
}

test("discover finds the CLI skills in skills/*, reading plugin, skill, version and auth", () => {
  const root = pluginRoot("discover", "login");
  expect(discover(root)).toEqual([{ plugin: "shop", skill: "shop", dir: join(root, "skills", "shop"), version: "1.2.3", auth: "login", dailyCheck: true }]);
  // The maintainer's answer when add-skill asked: false keeps the skill out.
  expect(discover(pluginRoot("discover-off", "none", "false"))[0]!.dailyCheck).toBe(false);
  expect(discover(join(tmp, "nothing-here"))).toEqual([]);
});

test("secretName and sessionText", () => {
  expect(secretName({ plugin: "my-shop", skill: "my-shop" })).toBe("SESSION_MY_SHOP_MY_SHOP");
  expect(sessionText('{"headers":{}}')).toBe('{"headers":{}}');
  expect(sessionText(Buffer.from('{"headers":{}}').toString("base64"))).toBe('{"headers":{}}');
  expect(sessionText("")).toBeNull();
  expect(sessionText("not a session")).toBeNull();
});

describe("classify", () => {
  test("exit 0 is ok, counting ok Operations and warnings", () => {
    const o = classify(0, JSON.stringify({ ok: false, operations: [{ status: "ok" }, { status: "ok" }, { status: "skipped" }], warnings: ["x"] }));
    expect(o).toEqual({ result: "ok", detail: "2 Operation(s) ok, 1 not checkable", drifts: [] });
  });

  test("exit 3 is drift with every Fingerprint", () => {
    const o = classify(3, JSON.stringify({ error: { kind: "drift", message: "m", drifts: [{ operation: "listOrders", fingerprint: FP, diff: [{ path: "items[].price" }] }] } }));
    expect(o.result).toBe("drift");
    expect(o.drifts.map((d) => d.fingerprint)).toEqual([FP]);
  });

  test("a check killed by a signal is a crash; a site that blocks the runner is an error to file; a Drift entry with no Fingerprint is counted (review 2)", () => {
    expect(classify(KILLED, "")).toMatchObject({ result: "error", kind: "crash" });
    expect(classify(5, JSON.stringify({ error: { kind: "network", message: "m", blocked: "challenge page" } }))).toMatchObject({ result: "error", kind: "blocked" });
    // a signed-out site's sign-in wall passes with time: a day the site did not answer, never a reason to turn the check off (until it lasts, #218)
    expect(classify(5, JSON.stringify({ error: { kind: "network", message: "m", blocked: "sign-in-wall" } }))).toMatchObject({ result: "network", kind: "sign-in-wall" });
    const mixed = classify(3, JSON.stringify({ error: { kind: "drift", drifts: [{ operation: "a", fingerprint: FP, diff: [] }, { operation: "b", fingerprint: "", diff: [] }] } }));
    expect(mixed).toMatchObject({ result: "drift", unfiled: 1 });
    expect(mixed.drifts.map((d) => d.fingerprint)).toEqual([FP]);
  });

  test("a rate limit (blocked rate-limit) is a day the site did not answer: in the summary only, never filed (#294)", () => {
    const o = classify(5, JSON.stringify({ error: { kind: "network", message: "m", blocked: "rate-limit" } }));
    expect(o).toMatchObject({ result: "network", kind: "rate-limit" });
    expect(planIssues(SKILL, o, [], undefined, [], "acme/shop-plugin")).toEqual([]);
  });

  test("a check killed by its time limit is an error to file once (a hang every day must be seen), and Drift with no Fingerprint is an error (review 1, 3)", () => {
    expect(classify(124, "")).toMatchObject({ result: "error", kind: "timeout" });
    expect(classify(3, "not json")).toMatchObject({ result: "error", kind: "drift" });
  });

  test.each([
    [4, "session", "session"],
    [5, "network", "network"],
    [1, "bug", "error"],
    [2, "input", "error"],
  ])("exit %i (%s) → %s", (code, kind, result) => {
    expect(classify(code as number, JSON.stringify({ error: { kind, message: "m" } })).result).toBe(result as Result);
  });

  test("a crash with no JSON is an error", () => {
    expect(classify(139, "Segmentation fault")).toMatchObject({ result: "error", kind: "bug" });
  });
});

describe("planIssues", () => {
  const drift = classify(3, JSON.stringify({ error: { kind: "drift", drifts: [{ operation: "listOrders", fingerprint: FP, diff: [{ path: "items[].price", expected: "number", received: "string" }] }] } }));

  test("drift: titled with the Fingerprint exactly (as the Feedback skill titles it), label drift, type-only diff in the body", () => {
    const [p] = planIssues(SKILL, drift, [], "https://run/1", [], "acme/shop-plugin");
    expect(p).toMatchObject({ title: FP, labels: ["drift"] });
    expect(p!.existing).toBeUndefined();
    expect(p!.body).toContain('"received": "string"');
    expect(p!.body).toContain("Run: https://run/1");
  });

  test("an open issue with the same title is reused, not filed again; of several, the oldest, as the Feedback skill picks (review 2)", () => {
    expect(planIssues(SKILL, drift, [{ number: 7, title: FP, state: "OPEN" }], undefined, [], "acme/shop-plugin")[0]!.existing).toBe(7);
    expect(planIssues(SKILL, drift, [{ number: 12, title: FP, state: "OPEN" }, { number: 10, title: FP, state: "OPEN" }], undefined, [], "acme/shop-plugin")[0]!.existing).toBe(10);
  });

  test("a closed one whose fix shipped at or below this version: a new issue that links it (it came back)", () => {
    const [p] = planIssues(SKILL, drift, [], undefined, [{ number: 3, title: FP, state: "CLOSED", labels: [{ name: "fixed-in:v1.2.0" }] }], "acme/shop-plugin");
    expect(p!.existing).toBeUndefined();
    expect(p!.body).toContain("reported before in #3");
  });

  test("a closed one whose fix is merged but not released (no fixed-in), or released above this version, stands for it", () => {
    expect(planIssues(SKILL, drift, [], undefined, [{ number: 3, title: FP, state: "CLOSED", labels: [] }], "acme/shop-plugin")[0]!.existing).toBe(3);
    expect(planIssues(SKILL, drift, [], undefined, [{ number: 4, title: FP, state: "CLOSED", labels: [{ name: "fixed-in:v1.3.0" }] }], "acme/shop-plugin")[0]!.existing).toBe(4);
    // A released fix above this version stands however long ago it was closed: the check runs an older binary.
    const now = Date.parse("2026-12-18T05:00:00Z");
    expect(planIssues(SKILL, drift, [], undefined, [{ number: 4, title: FP, state: "CLOSED", closedAt: "2026-11-01T00:00:00Z", labels: [{ name: "fixed-in:v1.3.0" }] }], "acme/shop-plugin", now)[0]!.existing).toBe(4);
  });

  test("several closed ones are judged as the Feedback skill does: by the most recently closed, against the highest fixed-in (review 1)", () => {
    // #3 was closed long ago without a fix (a duplicate); #7, closed last, shipped the fix in 1.2.0, the version checked: it came back.
    const closed = [
      { number: 3, title: FP, state: "CLOSED" as const, closedAt: "2026-01-01T00:00:00Z", labels: [] },
      { number: 7, title: FP, state: "CLOSED" as const, closedAt: "2026-06-01T00:00:00Z", labels: [{ name: "fixed-in:v1.2.0" }] },
    ];
    const now = Date.parse("2026-06-05T00:00:00Z");
    const [p] = planIssues(SKILL, drift, [], undefined, closed, "acme/shop-plugin", now);
    expect(p!.existing).toBeUndefined();
    expect(p!.body).toContain("reported before in #7");
    // The most recently closed one has no fixed-in yet (closed hours ago): its fix is on the way, nothing new.
    const pending = [{ ...closed[1]!, closedAt: "2026-06-04T12:00:00Z", labels: [] }, { ...closed[0]!, labels: [{ name: "fixed-in:v1.0.0" }] }];
    expect(planIssues(SKILL, drift, [], undefined, pending, "acme/shop-plugin", now)[0]!.existing).toBe(7);
  });

  test("a Drift issue closed without a fixed-in label stands for it for 24 hours, then a new issue links it (review 3, cph-activities#319)", () => {
    const now = Date.parse("2026-12-18T05:00:00Z");
    // Closed by hand as a blip 10 hours ago: a Drift seen once more right after is not filed again.
    const blip = [{ number: 7, title: FP, state: "CLOSED" as const, closedAt: "2026-12-17T19:00:00Z", labels: [] }];
    expect(planIssues(SKILL, drift, [], undefined, blip, "acme/shop-plugin", now)[0]!.existing).toBe(7);
    // Closed two days ago and still drifting: no release follows a close without a fix, so the Drift is live again.
    for (const closedAt of ["2026-12-16T13:25:00Z", "2026-09-01T00:00:00Z"]) {
      const [p] = planIssues(SKILL, drift, [], undefined, [{ ...blip[0]!, closedAt }], "acme/shop-plugin", now);
      expect(p!.existing).toBeUndefined();
      // A stuck release looks the same from here: the body says the close had no released fix, so `fix` checks the release first.
      expect(p!.body).toContain("This Drift was reported before in #7, closed without a released fix, and has come back.");
    }
  });

  test("a check: or ci-session: issue closed in the last 14 days is not filed again; an older one is (review 3)", () => {
    const now = Date.parse("2026-11-17T00:00:00Z");
    const blocked = classify(5, JSON.stringify({ error: { kind: "network", blocked: "wall" } }));
    const title = "check: shop:shop: the daily check failed (blocked)";
    expect(planIssues(SKILL, blocked, [], undefined, [{ number: 5, title, state: "CLOSED", closedAt: "2026-11-12T00:00:00Z" }], "acme/shop-plugin", now)[0]!.existing).toBe(5);
    expect(planIssues(SKILL, blocked, [], undefined, [{ number: 5, title, state: "CLOSED", closedAt: "2026-10-01T00:00:00Z" }], "acme/shop-plugin", now)[0]!.existing).toBeUndefined();
  });

  test("fixedIn reads a fixed-in:vX.Y.Z label", () => {
    expect(fixedIn({ number: 1, title: "", state: "CLOSED", labels: [{ name: "drift" }, { name: "fixed-in:v2.0.0" }] })).toBe("2.0.0");
    expect(fixedIn({ number: 1, title: "", state: "CLOSED", labels: [{ name: "drift" }] })).toBeNull();
  });

  test("session: a ci-session issue that says how to make a CI sign-in of its own and store it as the secret", () => {
    const [p] = planIssues(SKILL, classify(4, JSON.stringify({ error: { kind: "session" } })), [], undefined, [], "acme/shop-plugin");
    expect(p!.labels).toEqual(["ci-session"]);
    // In a subshell, so SITE_CLI_HOME never stays set in the maintainer's shell after the dir is gone (review 2).
    expect(p!.body).toContain('(cd skills/shop && export SITE_CLI_HOME="$(mktemp -d)" && bin/shop login && gh secret set SESSION_SHOP_SHOP --repo acme/shop-plugin < "$SITE_CLI_HOME/session.json"; rm -rf "$SITE_CLI_HOME")');
  });

  test("blocked: a check: issue that says the runner is refused, so the maintainer can turn the skill's daily check off (review 2)", () => {
    const [p] = planIssues(SKILL, classify(5, JSON.stringify({ error: { kind: "network", blocked: "challenge page" } })), [], undefined, [], "acme/shop-plugin");
    expect(p).toMatchObject({ title: "check: shop:shop: the daily check failed (blocked)", labels: ["bug"] });
    expect(p!.body).toContain("dailyCheck: false");
    // A wall that is the runner's address: the workflow passes the repository secret SITE_CLI_PROXY to the check (#245).
    expect(p!.body).toContain("`SITE_CLI_PROXY` repository secret");
  });

  test("a sign-in wall that lasted: a check: issue that says the site may now want a sign-in, not to turn the check off (#218)", () => {
    const wall = classify(5, JSON.stringify({ error: { kind: "network", blocked: "sign-in-wall" } }));
    const now = Date.parse("2026-11-17T05:20:00Z");
    expect(lastingWall(SKILL, wall, { "shop:shop": "2026-11-16T12:00:00Z" }, now)).toBe(wall);
    const lasting = lastingWall(SKILL, wall, { "shop:shop": "2026-11-16T05:30:00Z" }, now);
    const [p] = planIssues(SKILL, lasting, [], undefined, [], "acme/shop-plugin");
    expect(p).toMatchObject({ title: "check: shop:shop: the daily check failed (sign-in-wall)", labels: ["bug"] });
    expect(p!.body).toContain("sign-in page on every run since 2026-11-16T05:30:00Z");
    expect(p!.body).toContain("`blocked:sign-in-wall`");
    expect(p!.body).not.toContain("dailyCheck: false");
  });

  test("Imunify360 refuses some of the runners' addresses, not the CLI: a day the site did not answer, until every run for three days met it", () => {
    const wall = classify(5, JSON.stringify({ error: { kind: "network", message: "m", blocked: "imunify360" } }));
    expect(wall).toMatchObject({ result: "network", kind: "imunify360" });
    const now = Date.parse("2026-11-17T05:20:00Z");
    // Two unlucky addresses in a row are no lasting refusal.
    expect(lastingWall(SKILL, wall, { "shop:shop:imunify360": "2026-11-16T05:20:00Z" }, now)).toBe(wall);
    // A row of the other kind is not its own, either way round.
    const walls: Record<string, string> = { "shop:shop": "2026-11-10T05:20:00Z" };
    expect(lastingWall(SKILL, wall, walls, now)).toBe(wall);
    expect(walls).toEqual({ "shop:shop:imunify360": "2026-11-17T05:20:00.000Z" });
    const signIn = classify(5, JSON.stringify({ error: { kind: "network", blocked: "sign-in-wall" } }));
    expect(lastingWall(SKILL, signIn, { "shop:shop:imunify360": "2026-11-10T05:20:00Z" }, now)).toBe(signIn);
    const [p] = planIssues(SKILL, lastingWall(SKILL, wall, { "shop:shop:imunify360": "2026-11-14T05:30:00Z" }, now), [], undefined, [], "acme/shop-plugin");
    expect(p).toMatchObject({ title: "check: shop:shop: the daily check failed (blocked)", labels: ["bug"] });
    expect(p!.body).toContain("dailyCheck: false");
  });

  test("a bare 403 on a skill with no sign-in is a possible block of the runner's address: held back while a walls file is in use, filed as its Drift after three days; every other auth Drift stays Drift (#299)", () => {
    const NONE: Skill = { ...SKILL, auth: "none" };
    const FP403 = "shop:shop:GET /api/items/{id}:auth::403";
    const check = (...fps: string[]) => classify(3, JSON.stringify({ error: { kind: "drift", message: "m", drifts: fps.map((fingerprint, i) => ({ operation: `op${i}`, fingerprint, diff: [] })) } }));
    const now = Date.parse("2026-11-17T05:20:00Z");
    // A day the site did not answer: summary only, and the row starts.
    const walls: Record<string, string> = {};
    const day = lastingWall(NONE, check(FP403), walls, now);
    expect(day).toMatchObject({ result: "network", kind: "http-403" });
    expect(walls).toEqual({ "shop:shop:http-403": "2026-11-17T05:20:00.000Z" });
    expect(planIssues(NONE, day, [], undefined, [], "acme/shop-plugin")).toEqual([]);
    // Two days in a row are no lasting block.
    expect(lastingWall(NONE, check(FP403), { "shop:shop:http-403": "2026-11-15T05:20:00Z" }, now)).toMatchObject({ result: "network", kind: "http-403" });
    // The CLI's Drift stands for a 401, a redirect, UNAUTHENTICATED, a 403 beside other Drift or beside an entry with no Fingerprint; each ends the row.
    for (const o of [check("shop:shop:GET /api/items/{id}:auth::401"), check("shop:shop:GET /api/items/{id}:auth::redirect"), check("shop:shop:listOrders:auth::UNAUTHENTICATED"), check(FP403, FP), check(FP403, "")]) {
      const w: Record<string, string> = { "shop:shop:http-403": "2026-11-10T05:20:00Z" };
      expect(lastingWall(NONE, o, w, now)).toBe(o);
      expect(w).toEqual({});
    }
    // A login skill's 403 after a fresh sign-in stays Drift.
    const login = check(FP403);
    expect(lastingWall(SKILL, login, {}, now)).toBe(login);
    // Without a walls file from earlier runs (no --walls, an evicted cache), it is Drift at once, and no row starts.
    const plain = check(FP403);
    const none: Record<string, string> = {};
    expect(lastingWall(NONE, plain, none, now, false)).toBe(plain);
    expect(none).toEqual({});
    // Three days: its Drift issue, titled with the Fingerprint, label drift, with a note on how to tell Drift from the runner's address.
    const lasting = lastingWall(NONE, check(FP403), { "shop:shop:http-403": "2026-11-14T05:30:00Z" }, now);
    expect(lasting).toMatchObject({ result: "drift", kind: "http-403" });
    const [p] = planIssues(NONE, lasting, [], undefined, [], "acme/shop-plugin", now);
    expect(p).toMatchObject({ title: FP403, labels: ["drift"] });
    expect(p!.existing).toBeUndefined();
    expect(p!.body).toContain("on every run since 2026-11-14T05:30:00Z");
    expect(p!.body).toContain("runner's address");
    expect(p!.body).toContain("skills/shop/bin/shop check");
    expect(p!.body).toContain("`fix` mode");
    expect(p!.body).toContain("`SITE_CLI_PROXY` repository secret");
    expect(p!.body).toContain("dailyCheck: false");
    // A bot wall's (blocked) issue keeps its own text.
    expect(planIssues(NONE, classify(5, JSON.stringify({ error: { kind: "network", blocked: "challenge page" } })), [], undefined, [], "acme/shop-plugin")[0]!.body).not.toContain("403");
  });

  test("a bare 403 that lasted is filed as its Drift, never under the (blocked) check: title that another wall's issue holds (#299, review)", () => {
    const NONE: Skill = { ...SKILL, auth: "none" };
    const FP403 = "shop:shop:GET /api/items/{id}:auth::403";
    const now = Date.parse("2026-11-17T05:20:00Z");
    const lasting = lastingWall(NONE, classify(3, JSON.stringify({ error: { kind: "drift", message: "m", drifts: [{ operation: "op0", fingerprint: FP403, diff: [] }] } })), { "shop:shop:http-403": "2026-11-14T05:30:00Z" }, now);
    const wall = "check: shop:shop: the daily check failed (blocked)";
    const plans = planIssues(NONE, lasting, [{ number: 5, title: wall, state: "OPEN" }], undefined, [{ number: 6, title: wall, state: "CLOSED", closedAt: "2026-11-16T00:00:00Z", labels: [] }], "acme/shop-plugin", now);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ title: FP403, labels: ["drift"] });
    expect(plans[0]!.existing).toBeUndefined();
  });

  test("a bare 403 that lasted keeps Drift's fix tracking: an open issue or an unreleased fix stands for it, a released fix that did not work gets a new issue that links it (#299, review)", () => {
    const NONE: Skill = { ...SKILL, auth: "none" };
    const FP403 = "shop:shop:GET /api/items/{id}:auth::403";
    const now = Date.parse("2026-11-17T05:20:00Z");
    const lasting = lastingWall(NONE, classify(3, JSON.stringify({ error: { kind: "drift", message: "m", drifts: [{ operation: "op0", fingerprint: FP403, diff: [] }] } })), { "shop:shop:http-403": "2026-11-14T05:30:00Z" }, now);
    expect(planIssues(NONE, lasting, [{ number: 7, title: FP403, state: "OPEN" }], undefined, [], "acme/shop-plugin", now)[0]!.existing).toBe(7);
    expect(planIssues(NONE, lasting, [], undefined, [{ number: 4, title: FP403, state: "CLOSED", closedAt: "2026-11-10T00:00:00Z", labels: [{ name: "fixed-in:v1.3.0" }] }], "acme/shop-plugin", now)[0]!.existing).toBe(4);
    const [back] = planIssues(NONE, lasting, [], undefined, [{ number: 3, title: FP403, state: "CLOSED", closedAt: "2026-11-16T00:00:00Z", labels: [{ name: "fixed-in:v1.2.3" }] }], "acme/shop-plugin", now);
    expect(back).toMatchObject({ title: FP403, labels: ["drift"] });
    expect(back!.existing).toBeUndefined();
    expect(back!.body).toContain("reported before in #3");
    expect(back!.body).toContain("has come back");
  });

  test("a secret the workflow does not pass, or one with no session in it, is said in the issue itself", () => {
    const [issue] = planIssues(SKILL, { result: "error", detail: "drift-check.yml does not pass the skill's session", drifts: [], kind: "secret" }, [], undefined, [], "acme/shop-plugin");
    expect(issue!.body).toContain("drift-check.yml does not pass the skill's session");
    expect(issue!.body).not.toContain("Run it locally");
  });

  test("ok, network, no-session and install file nothing", () => {
    for (const result of ["ok", "network", "no-session", "install", "off"] as const) {
      expect(planIssues(SKILL, { result, detail: "", drifts: [] }, [], undefined, [], "acme/shop-plugin")).toEqual([]);
    }
  });
});

describe("checkSkill", () => {
  const calls: string[][] = [];
  const exec = (answers: Record<string, { code: number; stdout?: string }>): Exec => (cmd, opts) => {
    calls.push(cmd);
    expect(opts?.isolated).toBe(true);
    if (cmd[0] === "bash") return { code: answers.install?.code ?? 0, stdout: "", stderr: "install.sh: release v9 still being built" };
    expect(opts!.env!.SITE_CLI_NONINTERACTIVE).toBe("1");
    expect(readFileSync(join(opts!.env!.SITE_CLI_HOME!, "session.json"), "utf8")).toBe('{"headers":{}}');
    return { code: answers.check!.code, stdout: answers.check!.stdout ?? "", stderr: "" };
  };

  test("a skill whose site.ts says dailyCheck: false is left out before anything runs", () => {
    calls.length = 0;
    expect(checkSkill({ ...SKILL, dailyCheck: false }, { SESSION_SHOP_SHOP: '{"headers":{}}' }, exec({}))).toMatchObject({ result: "off", detail: "skipped: dailyCheck is false in site.ts" });
    expect(calls).toEqual([]);
  });

  test("a login skill without its secret is skipped before anything is installed", () => {
    calls.length = 0;
    expect(checkSkill(SKILL, {}, exec({}), {}).result).toBe("no-session");
    expect(calls).toEqual([]);
  });

  // The workflow passes each secret by name, an unset one as "": a variable that is not there at all was never passed.
  test("in GitHub Actions, a login skill whose secret the workflow does not pass is an error, never skipped in silence (#184)", () => {
    calls.length = 0;
    const missing = checkSkill(SKILL, {}, exec({}), { GITHUB_ACTIONS: "true" });
    expect(missing).toMatchObject({ result: "error", kind: "secret" });
    expect(missing.detail).toContain("SESSION_SHOP_SHOP: ${{ secrets.SESSION_SHOP_SHOP }}");
    expect(checkSkill(SKILL, {}, exec({}), { GITHUB_ACTIONS: "true", SESSION_SHOP_SHOP: "" }).result).toBe("no-session");
    expect(checkSkill({ ...SKILL, dailyCheck: false }, {}, exec({}), { GITHUB_ACTIONS: "true" }).result).toBe("off");
    expect(calls).toEqual([]);
  });

  test("install.sh gets the job's read-only GH_TOKEN (a private repo's release needs gh); the check never does (review 1)", () => {
    const seen: { cmd: string[]; env?: Record<string, string> }[] = [];
    const tokenExec: Exec = (cmd, opts) => {
      seen.push({ cmd, env: opts?.env });
      return cmd[0] === "bash" ? { code: 0, stdout: "", stderr: "" } : { code: 0, stdout: '{"ok":true,"operations":[]}', stderr: "" };
    };
    checkSkill({ ...SKILL, auth: "none" }, {}, tokenExec, { GH_TOKEN: "ghs_job" });
    expect(seen[0]!.env?.GH_TOKEN).toBe("ghs_job");
    expect(seen[1]!.env?.GH_TOKEN).toBeUndefined();
  });

  test("a malformed session secret is not a missing one: it is named and turns the run red (review 3)", () => {
    expect(checkSkill(SKILL, { SESSION_SHOP_SHOP: "/Users/me/.shop/session.json" }, (() => ({ code: 0, stdout: "", stderr: "" })) as Exec)).toMatchObject({ result: "error", kind: "secret" });
  });

  test("ACCOUNT_<PLUGIN>_<SKILL> picks the account of a CI login with several (review 3)", () => {
    const seen: string[][] = [];
    const e: Exec = (cmd) => (seen.push(cmd), cmd[0] === "bash" ? { code: 0, stdout: "", stderr: "" } : { code: 0, stdout: '{"ok":true,"operations":[]}', stderr: "" });
    checkSkill(SKILL, { SESSION_SHOP_SHOP: '{"headers":{}}', ACCOUNT_SHOP_SHOP: "A-2" }, e);
    expect(seen.at(-1)).toEqual(["/x/bin/shop", "check", "--account", "A-2"]);
  });

  test("a failed install is recorded as install", () => {
    expect(checkSkill(SKILL, { SESSION_SHOP_SHOP: '{"headers":{}}' }, exec({ install: { code: 1 } }))).toMatchObject({ result: "install", detail: "install.sh: release v9 still being built" });
  });

  test("the session goes into a temp SITE_CLI_HOME and check runs read-only", () => {
    calls.length = 0;
    const o = checkSkill(SKILL, { SESSION_SHOP_SHOP: '{"headers":{}}' }, exec({ check: { code: 0, stdout: '{"ok":true,"operations":[]}' } }));
    expect(o.result).toBe("ok");
    expect(calls.at(-1)).toEqual(["/x/bin/shop", "check"]);
  });
});

test("isolatedEnv drops the job's secrets and keeps the rest", () => {
  expect(isolatedEnv({ PATH: "/bin", HOME: "/h", SECRETS_JSON: "{}", GH_TOKEN: "t", GITHUB_TOKEN: "t", SESSION_SHOP_SHOP: "s", X: undefined })).toEqual({ PATH: "/bin", HOME: "/h" });
});

test("isolatedEnv keeps SITE_CLI_PROXY: the check goes through the proxy the workflow passes from its secret (#245)", () => {
  expect(isolatedEnv({ PATH: "/bin", SITE_CLI_PROXY: "http://u:p@proxy.example:3128" })).toEqual({ PATH: "/bin", SITE_CLI_PROXY: "http://u:p@proxy.example:3128" });
});

test("fileIssues opens only what is not open yet and returns every number", () => {
  const opened: string[][] = [];
  const exec: Exec = (cmd) => {
    opened.push(cmd);
    return { code: 0, stdout: "https://github.com/acme/shop-plugin/issues/42\n", stderr: "" };
  };
  const n = fileIssues([{ title: "a", labels: ["drift"], body: "b", existing: 7 }, { title: "c", labels: ["drift"], body: "d" }], "acme/shop-plugin", exec, false, () => {});
  expect(n).toEqual([7, 42]);
  expect(opened).toEqual([["gh", "issue", "create", "--repo", "acme/shop-plugin", "--title", "c", "--body-file", "-", "--label", "drift"]]);
});

test("main: a failed install, or a skill whose check crashes, turns the run red; the other skills are still checked (review 1)", () => {
    const root = pluginRoot("main-red", "none");
    mkdirSync(join(root, "skills", "shop2", "cli", "src"), { recursive: true });
    writeFileSync(join(root, "skills", "shop2", "install.sh"), "");
    writeFileSync(join(root, "skills", "shop2", "cli", "src", "site.ts"), 'export default defineSite({\n  plugin: "shop",\n  skill: "shop2",\n  version: "1.2.3",\n  auth: "none" as Auth,\n});\n');
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      const checked: string[] = [];
      const crashing: Exec = (cmd) => {
        if (cmd[0] === "bash") return { code: 0, stdout: "", stderr: "" };
        checked.push(cmd[0]!);
        if (cmd[0]!.endsWith("/shop")) throw new Error("ENOENT: no binary");
        return { code: 0, stdout: '{"ok":true,"operations":[]}', stderr: "" };
      };
      const summary = join(tmp, "summary-red.md");
      expect(main(["--root", root, "--repo", "acme/shop-plugin", "--dry-run"], crashing, { GITHUB_STEP_SUMMARY: summary })).toBe(1);
      expect(checked).toHaveLength(2);
      expect(readFileSync(summary, "utf8")).toContain("| shop | 1.2.3 | error |");
      expect(readFileSync(summary, "utf8")).toContain("| shop2 | 1.2.3 | ok |");
      const halfDrift: Exec = (cmd) =>
        cmd[0] === "bash" ? { code: 0, stdout: "", stderr: "" } : { code: 3, stdout: JSON.stringify({ error: { kind: "drift", drifts: [{ operation: "a", fingerprint: FP, diff: [] }, { operation: "b", fingerprint: "", diff: [] }] } }), stderr: "" };
      expect(main(["--root", root, "--repo", "acme/shop-plugin", "--dry-run"], halfDrift, {})).toBe(1);
      const noInstall: Exec = (cmd) => (cmd[0] === "bash" ? { code: 1, stdout: "", stderr: "no release" } : { code: 0, stdout: '{"ok":true,"operations":[]}', stderr: "" });
      expect(main(["--root", root, "--repo", "acme/shop-plugin", "--dry-run"], noInstall, {})).toBe(1);
      // A malformed session secret turns the run red too (review 3).
      const login = pluginRoot("main-bad-secret", "login");
      expect(main(["--root", login, "--repo", "acme/shop-plugin", "--dry-run"], noInstall, { SESSION_SHOP_SHOP: "not json" })).toBe(1);
    } finally {
      err.mockRestore();
    }
  });

test("main: a login skill without its secret is a notice and the run stays green; Drift opens its issue and the summary lists both", () => {
  const login = pluginRoot("main-login", "login");
  const notices: string[] = [];
  const log = spyOn(console, "log").mockImplementation((m: string) => void notices.push(m));
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    const summary = join(tmp, "summary-login.md");
    expect(main(["--root", login, "--repo", "acme/shop-plugin"], () => ({ code: 1, stdout: "", stderr: "" }), { GITHUB_STEP_SUMMARY: summary })).toBe(0);
    expect(notices.join("\n")).toContain("the secret SESSION_SHOP_SHOP is not set");
    expect(readFileSync(summary, "utf8")).toContain("| shop | 1.2.3 | no-session |");

    const open = pluginRoot("main-none", "none");
    const created: string[][] = [];
    const exec: Exec = (cmd) => {
      if (cmd[0] === "bash") return { code: 0, stdout: "", stderr: "" };
      if (cmd[0] === "gh" && cmd[2] === "list") return { code: 0, stdout: "[]", stderr: "" };
      if (cmd[0] === "gh") {
        created.push(cmd);
        return { code: 0, stdout: "https://github.com/acme/shop-plugin/issues/9\n", stderr: "" };
      }
      return { code: 3, stdout: JSON.stringify({ error: { kind: "drift", drifts: [{ operation: "listOrders", fingerprint: FP, diff: [] }] } }), stderr: "" };
    };
    const summary2 = join(tmp, "summary-none.md");
    expect(main(["--root", open, "--repo", "acme/shop-plugin"], exec, { GITHUB_STEP_SUMMARY: summary2 })).toBe(0);
    expect(created.map((c) => c[c.indexOf("--title") + 1])).toEqual([FP]);
    expect(readFileSync(summary2, "utf8")).toContain("| shop | 1.2.3 | drift | 1 Operation(s) drifted: listOrders | #9 |");
  } finally {
    log.mockRestore();
    err.mockRestore();
  }
});

test("main: every gh call has a time limit, and a gh call its limit killed turns the run red (#186)", () => {
  const root = pluginRoot("main-gh-timeout", "none");
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    const gh: { cmd: string[]; timeoutMs?: number }[] = [];
    const exec: Exec = (cmd, opts = {}) => {
      if (cmd[0] === "bash") return { code: 0, stdout: "", stderr: "" };
      if (cmd[0] === "gh") {
        gh.push({ cmd, timeoutMs: opts.timeoutMs });
        return cmd[2] === "list" ? { code: 0, stdout: "[]", stderr: "" } : { code: TIMED_OUT, stdout: "", stderr: "" };
      }
      return { code: 3, stdout: JSON.stringify({ error: { kind: "drift", drifts: [{ operation: "listOrders", fingerprint: FP, diff: [] }] } }), stderr: "" };
    };
    const summary = join(tmp, "summary-gh-timeout.md");
    expect(main(["--root", root, "--repo", "acme/shop-plugin"], exec, { GITHUB_STEP_SUMMARY: summary })).toBe(1);
    expect(gh.map((g) => g.cmd[2])).toEqual(["list", "create"]);
    for (const g of gh) expect(g.timeoutMs).toBe(60_000);
    expect(readFileSync(summary, "utf8")).toContain("(issue not filed: see the run log)");
    expect(err.mock.calls.flat().join("\n")).toContain("gh issue create timed out");
  } finally {
    err.mockRestore();
  }
});

test("main: a sign-in wall seen on every run for a day is filed once as a check: issue; a shorter row, or one a run got past, is not (#218)", () => {
  const root = pluginRoot("main-wall", "none");
  const walls = join(tmp, "walls", "walls.json");
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    const wall = { code: 5, stdout: JSON.stringify({ error: { kind: "network", message: "m", blocked: "sign-in-wall" } }), stderr: "" };
    let answer = wall;
    const created: string[][] = [];
    const exec: Exec = (cmd) => {
      if (cmd[0] === "bash") return { code: 0, stdout: "", stderr: "" };
      if (cmd[0] === "gh" && cmd[2] === "list") return { code: 0, stdout: "[]", stderr: "" };
      if (cmd[0] === "gh") {
        created.push(cmd);
        return { code: 0, stdout: "https://github.com/acme/shop-plugin/issues/9\n", stderr: "" };
      }
      return answer;
    };
    const args = ["--root", root, "--repo", "acme/shop-plugin", "--walls", walls];
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
    const plant = (since: string) => (mkdirSync(join(tmp, "walls"), { recursive: true }), writeFileSync(walls, JSON.stringify({ "shop:shop": since })));
    const titles = () => created.map((c) => c[c.indexOf("--title") + 1]);
    // Walled on every run since yesterday's: the site now wants a sign-in for the content, which no later day makes up for.
    plant(hoursAgo(23));
    const summary = join(tmp, "summary-wall.md");
    expect(main(args, exec, { GITHUB_STEP_SUMMARY: summary })).toBe(0);
    expect(titles()).toEqual(["check: shop:shop: the daily check failed (sign-in-wall)"]);
    expect(created[0]).toContain("bug");
    expect(readFileSync(summary, "utf8")).toContain("| shop | 1.2.3 | error |");
    // Walled since a few hours ago only (a manual run): still a day the site did not answer.
    created.length = 0;
    plant(hoursAgo(3));
    expect(main(args, exec, {})).toBe(0);
    expect(created).toEqual([]);
    // A run that gets past the wall ends the row.
    answer = { code: 0, stdout: '{"ok":true,"operations":[]}', stderr: "" };
    expect(main(args, exec, {})).toBe(0);
    expect(JSON.parse(readFileSync(walls, "utf8"))).toEqual({});
    // The first walled run after it files nothing and starts a new row from now.
    answer = wall;
    expect(main(args, exec, {})).toBe(0);
    expect(created).toEqual([]);
    expect(Date.now() - Date.parse(JSON.parse(readFileSync(walls, "utf8"))["shop:shop"])).toBeLessThan(60_000);
  } finally {
    err.mockRestore();
  }
});

test("main: a bare 403 on a skill with no sign-in, while a walls file is in use, opens no issue: only the summary, until every run for three days met it, then its Drift issue (#299)", () => {
  const root = pluginRoot("main-403", "none");
  const dir = join(tmp, "walls-403");
  const walls = join(dir, "walls.json");
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    const FP403 = "shop:shop:GET /api/items/{id}:auth::403";
    const forbidden = { code: 3, stdout: JSON.stringify({ error: { kind: "drift", message: "m", drifts: [{ operation: "GET /api/items/:id", fingerprint: FP403, diff: [] }] } }), stderr: "" };
    const created: string[][] = [];
    const bodies: string[] = [];
    const exec: Exec = (cmd, opts = {}) => {
      if (cmd[0] === "bash") return { code: 0, stdout: "", stderr: "" };
      if (cmd[0] === "gh" && cmd[2] === "list") return { code: 0, stdout: "[]", stderr: "" };
      if (cmd[0] === "gh") {
        created.push(cmd);
        bodies.push(opts.stdin ?? "");
        return { code: 0, stdout: "https://github.com/acme/shop-plugin/issues/9\n", stderr: "" };
      }
      return forbidden;
    };
    const args = ["--root", root, "--repo", "acme/shop-plugin", "--walls", walls];
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
    const plant = (since: string) => (mkdirSync(dir, { recursive: true }), writeFileSync(walls, JSON.stringify({ "shop:shop:http-403": since })));
    const titles = () => created.map((c) => c[c.indexOf("--title") + 1]);
    const summary = join(tmp, "summary-403.md");
    // A walls file from an earlier run.
    mkdirSync(dir, { recursive: true });
    writeFileSync(walls, "{}");
    expect(main(args, exec, { GITHUB_STEP_SUMMARY: summary })).toBe(0);
    expect(created).toEqual([]);
    expect(readFileSync(summary, "utf8")).toContain("| shop | 1.2.3 | network |");
    expect(Date.now() - Date.parse(JSON.parse(readFileSync(walls, "utf8"))["shop:shop:http-403"])).toBeLessThan(60_000);
    plant(hoursAgo(48));
    expect(main(args, exec, {})).toBe(0);
    expect(created).toEqual([]);
    plant(hoursAgo(69));
    expect(main(args, exec, {})).toBe(0);
    expect(titles()).toEqual([FP403]);
    expect(created[0]).toContain("drift");
    expect(bodies[0]).toContain("runner's address");
    expect(bodies[0]).toContain("`SITE_CLI_PROXY` repository secret");
  } finally {
    err.mockRestore();
  }
});

test("main: without a walls file from earlier runs (no --walls, a cache GitHub evicted, a file that does not parse) a bare 403 on a skill with no sign-in is Drift at once (#299, review)", () => {
  const root = pluginRoot("main-403-nowalls", "none");
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    const FP403 = "shop:shop:GET /api/items/{id}:auth::403";
    const forbidden = { code: 3, stdout: JSON.stringify({ error: { kind: "drift", message: "m", drifts: [{ operation: "GET /api/items/:id", fingerprint: FP403, diff: [] }] } }), stderr: "" };
    const created: string[][] = [];
    const bodies: string[] = [];
    const exec: Exec = (cmd, opts = {}) => {
      if (cmd[0] === "bash") return { code: 0, stdout: "", stderr: "" };
      if (cmd[0] === "gh" && cmd[2] === "list") return { code: 0, stdout: "[]", stderr: "" };
      if (cmd[0] === "gh") {
        created.push(cmd);
        bodies.push(opts.stdin ?? "");
        return { code: 0, stdout: "https://github.com/acme/shop-plugin/issues/9\n", stderr: "" };
      }
      return forbidden;
    };
    const args = ["--root", root, "--repo", "acme/shop-plugin"];
    const titles = () => created.map((c) => c[c.indexOf("--title") + 1]);
    // No --walls.
    expect(main(args, exec, {})).toBe(0);
    expect(titles()).toEqual([FP403]);
    expect(created[0]).toContain("drift");
    expect(bodies[0]).not.toContain("runner's address");
    // A file that is not there.
    const gone = join(tmp, "walls-403-gone", "walls.json");
    expect(main([...args, "--walls", gone], exec, {})).toBe(0);
    expect(titles()).toEqual([FP403, FP403]);
    expect(created[1]).toContain("drift");
    expect(JSON.parse(readFileSync(gone, "utf8"))).toEqual({});
    // A file that does not parse.
    const broken = join(tmp, "walls-403-broken", "walls.json");
    mkdirSync(join(tmp, "walls-403-broken"), { recursive: true });
    writeFileSync(broken, '{"shop:shop:http-403":"2026-');
    expect(main([...args, "--walls", broken], exec, {})).toBe(0);
    expect(titles()).toEqual([FP403, FP403, FP403]);
    // The file the second run wrote holds the next one back.
    expect(main([...args, "--walls", gone], exec, {})).toBe(0);
    expect(created).toHaveLength(3);
    expect(Object.keys(JSON.parse(readFileSync(gone, "utf8")))).toEqual(["shop:shop:http-403"]);
  } finally {
    err.mockRestore();
  }
});

test("main: a walls file that does not parse starts a new row instead of failing every later run; --dry-run never writes it (review)", () => {
  const root = pluginRoot("main-wall-broken", "none");
  const dir = join(tmp, "walls-broken");
  const walls = join(dir, "walls.json");
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    const exec: Exec = (cmd) => {
      if (cmd[0] === "bash") return { code: 0, stdout: "", stderr: "" };
      return { code: 5, stdout: JSON.stringify({ error: { kind: "network", message: "m", blocked: "sign-in-wall" } }), stderr: "" };
    };
    const args = ["--root", root, "--repo", "acme/shop-plugin", "--walls", walls];
    mkdirSync(dir, { recursive: true });
    // A run cancelled while writing it leaves it truncated.
    writeFileSync(walls, '{"shop:shop":"2026-');
    expect(main([...args, "--dry-run"], exec, {})).toBe(0);
    expect(readFileSync(walls, "utf8")).toBe('{"shop:shop":"2026-');
    expect(main(args, exec, {})).toBe(0);
    expect(Date.now() - Date.parse(JSON.parse(readFileSync(walls, "utf8"))["shop:shop"])).toBeLessThan(60_000);
  } finally {
    err.mockRestore();
  }
});
