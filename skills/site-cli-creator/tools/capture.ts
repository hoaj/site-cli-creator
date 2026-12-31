#!/usr/bin/env bun
// bun tools/capture.ts --skill-dir <dir> --task <slug> | --explore --url <start> [--write] [--write-op <op>]
//   [--allow-read <op>]... [--block <part>]... [--script <file.ts>] [--profile <dir>] [--headless] [--origin <url>] [--login-host <host>]...
// The Capture tool (SPEC §3 step 2): drives Chrome while the user performs one
// Task and writes shapes only to <skill>/captures/<task>/. Raw traffic stays in
// memory and is never written anywhere. A read Task aborts every write on every
// host except sign-in steps, and drops what a page sends over a WebSocket after a
// click, key press or submit; --write lets the Task's one write through. --explore
// records a read-only walk through the site before the Tasks are known, into
// <skill>/captures/explore/, with the Operations each page called.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { BrowserContext, Page, Request, WebSocketRoute } from "playwright-core";
import { parseFlags, requireKebab } from "./lib/args";
import { allowReadFlags, allowReadLost, BLOCKED_HINT, captureHints, persistedAborted, persistedHint, scriptFailure, unanswered, unansweredHint, type EarlierOperation } from "./lib/capture-hints";
import { writeJson } from "./lib/manifests";
import { slugHint } from "./lib/linked-slugs";
import { EXPLORE, failedCapture, markers, shapeFileNames, type CaptureEntry } from "./lib/operation-shape";
import { fail, firstLine, progress, runTool } from "./lib/output";
import { toolCommand } from "./lib/paths";
import { blockedBy, isStreamType, CaptureRecorder, type Planned } from "./lib/recorder";
import { abortedElsewhere, deniedCalls, LoadLog, pageAnswer, refusedPage, type Answered, type PageAnswer } from "./lib/refused-page";
import { parseHttpUrl, parseOrigin } from "./lib/scaffold";
import { parseJson, redactPath } from "./lib/shape";
import { loginHostName } from "../starter/skill/cli/src/runtime/site";
import { WEBMCP_FLAG, type PageTool } from "../starter/skill/cli/src/runtime/webmcp";

const USAGE =
  "bun tools/capture.ts --skill-dir <dir> --task <slug> | --explore --url <start> [--write] [--write-op <op>] [--allow-read <op>] [--block <part>] [--script <file.ts>] [--profile <dir>] [--headless] [--origin <url>] [--login-host <host>]";

const NOTES = [
  "--script <file.ts> must `export default async (page) => { ... }` (page is a Playwright Page). The tool has already opened --url (and followed its redirects, to a login host too) when the function is called; the calls the page makes while it loads have usually answered by then, so start by waiting for an element, not a response; the Capture stops when it resolves. Drive the page with real input (page.click, page.fill, page.press, locators), not element.click() inside page.evaluate: --write counts only real clicks, key presses and submits. A guard the page needs from its first load on (URLs it must never request) is --block, not a page.route in the script. A blocked URL the page's own scripts need can be answered inside the page: page.route(<url>, (r) => r.fulfill(...)), then page.reload(); the request never reaches the site.",
  "Without --script, Chrome opens headed: the user performs the Task, then closes the Task window or presses Enter in the terminal. The Capture ends when no window on the site is left open (windows on other sites, such as a shop the page opened, close with it); a tab the site opened on its own hosts keeps it going. SIGINT or SIGTERM (kill -INT <pid>; stderr prints the pid) is a clean stop that still writes the Capture: use it to end a Capture you run in the background.",
  "--explore records no Task: the user walks through every page worth a command (submitting a form only to show a write; every write is aborted), and the Capture goes to <skill-dir>/captures/explore/ with the Operations each page called (pages). split-capture.ts then copies each chosen read Task's Operations into its own captures/<task>/.",
  "Hosts are host names without scheme or port (login.example.com).",
  "The profile (~/.site-cli-creator/profile/ by default) keeps cookies between Captures; pass --profile <empty dir> to see a site set its cookies from scratch. The Capture turns off page preloading in the profile it uses, and it stays off.",
];

const SETTLE_MS = 5_000;

type PageSummary = { path: string; document?: string; operations: string[] };

/**
 * The pages of an explore Capture in the order they were first seen, each with the calls that could be
 * a Task's Operation (no sign-in steps, server actions or RSC streams). A page's own load is its
 * `document` when it answered HTML: an HTML Operation when the page itself carries the data (a site
 * with no JSON calls), else page chrome. A call that shares a page load's name (a call to its own
 * path, #271) is listed with its shape file.
 */
function pageSummary(entries: CaptureEntry[]): PageSummary[] {
  const pages = new Map<string, PageSummary>();
  const page = (path: string) => pages.get(path) ?? pages.set(path, { path, operations: [] }).get(path)!;
  const loads = new Set(entries.filter((e) => e.navigation).map((e) => e.operation));
  for (const e of entries) {
    if (e.loginFlow || e.serverAction || e.rsc) continue;
    if (e.navigation) {
      if (!e.html) continue;
      for (const path of e.pages ?? []) {
        const p = page(path);
        p.document ??= e.operation;
      }
      continue;
    }
    for (const path of e.pages ?? []) {
      const ops = page(path).operations;
      const name = loads.has(e.operation) ? `${e.operation} (${e.file})` : e.operation;
      if (!ops.includes(name)) ops.push(name);
    }
  }
  return [...pages.values()].map(({ path, document, operations }) => ({ path, ...(document ? { document } : {}), operations }));
}

type SiteHints = { origin?: string; auth?: "login" | "none"; loginHosts: string[]; tokenRequest?: string | RegExp; headers?: string[] };

/** Origin, login hosts, a login skill's tokenRequest and the names of its `headers` from the skill's site.ts, when it can be loaded. */
async function siteHints(skillDir: string): Promise<SiteHints> {
  const file = join(skillDir, "cli", "src", "site.ts");
  if (!existsSync(file)) return { loginHosts: [] };
  try {
    const site = (await import(pathToFileURL(file).href)).default as {
      origin?: unknown;
      auth?: unknown;
      login?: { hosts?: unknown; tokenRequest?: unknown };
      headers?: unknown;
    };
    const hosts = Array.isArray(site?.login?.hosts) ? site.login.hosts.filter((h): h is string => typeof h === "string") : [];
    const origin = typeof site?.origin === "string" && /^https?:\/\//.test(site.origin) ? site.origin : undefined;
    const token = site?.login?.tokenRequest;
    const tokenRequest = site?.auth === "login" && (typeof token === "string" || token instanceof RegExp) ? token : undefined;
    const headers = site?.headers && typeof site.headers === "object" ? Object.keys(site.headers) : [];
    const auth = site?.auth === "login" || site?.auth === "none" ? site.auth : undefined;
    return { origin, auth, loginHosts: hosts, headers, ...(tokenRequest !== undefined ? { tokenRequest } : {}) };
  } catch (error) {
    progress(`site.ts not loaded (${(error as Error).message}); using --url's origin`);
    return { loginHosts: [] };
  }
}

async function launch(profile: string, headless: boolean): Promise<BrowserContext> {
  // Loaded only here: --help and a bad flag need no Playwright.
  const { chromium } = await import("playwright-core");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  // Preloading off (#126): Chrome makes Speculation Rules prefetches and prerenders itself, where no route can
  // abort them (--block, a read Task's writes), so the profile's "Preload pages" setting is "no preloading".
  // A Preferences file that is no JSON object goes to Preferences.bad, as Chrome itself moves it, and the profile
  // starts from empty settings.
  const prefsFile = join(profile, "Default", "Preferences");
  let prefs: { net?: Record<string, unknown> } = {};
  if (existsSync(prefsFile)) {
    const read = parseJson(readFileSync(prefsFile, "utf8"));
    if (read.ok && read.value && typeof read.value === "object" && !Array.isArray(read.value)) prefs = read.value;
    else {
      renameSync(prefsFile, `${prefsFile}.bad`);
      progress(`${prefsFile} is no JSON object: moved to Preferences.bad, as Chrome does with such a file, and the profile starts from empty settings`);
    }
  }
  writeJson(prefsFile, { ...prefs, net: { ...prefs.net, network_prediction_options: 2 } });
  const executablePath = process.env.SITE_CLI_CHROME;
  try {
    return await chromium.launchPersistentContext(profile, {
      ...(executablePath ? { executablePath } : { channel: "chrome" }),
      headless,
      viewport: headless ? undefined : null,
      serviceWorkers: "block",
      // No SharedWorkers (#90): neither routeWebSocket nor page.on("websocket") sees a socket one opens. WebMCP on (#247):
      // the tools a page registers are listed (watchTools) also where the site's origin trial does not reach.
      args: ["--disable-shared-workers", WEBMCP_FLAG],
      // SIGINT and SIGTERM stop the Capture cleanly (watchStop): the browser closes after the shapes are written.
      handleSIGINT: false,
      handleSIGTERM: false,
    });
  } catch (error) {
    fail(`could not start Google Chrome: ${firstLine((error as Error).message)}`);
  }
}

/** How often a headed Capture reminds stderr that it is still recording (SITE_CLI_CAPTURE_HINT_MS overrides). */
const HINT_MS = Number(process.env.SITE_CLI_CAPTURE_HINT_MS) || 30_000;

/** How long the start page may take to load: on some pages `load` never fires (a map, a widget or a stylesheet that never answers, #230). */
const LOAD_MS = 10_000;

/** How long a failed --script waits for the stop its failure may come from (the Task window closing). */
const STOP_GRACE_MS = 1_000;

/** `stoppedBy` is set the moment the Capture stops, before `reason`'s callbacks run. */
type Stop = { reason: Promise<string>; readonly stoppedBy?: string; dispose(): void };

/**
 * What ends a Capture besides a --script finishing: the browser closing; the last window on the
 * recorded hosts closing (the Task window, the first page, counts even when it had left them), even
 * while windows on other sites (a shop the page opened) stay open: capture.ts closes those. A tab the
 * site opened on its own hosts keeps the Capture going after the first one closes. SIGINT or SIGTERM,
 * a clean stop that still writes the Capture (how an agent ends a Capture it runs in the
 * background); and Enter in the terminal.
 */
function watchStop(context: BrowserContext, first: Page, inScope: (url: string) => boolean, interactive: boolean): Stop {
  let stoppedBy: string | undefined;
  let resolveReason!: (reason: string) => void;
  const reason = new Promise<string>((resolve) => (resolveReason = resolve));
  const done = (why: string) => {
    stoppedBy ??= why;
    resolveReason(stoppedBy);
  };
  context.on("close", () => done("browser closed"));
  const onPageClose = (closed: Page, lastUrl: string) => {
    const open = context.pages().filter((p) => p !== closed && !p.isClosed());
    // The Task goes on in another window on the site (a tab it opened): keep recording.
    if (open.some((p) => inScope(p.url()))) return;
    if (closed === first || inScope(lastUrl)) done("task window closed");
  };
  const watch = (page: Page) => {
    let lastUrl = page.url();
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) lastUrl = frame.url();
    });
    page.on("close", () => onPageClose(page, lastUrl));
  };
  for (const page of context.pages()) watch(page);
  context.on("page", watch);
  const onSignal = (signal: NodeJS.Signals) => done(signal);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const onData = (chunk: Buffer) => {
    if (chunk.toString().includes("\n")) done("enter");
  };
  if (interactive && process.stdin.readable) process.stdin.on("data", onData);
  let hint: ReturnType<typeof setInterval> | undefined;
  if (interactive) {
    hint = setInterval(() => {
      const n = context.pages().filter((p) => !p.isClosed()).length;
      progress(
        `still recording: ${n} window${n === 1 ? "" : "s"} open; close the site's windows (windows on other sites close with them), press Enter here, or run: kill -INT ${process.pid}`,
      );
    }, HINT_MS);
  }
  return {
    reason,
    get stoppedBy() {
      return stoppedBy;
    },
    dispose() {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      process.stdin.off("data", onData);
      if (hint) clearInterval(hint);
    },
  };
}

async function loadScript(file: string): Promise<(page: Page) => Promise<void>> {
  const path = resolve(file);
  if (!existsSync(path)) fail(`no such script: ${path}`);
  let mod: { default?: unknown };
  try {
    mod = await import(pathToFileURL(path).href);
  } catch (error) {
    // A build error is an AggregateError whose message only counts the errors; show them.
    const inner = (error as { errors?: unknown[] }).errors ?? [];
    const details = inner.map((e) => String((e as Error)?.message ?? e)).slice(0, 3);
    fail(`could not load --script ${path}: ${[(error as Error).message, ...details].join("; ")}`);
  }
  if (typeof mod.default !== "function") fail(`${path} must export default async (page) => {...}`);
  return mod.default as (page: Page) => Promise<void>;
}

/**
 * A page load's answer, read from the moment it answers. The body stays in memory. A challenge whose script
 * reloads at once can still lose its body before Chromium gives it: that load is `unread`, unknown (#162).
 * When its headers already name the wall, the body is not awaited: one whose page load never finishes never
 * comes, and the calls that page sent are still the wall's (#219).
 */
async function readPageAnswer(req: Request): Promise<PageAnswer | undefined> {
  const response = await req.response();
  if (!response) return undefined;
  const headers = await response.headersArray();
  const byHeaders = pageAnswer(response.status(), headers, undefined);
  if (byHeaders.blocked) return byHeaders;
  const body = (await response.body().catch(() => undefined))?.toString("utf8");
  return pageAnswer(response.status(), headers, body);
}

/** The files of an earlier Capture in `dir`: its shape files and index.json. */
function captureFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".shape.json") || f === "index.json");
}

/** The earlier Capture's Operations as its shape files hold them; a file that does not parse counts for nothing. */
function earlierOperations(dir: string): (Answered & EarlierOperation)[] {
  return captureFiles(dir)
    .filter((f) => f.endsWith(".shape.json"))
    .flatMap((f) => {
      try {
        const op = JSON.parse(readFileSync(join(dir, f), "utf8"));
        return typeof op?.operation === "string" && Array.isArray(op.responses) ? [op as Answered & EarlierOperation] : [];
      } catch {
        return [];
      }
    });
}

/**
 * What the earlier Capture's index.json says for allowReadLost: the write it let through (`wrote`), by name, and the
 * --allow-read flags it was given (`allowRead`, undefined for an older Capture), and whether its --script failed
 * (`scriptFailed`, #281); nothing when it does not parse.
 */
function earlierIndex(dir: string): { wrote: string[]; allowRead?: string[]; scriptFailed?: true } {
  try {
    const { wrote, allowRead, scriptFailed } = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) ?? {};
    return {
      wrote: typeof wrote === "string" ? wrote.split(", ") : [],
      ...(Array.isArray(allowRead) && allowRead.every((a) => typeof a === "string") ? { allowRead } : {}),
      ...(scriptFailed === true ? { scriptFailed } : {}),
    };
  } catch {
    return { wrote: [] };
  }
}

function clearPreviousCapture(dir: string): void {
  for (const f of captureFiles(dir)) rmSync(join(dir, f));
}

/** The Operations the skill's index.json files list, for shapeFileNames: the Task's own earlier Capture, and every other one whose --script did not fail. */
function skillEntries(skillDir: string, task: string): { earlier: CaptureEntry[]; others: CaptureEntry[] } {
  const captures = join(skillDir, "captures");
  const entries = (dir: string, anyway: boolean): CaptureEntry[] => {
    try {
      const index = JSON.parse(readFileSync(join(captures, dir, "index.json"), "utf8"));
      if (!anyway && index?.scriptFailed === true) return [];
      return (Array.isArray(index?.operations) ? index.operations : []).filter((e: any) => [e?.file, e?.method, e?.host, e?.path].every((v) => typeof v === "string"));
    } catch {
      return [];
    }
  };
  const dirs = existsSync(captures) ? readdirSync(captures).filter((d) => d !== task) : [];
  return { earlier: entries(task, true), others: dirs.flatMap((d) => entries(d, false)) };
}

type Options = {
  skillDir: string;
  explore: boolean;
  task: string;
  startUrl: string;
  script?: (page: Page) => Promise<void>;
  origin: string;
  loginHosts: string[];
  /** false when site.ts says auth: "none": no host is a sign-in suspect (#272). */
  signIn: boolean;
  tokenRequest?: string | RegExp;
  /** The header names site.ts `headers` sends. */
  siteHeaders: string[];
  write: boolean;
  writeOp?: string;
  allowRead: string[];
  block: string[];
  profile: string;
  headless: boolean;
  /** This Capture's flags again, its paths absolute so they run from any folder, without --write (#249 `next`). */
  rerun: string[];
};

async function parseOptions(argv: string[]): Promise<Options> {
  const { values } = parseFlags(
    argv,
    {
      "skill-dir": { type: "string", required: true, help: "the CLI skill's folder; the Capture goes to <skill-dir>/captures/<task>/" },
      task: { type: "string", help: "the Task's slug, kebab-case (subscription-show); required unless --explore" },
      explore: {
        type: "boolean",
        help: "no Task yet: record a read-only walk through the site into captures/explore/, grouped by the page that made each call, to pick Tasks from",
      },
      url: { type: "string", required: true, help: "the page the Task starts from" },
      write: {
        type: "boolean",
        help: "a write Task: one write goes through for real, the first after the user's first click, key press or submit (writes the page fires on its own while loading are aborted)",
      },
      "write-op": { type: "string", help: "with --write: the write that may go through, as the Capture names it (a GraphQL operationName or REST `METHOD /path`)" },
      "allow-read": {
        type: "string",
        multiple: true,
        help: "a non-GET request that only reads (a POST search, a persisted GraphQL query), as a GraphQL operationName or a part of host/path: it goes through instead of being aborted",
      },
      block: {
        type: "string",
        multiple: true,
        help: "a part of a URL the Capture never requests (host/path?query, no scheme: /api/, .json, ?format=), on any host and from the first page load on: aborted before any other rule, not recorded, listed in blockedRequests (robots.txt Disallow rules, without * or $)",
      },
      script: { type: "string", help: "a module that drives the page instead of a person (see notes)" },
      profile: {
        type: "string",
        help: "Chrome profile dir (default ~/.site-cli-creator/profile/); the Capture turns off page preloading in it (Chrome's Preload pages setting), so --block and a read Task's aborts hold",
      },
      headless: { type: "boolean", help: "no visible window; only useful with --script" },
      origin: { type: "string", help: "record calls to this origin instead of site.ts's, for this Capture only (an API on another domain is a CLI skill of its own: add-skill --origin, reference/contracts.md, API on another host)" },
      "login-host": { type: "string", multiple: true, help: "a login host not yet in site.ts; its requests are sign-in steps" },
    },
    USAGE,
    0,
    NOTES,
  );
  const skillDir = resolve(values["skill-dir"]);
  if (!existsSync(skillDir)) fail(`no such skill dir: ${skillDir}`);
  const explore = values.explore;
  if (explore && values.task) fail("--explore records no Task: leave out --task (the Capture goes to captures/explore/)");
  if (explore && (values.write || values["write-op"])) fail("--explore is read-only: capture a write Task on its own with --task <slug> --write");
  if (!explore && !values.task) fail(`missing --task (or --explore)\nusage: ${USAGE}`);
  const task = explore ? EXPLORE : requireKebab("task", values.task as string);
  if (!explore && task === EXPLORE) fail(`the slug "${EXPLORE}" is reserved for --explore: name the Task (subscription-show)`);
  const startUrl = parseHttpUrl(values.url, "url").href;
  const block = values.block.map((p) => p.trim().replace(/^https?:\/\//, ""));
  if (block.some((p) => !p)) fail("--block needs a part of a URL (/api/, .json, ?format=)");
  const pattern = block.find((p) => p.includes("*") || p.endsWith("$"));
  if (pattern) fail(`--block ${pattern} is a robots.txt pattern, not a part of a URL: drop the * and a trailing $ (for /*?format= pass ?format=, for /*.json$ pass .json)`);
  const hit = blockedBy(startUrl, block);
  if (hit) fail(`--url matches --block ${hit}: the Capture could never open its start page`);
  const script = values.script ? await loadScript(values.script) : undefined;

  const site = await siteHints(skillDir);
  const origin = values.origin ? parseOrigin(values.origin) : (site.origin ?? new URL(startUrl).origin);
  const loginHosts = [...site.loginHosts, ...values["login-host"]].map(loginHostName);
  if (values["write-op"] && !values.write) fail("--write-op needs --write");
  const profile = resolve(values.profile ?? join(homedir(), ".site-cli-creator", "profile"));
  const rerun = [
    ...["--skill-dir", skillDir],
    ...(explore ? ["--explore"] : ["--task", task]),
    ...["--url", startUrl],
    ...values["allow-read"].flatMap((a) => ["--allow-read", a]),
    ...block.flatMap((b) => ["--block", b]),
    ...(values.script ? ["--script", resolve(values.script)] : []),
    ...(values.profile ? ["--profile", profile] : []),
    ...(values.headless ? ["--headless"] : []),
    ...(values.origin ? ["--origin", values.origin] : []),
    ...values["login-host"].flatMap((h) => ["--login-host", h]),
  ];
  return {
    skillDir,
    explore,
    task,
    startUrl,
    script,
    origin,
    loginHosts,
    signIn: site.auth !== "none",
    tokenRequest: site.tokenRequest,
    siteHeaders: site.headers ?? [],
    write: values.write,
    writeOp: values["write-op"],
    allowRead: values["allow-read"],
    block,
    profile,
    headless: values.headless,
    rerun,
  };
}

/** Whether a request is a tab's own page load, not a frame's. */
function isPageLoad(req: Request): boolean {
  try {
    return req.isNavigationRequest() && req.frame() === req.frame().page().mainFrame();
  } catch {
    return false; // a service worker's request has no frame
  }
}

/** The tab a request was sent from, or undefined for a service worker's request. */
function tabOf(req: Request): Page | undefined {
  try {
    return req.frame().page();
  } catch {
    return undefined; // a service worker's request has no frame
  }
}

/** The tab's page the request was sent from; a page load belongs to the page it loads. */
function pageUrl(req: Request): string | undefined {
  if (isPageLoad(req)) return req.url();
  try {
    return req.frame().page().url();
  } catch {
    return undefined; // a service worker's request has no frame
  }
}

type Recording = {
  loadLog: LoadLog;
  /** Hosts a write was aborted on that may be sign-in hosts (recorder.signInSuspect), each named on stderr once. */
  suspects: ReadonlySet<string>;
  /** Prints `<line>, N times in all` for each line `once` printed that came again (#90). */
  repeats(): void;
  /** Waits for the requests still under way, up to SETTLE_MS, and records nothing more after that. */
  settle(): Promise<void>;
};

/** Sends every request the context makes through the recorder, aborting the writes it refuses. */
async function attachRecorder(context: BrowserContext, recorder: CaptureRecorder): Promise<Recording> {
  const plans = new WeakMap<Request, Planned | null>();
  /** Paths of server actions already explained on stderr. */
  const hintedActions = new Set<string>();
  const suspects = new Set<string>();
  const aborted = new WeakSet<Request>();
  const pending = new Set<Promise<void>>();
  /** In-scope requests sent but not yet finished or failed. */
  const inflight = new Set<Request>();
  /** The keys (`plan.calls[].key`) of the Operations that got an answer in this Capture: what tells a long poll's next round (#317). */
  const answered = new Set<string>();
  /** Requests sent after an earlier call of each of their Operations had answered: a long poll's next round when never answered (#317). */
  const repeats = new WeakSet<Request>();
  /** Requests whose answer is a stream (isStreamType). */
  const streams = new WeakSet<Request>();
  /** How many page loads each tab has started, and how many it had when each call was sent: a call cancelled by a later one is not the page's own cancel (#317). */
  const loads = new WeakMap<Page, number>();
  const sentOn = new WeakMap<Request, number>();
  let open = true;
  const loadLog = new LoadLog();
  /** The answer of each page load the refusal rule reads, read as it answers. */
  const pageAnswers = new WeakMap<Request, Promise<PageAnswer | undefined>>();
  /** Each tab's current page load's answer, when the refusal rule reads that page load. */
  const tabAnswers = new WeakMap<Page, Promise<PageAnswer | undefined>>();
  /** The answer of the page load each call was sent from (#159). */
  const sentFrom = new WeakMap<Request, Promise<PageAnswer | undefined>>();
  /** How often each line `once` printed came: one a page sends again and again (an analytics POST) is printed once, then counted (#90). */
  const said = new Map<string, number>();
  const once = (line: string) => {
    const n = (said.get(line) ?? 0) + 1;
    said.set(line, n);
    if (n === 1) progress(line);
  };
  const planOf = (req: Request): Planned | null => {
    if (!plans.has(req)) {
      plans.set(
        req,
        recorder.plan({
          method: req.method(),
          url: req.url(),
          headers: req.headers(),
          postData: req.postDataBuffer(),
          resourceType: req.resourceType(),
          page: pageUrl(req),
          tab: tabOf(req),
        }),
      );
    }
    return plans.get(req) ?? null;
  };
  const track = (req: Request, work: () => Promise<void>) => {
    if (!open) return;
    const p = work()
      .catch(() => {})
      .finally(() => inflight.delete(req));
    pending.add(p);
    p.finally(() => pending.delete(p));
  };

  // --write lets through the first write after a real click, key press or submit in the page that sends it;
  // a new main-frame document starts that tab over, so writes a page fires on its own while loading are aborted.
  await context.exposeBinding("__siteCliGesture", (source) => recorder.noteGesture(source.page));
  await context.addInitScript(() => {
    for (const type of ["pointerdown", "keydown", "submit"]) {
      addEventListener(
        type,
        (event) => {
          if (event.isTrusted) (window as unknown as { __siteCliGesture?: () => void }).__siteCliGesture?.();
        },
        true,
      );
    }
  });
  context.on("request", (req) => {
    if (req.redirectedFrom() && recorder.blockedRedirect({ method: req.method(), url: req.url() })) {
      once(`a redirect reached a --block URL, which Chrome follows before the tool can abort it: ${req.method()} ${new URL(req.url()).hostname}`);
    }
    // Here, not in the route handler: a page load that follows a redirect (a site handing sign-in to its
    // login host) never reaches the route handler, and a write aborted there later is a sign-in suspect.
    if (isPageLoad(req)) {
      recorder.notePageHost(req.url());
      const tab = tabOf(req);
      if (tab) loads.set(tab, (loads.get(tab) ?? 0) + 1);
    } else {
      const tab = tabOf(req);
      if (tab) sentOn.set(req, loads.get(tab) ?? 0);
      const from = tab && tabAnswers.get(tab);
      if (from) sentFrom.set(req, from);
    }
    const planned = planOf(req);
    if (planned) {
      inflight.add(req);
      if (planned.calls.length > 0 && planned.calls.every((c) => answered.has(c.key))) repeats.add(req);
    }
  });
  // Before the page's own scripts run, so a call a block page sends is told apart from the Task's data (#159).
  context.on("response", (response) => {
    const req = response.request();
    for (const c of planOf(req)?.calls ?? []) answered.add(c.key);
    if (isStreamType(response.headers()["content-type"])) streams.add(req);
    const tab = isPageLoad(req) ? tabOf(req) : undefined;
    if (!tab) return;
    const plan = planOf(req);
    if (plan && !plan.loginFlow) {
      const answer = readPageAnswer(req).catch(() => undefined);
      pageAnswers.set(req, answer);
      tabAnswers.set(tab, answer);
    } else tabAnswers.delete(tab);
  });
  await context.route("**/*", async (route) => {
    const req = route.request();
    const plan = planOf(req);
    let abort = false;
    const elsewhere = { method: req.method(), url: req.url(), resourceType: req.resourceType(), headers: req.headers(), postData: req.postDataBuffer() };
    const blocked = recorder.blocks(elsewhere);
    if (blocked) {
      once(`aborted --block request: ${blocked} (not recorded)`);
      abort = true;
    } else if (!plan && !recorder.allowElsewhere(elsewhere)) {
      once(abortedElsewhere(req.method(), new URL(req.url()).hostname));
      abort = true;
    } else if (plan && recorder.shouldAbort(plan)) {
      aborted.add(req);
      const names = plan.calls.map((c) => c.shape.operation).join(", ");
      // A persisted query may be the read the page needs (#249): name the way out at once, as for a server action.
      const persisted = plan.calls.filter((c) => c.shape.kind === "graphql" && c.shape.effectUnknown).map((c) => c.shape.operation);
      const one = persisted.length === 1;
      once(
        `aborted write: ${names}` +
          (persisted.length ? ` (${one ? "a persisted query" : "persisted queries"}: if ${one ? "it only reads" : "they only read"}, capture again with ${allowReadFlags(persisted)})` : ""),
      );
      // A read Task aborts Next.js server actions too, and the page may show an error: say why at once.
      const path = plan.calls[0]?.shape.path;
      if (plan.serverAction && path && !hintedActions.has(path)) {
        hintedActions.add(path);
        progress(`server action aborted (${names}): if the page breaks, capture again with --allow-read ${path}`);
      }
      abort = true;
    } else if (plan?.effect === "write") {
      const what = plan.loginFlow ? "let sign-in step through" : plan.allowedRead ? "let --allow-read request through" : "let write through";
      progress(`${what}: ${plan.calls.map((c) => c.shape.operation).join(", ")}`);
    }
    // A sign-in that stalls on an aborted write retries until the user gives up: name the flag now, not only in the final JSON.
    const suspect = abort && !blocked ? recorder.signInSuspect(req.url()) : undefined;
    if (suspect && !suspects.has(suspect)) {
      suspects.add(suspect);
      progress(
        `aborted write on ${suspect}, a host the sign-in may go through: if signing in stalls, stop this Capture (close the window, Enter, or kill -INT ${process.pid}) and capture again with --login-host ${suspect}`,
      );
    }
    // Decided first: a form POST is both the user's write and a page load.
    const tab = isPageLoad(req) ? tabOf(req) : undefined;
    if (tab) recorder.noteNavigation(tab);
    if (abort) await route.abort("blockedbyclient").catch(() => {});
    else await route.continue().catch(() => {});
  });
  // WebSockets (#90): every socket a page's scripts open is routed through here, so a read Capture can drop
  // the frames sent after a click, key press or submit in that page. Each page gets its own route, which Playwright
  // tries before the context's, so a frame is judged by its own page's clicks; the context's route catches a socket
  // a page opens before its own route is in place (a popup's first load) and counts every page's clicks. The
  // routing runs inside the page, so a Web Worker's socket escapes it: page.on("websocket") sees every socket of a
  // page and its Web Workers (Chrome runs no Service or SharedWorker here, launch()), counts the frames on the wire
  // and names the sockets no route saw. A route always comes first: the socket it opens is the one page.on sees.
  const routed = new Map<string, number>();
  const routeSocket = (tab: Page | undefined) => (ws: WebSocketRoute) => {
    const url = ws.url();
    const key = recorder.noteSocket(url);
    const host = new URL(url).hostname;
    routed.set(url, (routed.get(url) ?? 0) + 1);
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (!recorder.dropsFrame(url, tab)) return server.send(message);
      recorder.noteFrame(key, "dropped");
      once(`dropped WebSocket frame on ${host}: sent after a click, key press or submit (not recorded); every frame the page sends is dropped until the next page load, so a socket that needs keepalives may close`);
    });
  };
  await context.routeWebSocket(() => true, routeSocket(undefined));
  const routeTab = (tab: Page) => tab.routeWebSocket(() => true, routeSocket(tab)).catch(() => {});
  await Promise.all(context.pages().map(routeTab));
  context.on("page", routeTab);
  const watchSockets = (page: Page) =>
    page.on("websocket", (ws) => {
      const url = ws.url();
      const key = recorder.noteSocket(url, page.url());
      const n = routed.get(url) ?? 0;
      if (n > 0) routed.set(url, n - 1);
      else if (recorder.noteUnrouted(key)) once(`WebSocket on ${new URL(url).hostname} opened outside the page's own scripts (a Web Worker): its frames are not stopped`);
      ws.on("framesent", () => recorder.noteFrame(key, "sent"));
      ws.on("framereceived", () => recorder.noteFrame(key, "received"));
    });
  for (const p of context.pages()) watchSockets(p);
  context.on("page", watchSockets);
  context.on("requestfinished", (req) => {
    const plan = planOf(req);
    const answer = pageAnswers.get(req);
    if (open && answer) loadLog.addPage(answer);
    track(req, async () => {
      if (!plan) return;
      const response = await req.response();
      const headers = await req.allHeaders().catch(() => req.headers());
      if (!response) return recorder.record(plan, { headers });
      if (!plan.loginFlow && req.resourceType() !== "document") loadLog.addFetch(response.status(), sentFrom.get(req), plan.loginHost, plan.calls.map((c) => c.key));
      const body = await response.body().catch(() => null);
      const responseHeaders = await response.allHeaders().catch(() => response.headers());
      recorder.record(plan, { headers, response: { status: response.status(), headers: responseHeaders, body } });
    });
  });
  context.on("requestfailed", (req) =>
    track(req, async () => {
      const plan = planOf(req);
      if (!plan) return;
      const tab = tabOf(req);
      const cancelled = !aborted.has(req) && req.failure()?.errorText === "net::ERR_ABORTED" && tab !== undefined && sentOn.get(req) === (loads.get(tab) ?? 0);
      recorder.record(plan, { headers: req.headers(), aborted: aborted.has(req), ...(cancelled ? { noAnswer: "cancelled" as const } : {}) });
    }),
  );

  return {
    loadLog,
    suspects,
    repeats() {
      for (const [line, n] of said) if (n > 1) progress(`${line}, ${n} times in all`);
    },
    async settle() {
      // fetch() resolves on headers, so a script can end before its bodies arrive.
      const deadline = Date.now() + SETTLE_MS;
      while ((inflight.size > 0 || pending.size > 0) && Date.now() < deadline) await Bun.sleep(50);
      open = false;
      for (const req of inflight) {
        const plan = planOf(req);
        const noAnswer = streams.has(req) ? "stream" : repeats.has(req) ? "longPoll" : undefined;
        if (plan) recorder.record(plan, { headers: req.headers(), ...(noAnswer ? { noAnswer } : {}) });
      }
      await loadLog.settle();
    },
  };
}

/** A WebMCP tool a page registered (#247), as the Capture lists it: the site's published contract, never a value. */
type ToolEntry = { page: string; name: string; description: string; inputSchema?: unknown; outputSchema?: unknown; annotations?: Record<string, true> };

/**
 * The WebMCP tools the site's pages register (#247), listed over the DevTools Protocol and never called: by page (its path
 * as an explore Capture writes it, at the end), name, description, inputSchema and outputSchema without their values
 * (recorder.toolSchema: structural keywords only, enum and const as a count, no value seen in this Capture in a text or
 * a name), and the annotations that are set. A Chrome without the WebMCP domain lists none.
 */
function watchTools(context: BrowserContext, recorder: CaptureRecorder, originHost: string): () => ToolEntry[] {
  const seen = new Map<string, { url: string; tool: PageTool }>();
  const watch = async (page: Page) => {
    try {
      const cdp = await context.newCDPSession(page);
      cdp.on("WebMCP.toolsAdded" as never, (e: { tools: PageTool[] }) => {
        const url = page.url();
        if (!recorder.inScope(url)) return;
        for (const tool of e.tools) seen.set(`${url} ${tool.name}`, { url, tool });
      });
      await cdp.send("WebMCP.enable" as never);
    } catch {
      // No WebMCP domain in this Chrome, or the page closed first.
    }
  };
  for (const p of context.pages()) void watch(p);
  context.on("page", (p) => void watch(p));
  return () => {
    const out = new Map<string, ToolEntry>();
    for (const { url, tool } of seen.values()) {
      const u = new URL(url);
      const path = recorder.redactValues(redactPath(u.pathname), true);
      const page = u.hostname === originHost ? path : `${u.hostname}${path}`;
      const set = Object.entries(tool.annotations ?? {}).filter(([, on]) => on === true);
      out.set(`${page} ${tool.name}`, {
        page,
        name: tool.name,
        description: recorder.redactText(tool.description),
        ...(tool.inputSchema && { inputSchema: recorder.toolSchema(tool.inputSchema) }),
        ...(tool.outputSchema && { outputSchema: recorder.toolSchema(tool.outputSchema) }),
        ...(set.length && { annotations: Object.fromEntries(set.map(([k]) => [k, true as const])) }),
      });
    }
    return [...out.values()];
  };
}

/** Opens the start page and waits for the Capture's end: the script resolving, or what watchStop saw. */
async function drive(page: Page, stop: Stop, { startUrl, script, explore }: Options): Promise<{ stoppedBy: string; scriptError?: Error }> {
  let scriptError: Error | undefined;
  let stoppedBy: string;
  try {
    await page.goto(startUrl, { waitUntil: "commit" });
    await page.waitForLoadState("load", { timeout: LOAD_MS }).catch(() => {
      if (!page.isClosed()) progress(`the start page is still loading after ${LOAD_MS / 1000} s; going on without waiting for the rest`);
    });
  } catch (error) {
    if (script) scriptError = new Error(`could not open --url: ${firstLine((error as Error).message)}`);
    else progress(`could not open --url (${firstLine((error as Error).message)}); navigate in the browser`);
  }
  if (script && !scriptError) {
    const finished = script(page).then(
      () => "script finished",
      async (error) => {
        // A script still waiting when the Task window closed fails with it: that is the stop, not a
        // script error. Its failure can arrive just before the close event, so wait briefly for it.
        const stopped = stop.stoppedBy ?? (await Promise.race([stop.reason, Bun.sleep(STOP_GRACE_MS).then(() => undefined)]));
        if (stopped) return stopped;
        scriptError = error as Error;
        return "script failed";
      },
    );
    stoppedBy = await Promise.race([finished, stop.reason]);
  } else if (script) {
    stoppedBy = "script failed";
  } else {
    const what = explore
      ? "Open every page worth a command in Chrome, letting each one's data show before moving on; submit a form only to show a write a command should make (every write is aborted, nothing changes)"
      : "Perform the Task in Chrome";
    progress(`${what}, then close the Task window or press Enter here. Capture pid ${process.pid}: kill -INT ${process.pid} stops it cleanly too.`);
    stoppedBy = await stop.reason;
  }
  return { stoppedBy, scriptError };
}

await runTool(async () => {
  const options = await parseOptions(process.argv.slice(2));
  const { skillDir, explore, task, startUrl, origin, loginHosts } = options;
  const recorder = new CaptureRecorder({ origin, loginHosts, allowWrite: options.write, writeOp: options.writeOp, allowRead: options.allowRead, block: options.block, startUrl, signIn: options.signIn });
  const context = await launch(options.profile, options.headless);
  const recording = await attachRecorder(context, recorder);
  const tools = watchTools(context, recorder, new URL(origin).hostname);
  const page = context.pages()[0] ?? (await context.newPage());
  const stop = watchStop(context, page, (url) => recorder.inScope(url), !options.script);
  const { stoppedBy, scriptError } = await drive(page, stop, options);
  stop.dispose();
  // Windows on other sites still open when the last one on the site closed (a shop the page opened): closed with the browser.
  const closedWindows = stoppedBy === "task window closed" ? context.pages().filter((p) => !p.isClosed()).length : 0;
  if (closedWindows) progress(`closing ${closedWindows} other window${closedWindows === 1 ? "" : "s"} still open`);

  await recording.settle();
  await context.close().catch(() => {});
  process.stdin.pause();
  recording.repeats();

  const operations = recorder.operations();
  const assets = recorder.assets();
  const dir = join(skillDir, "captures", task);
  // A Capture whose --script failed was written only for want of an earlier one (#281): it counts as none, so the next Capture of the Task replaces it, unless that one was refused or denied, which never replaces any (#317).
  const failedEarlier = captureFiles(dir).length > 0 && earlierIndex(dir).scriptFailed === true;
  const earlier = captureFiles(dir).length > 0 && !failedEarlier;
  // Reads the earlier Capture of the Task let through with --allow-read that this one aborted without it: it would
  // replace that Capture with one that lacks them and every call they lead to, so it is kept (cold read 1, #249).
  const dropped =
    earlier ? allowReadLost(operations, earlierOperations(dir), (op, flag) => recorder.allowReadMatches(op, flag), earlierIndex(dir), options.allowRead) : { lost: [], flags: [] };
  // A read Capture that aborted persisted queries (#249), or reads the earlier one let through: this same Capture
  // again, with one --allow-read for each. Never for --write: running it again would send the Task's write again.
  const persisted = options.write ? [] : persistedAborted(operations);
  const allow = [...new Set([...(options.write ? [] : dropped.flags), ...persisted])].filter((a) => !options.allowRead.includes(a));
  const word = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`);
  // The write an earlier failed Capture let through, which a kept-Capture error names before any advice to remove it (#317).
  const earlierFailed = failedEarlier ? failedCapture(dir) : undefined;
  const earlierDrafts = (earlierFailed?.files ?? []).map((f) => `${toolCommand("draft-contract")} ${word(join(dir, f))}`);
  const draftable = earlierFailed ? earlierFailed.wrote.filter((w) => !earlierFailed.unanswered.includes(w)) : [];
  const stillFailed = !failedEarlier
    ? ""
    : !earlierFailed?.wrote.length
      ? " (still marked scriptFailed: build nothing on it)"
      : ` (still marked scriptFailed${draftable.length ? `; its write ${draftable.join(", ")} went through before its script failed: draft it from that Capture first (${earlierDrafts.join(" and ")})` : ""}${earlierFailed.unanswered.length ? `; its write ${earlierFailed.unanswered.join(", ")} went through before its script failed and was recorded without its answer, so draft-contract cannot draft it: tell the user before any new --write Capture, which would send it again` : ""}; build nothing else on it)`;
  const again = allow.length ? `${toolCommand("capture")} ${options.rerun.map(word).join(" ")} ${allowReadFlags(allow.map(word))}` : undefined;
  // A --script that failed may have waited for data such a query held back: its error says how to let them through.
  // Only for an aborted persisted query: `again` may hold only the earlier Capture's REST --allow-read (a refused re-capture).
  const persistedNote = scriptError && persisted.length && again ? ` The --script may have waited for data an aborted persisted query held back. ${persistedHint(persisted, `: ${again}`)}` : "";
  // A sign-in stalled on an aborted write often ends in a failed --script: say which flag to try in the error too.
  const suspects = [...recording.suspects].sort();
  const suspectNote = suspects.length
    ? ` A write was aborted on ${suspects.join(", ")}, which the sign-in may go through: if signing in stalled, capture again with ${suspects.map((h) => `--login-host ${h}`).join(" ")}.`
    : "";
  // A --script that failed may have waited for data a --block'ed request held back: its error carries the hint.
  const { blockedRequests, blockedElsewhere } = recorder;
  const blockNote = scriptError && blockedRequests.length ? ` ${BLOCKED_HINT}` : "";
  const blocked = blockNote ? { blockedRequests } : undefined;
  const refusal = recording.loadLog.refusal();
  // No data call answered with data and some 401 or 403 (#221): a hint on every Capture, with no comparison.
  const denials = refusal ? undefined : recording.loadLog.denied();
  // What the earlier Capture had data for that now answers 401 or 403, with no data call answering data (#221, review):
  // only on a denial, so the earlier shape files are read only then.
  const lost = denials && earlier ? recording.loadLog.lostData(earlierOperations(dir), (key) => recorder.writtenName(key)) : [];
  // A refused, data-losing or failed Capture never replaces an earlier Capture of the Task: it keeps it and fails. Refused
  // (#158), also when earlier page loads or calls had data (#160): the Task's data may have been on the refused page.
  // Lost data (#221): Operations that had data in the earlier Capture now answer 401 or 403 and nothing has data, so the
  // data calls hold only the site's errors (the page's HTML may have changed all the same: an accepted limit). Failed
  // (#214): a --script that failed stopped partway, so its shapes may lack the Task's other Operations. Without an earlier
  // Capture (or over one whose --script failed, #281), it is written as usual (refused with earlier data: the refusal as a note; denied: a hint; failed: then exit 1),
  // except that a refused or a denied Capture keeps a failed one too (#317): any denial, with no comparison.
  // Reads lost for want of --allow-read (dropped) come before a failed --script, which they may have caused.
  const keptFor = refusal ? "refused" : lost.length ? "lost" : denials && failedEarlier ? "denied" : dropped.lost.length ? "allow-read" : scriptError ? "script" : undefined;
  const kept = keptFor !== undefined && (earlier || (failedEarlier && (keptFor === "refused" || keptFor === "denied")));
  const refused = refusal ? refusedPage(refusal, options.headless, kept) : undefined;
  const refusedNote = refused ? ` ${refused}` : "";
  const denied = denials ? deniedCalls(denials, options.headless, !kept ? "written" : keptFor === "lost" || keptFor === "denied" ? "named" : "kept") : undefined;
  const deniedNote = denied ? ` ${denied}` : "";
  const why = scriptError ? `--script failed: ${scriptFailure(scriptError.message)}; ` : "";
  // No refusedNote here: every page load the refusal rule reads is also recorded as an Operation (#163).
  if (operations.length === 0) fail(`${why}no calls to ${origin} were recorded, so ${dir} was left as it was.${suspectNote}${blockNote}`, blocked);
  const because =
    keptFor === "refused"
      ? "this Capture's page load was refused (below), and a refused Capture never replaces an earlier one"
      : keptFor === "lost"
        ? `${lost.map((l) => l.operation).join(", ")} answered with data in it and now ${lost.length === 1 ? "answers" : "answer"} ${[...new Set(lost.map((l) => l.status))].sort().join(" or ")}, and this Capture's data calls answered only ${denials!.join(" or ")} (sign-in steps aside), so it never replaces an earlier one. If the Task's data is in the page's HTML and you are signed out, sign in and capture again`
        : keptFor === "denied"
          ? `this Capture's data calls answered only ${denials!.join(" or ")} (sign-in steps aside), and a denied Capture never replaces an earlier one, not even one whose --script failed. If the Task's data is in the page's HTML (a public page whose script only asks who is signed in), ${earlierFailed?.wrote.length ? "once its write is drafted or the user is told (above), " : ""}remove ${dir} and capture again`
        : keptFor === "allow-read"
          ? `${dropped.lost.join(", ")} went through with --allow-read in it and this Capture aborted ${dropped.lost.length === 1 ? "it" : "them"} without that flag, so it never replaces an earlier one: it would lack ${dropped.lost.length === 1 ? "it" : "them"} and every call the page sends once ${dropped.lost.length === 1 ? "it answers" : "they answer"}. Capture again with ${allowReadFlags(dropped.flags)}, which let the earlier Capture's reads through${again ? " (next is that command)" : ""}`
          : "its --script failed, and a failed Capture never replaces an earlier one: it may have stopped before some of the Task's calls";
  const keptNext = keptFor === "allow-read" && again ? { next: again } : undefined;
  // A write that went through before this failure is sent again by the next --write Capture: every failed Capture's error says so (#317).
  const wrote = recorder.wrote;
  const keptSent = wrote ? ` The write ${wrote} went through all the same, and nothing of this Capture was written: a new --write Capture sends it again, so draft it from the earlier Capture if that one holds it, and otherwise tell the user before you run one.` : "";
  if (kept) fail(`${why}the earlier Capture in ${dir} was kept as it was${stillFailed}: ${because}.${keptSent}${suspectNote}${refusedNote}${deniedNote}${blockNote}${keptNext ? "" : persistedNote}`, { ...blocked, ...keptNext, ...(wrote ? { wrote } : {}) });
  const files = shapeFileNames(operations, new URL(origin).hostname, skillEntries(skillDir, task));
  mkdirSync(dir, { recursive: true });
  clearPreviousCapture(dir);
  // Pages go in index.json only: a shape file is what draft-contract reads.
  operations.forEach(({ pages: _pages, ...op }, i) => writeJson(join(dir, files[i] as string), op));
  // Host names only: where the sign-in went, so site.ts login.hosts can list them.
  const signInHosts = [...recorder.signInHosts].sort();
  const entries = operations.map((op, i): CaptureEntry => ({
    operation: op.operation,
    kind: op.kind,
    effect: op.effect,
    ...markers(op),
    method: op.method,
    host: op.host,
    path: op.path,
    file: files[i] as string,
    ...(op.pages ? { pages: op.pages } : {}),
    seen: op.seen,
    aborted: op.aborted,
  }));
  const pages = explore ? pageSummary(entries) : undefined;
  const sockets = recorder.sockets();
  const webmcpTools = tools();
  const index = {
    task,
    ...(explore ? { explore: true } : {}),
    ...(scriptError ? { scriptFailed: true } : {}),
    startPath: recorder.redactValues(redactPath(new URL(startUrl).pathname), true),
    write: options.write,
    ...(recorder.wrote ? { wrote: recorder.wrote } : {}),
    // The flags as given, so a re-capture names the ones that let these reads through (allowReadLost, #249).
    ...(options.allowRead.length ? { allowRead: options.allowRead } : {}),
    ...(signInHosts.length ? { loginHosts: signInHosts } : {}),
    ...(pages ? { pages } : {}),
    ...(sockets.length ? { sockets } : {}),
    ...(webmcpTools.length ? { webmcpTools } : {}),
    operations: entries,
  };
  writeJson(join(dir, "index.json"), index);

  const unansweredNote = scriptError ? unanswered(operations) : [];
  if (scriptError) {
    // What draft-contract drafts from a failed Capture: the write that went through, when its answer was recorded (#317).
    const drafts = operations.flatMap((op, i) => (wrote?.split(", ").includes(op.operation) && op.effect === "write" && op.responses.length ? [`${toolCommand("draft-contract")} ${word(join(dir, files[i] as string))}`] : []));
    const state = !wrote
      ? `(shapes so far written to ${dir}, marked scriptFailed in its index.json: build nothing on them; the next Capture of the Task replaces them).`
      : `(shapes so far written to ${dir}, marked scriptFailed in its index.json). The write ${wrote} went through before the script failed, so a new --write Capture would send it again: ${drafts.length ? `draft it from this Capture first (${drafts.join(" and ")}) and build nothing else on these shapes` : "it was recorded without its answer, so draft-contract cannot draft it: tell the user before you run one"}.`;
    fail(`--script failed: ${scriptFailure(scriptError.message)} ${state}${suspectNote}${refusedNote}${deniedNote}${blockNote}${unansweredNote.length ? ` ${unansweredHint(unansweredNote)}` : ""}${persistedNote}`, { ...blocked, ...(wrote ? { wrote } : {}) });
  }
  const hints = captureHints({
    origin,
    refused,
    denied,
    write: options.write,
    writeOp: options.writeOp,
    wrote: recorder.wrote,
    operations,
    slugs: slugHint(operations, files, (s) => recorder.isListedSlug(s)),
    signIn: options.signIn,
    loginHosts,
    signInHosts,
    suspects,
    blockedElsewhere,
    blockedRequests,
    blockedRedirects: recorder.blockedRedirects,
    sockets,
    webmcpTools: webmcpTools.length,
    explore,
    tokenRequest: options.tokenRequest,
    sentUrl: (op) => recorder.sentUrl(op),
    siteHeaders: options.siteHeaders,
  });
  return {
    task,
    ...(explore ? { explore: true } : {}),
    dir,
    stoppedBy,
    ...(closedWindows ? { closedWindows } : {}),
    ...(recorder.wrote ? { wrote: recorder.wrote } : {}),
    operations: index.operations.map(({ kind: _kind, method: _method, host: _host, path: _path, seen: _seen, pages: _pages, ...op }) => op),
    ...(pages ? { pages } : {}),
    ...(sockets.length ? { sockets } : {}),
    ...(webmcpTools.length ? { webmcpTools } : {}),
    ...(signInHosts.length ? { loginHosts: signInHosts } : {}),
    ...(blockedRequests.length ? { blockedRequests } : {}),
    ...(blockedElsewhere.length ? { blockedElsewhere } : {}),
    ...(Object.keys(assets).length ? { assets } : {}),
    ...(hints.length ? { hints } : {}),
    ...(again ? { next: again } : explore ? { next: `${toolCommand("split-capture")} --skill-dir ${skillDir} --task <slug> --op <operation>` } : {}),
  };
});
