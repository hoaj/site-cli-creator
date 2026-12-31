import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { runTool, toolPath } from "./tool";

const CAPTURE = toolPath("capture");
const CHROME = process.env.SITE_CLI_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const hasChrome = process.platform !== "darwin" || existsSync(CHROME);

// Personal data the tiny site serves and receives; none of it may reach any output.
const SECRETS = ["jens.hansen@example.dk", "010190-1234", "Jens Hansen", "Vestergade 12", "99812345", "349.75", "s3cr3t-bearer-token", "tok_live_abcdef"];
const CUSTOMER_ID = "99812345";

let server: Server<unknown>;
let work: string;
let writesReceived: string[] = [];
/** Requests to /api/ and *.json paths that reached the site: a --block Capture must send none (#126). */
let blockedReceived: string[] = [];
/** WebSocket frames that reached the site, in memory only: a read Capture drops those sent after a click (#90). */
let framesReceived: string[] = [];

const PAGE = `<!doctype html><html><body>
<button id="rest-write">save</button><button id="gql-write">note</button>
<script>
const auth = { authorization: "Bearer s3cr3t-bearer-token", "content-type": "application/json" };
async function load() {
  await fetch("/api/customers/${CUSTOMER_ID}/profile?email=jens.hansen%40example.dk", { headers: auth });
  await fetch("/graphql", { method: "POST", headers: { ...auth, "x-apollo-operation-name": "getCustomer" }, body: JSON.stringify({
    operationName: "getCustomer",
    query: 'query getCustomer($id: ID!) { getCustomer(id: $id, hint: "Jens Hansen") { id email cpr balance } }',
    variables: { id: "${CUSTOMER_ID}", token: "tok_live_abcdef" },
  }) });
  await fetch("http://localhost:" + location.port + "/api/elsewhere").catch(() => {});
  window.loaded = true;
}
document.getElementById("rest-write").onclick = () =>
  fetch("/api/notes", { method: "POST", headers: auth, body: JSON.stringify({ text: "Vestergade 12", owner: "jens.hansen@example.dk" }) })
    .then(() => (window.restDone = "sent"), () => (window.restDone = "blocked"));
document.getElementById("gql-write").onclick = () =>
  fetch("/graphql", { method: "POST", headers: auth, body: JSON.stringify({
    operationName: "addNote",
    query: "mutation addNote($text: String!) { addNote(text: $text) { id } }",
    variables: { text: "010190-1234" },
  }) }).then(() => (window.gqlDone = "sent"), () => (window.gqlDone = "blocked"));
load();
</script></body></html>`;

// A frontend that must sign in first: its token and post-login POSTs have to go
// through in a read Task, or the Task's data never loads.
const SIGNED_IN_PAGE = `<!doctype html><html><body><script>
async function load() {
  const t = await fetch("/oauth/token", { method: "POST" });
  if (!t.ok) return (window.loaded = "no token");
  const { access_token } = await t.json();
  const h = { authorization: "Bearer " + access_token, "content-type": "application/json" };
  const p = await fetch("/api/session/post-login", { method: "POST", headers: h, body: JSON.stringify({ email: "jens.hansen@example.dk" }) });
  if (!p.ok) return (window.loaded = "no post-login");
  await fetch("/graphql", { method: "POST", headers: h, body: JSON.stringify({
    operationName: "signInUser", query: "mutation signInUser { signInUser { ok } }",
  }) });
  await fetch("/api/quotes", { method: "POST", headers: h, body: "{}" }).catch(() => {});
  const r = await fetch("/api/customers/${CUSTOMER_ID}/profile", { headers: h });
  window.loaded = r.ok ? "yes" : "no profile";
}
load();
</script></body></html>`;

// A page that fires writes on its own while loading (YouSee's createQuote), a persisted
// (hash-only) GraphQL mutation and a write to another host, before the user's own write.
const SIDE_EFFECT_PAGE = `<!doctype html><html><body>
<button id="save">save</button>
<script>
async function load() {
  const h = { "content-type": "application/json" };
  await fetch("/graphql", { method: "POST", headers: h, body: JSON.stringify({ operationName: "createQuote", query: "mutation createQuote { createQuote { id } }" }) }).catch(() => {});
  await fetch("/graphql", { method: "POST", headers: h, body: JSON.stringify({ operationName: "cancelSubscription", extensions: { persistedQuery: { version: 1, sha256Hash: "abc" } } }) }).catch(() => {});
  await fetch("http://localhost:" + location.port + "/api/cart", { method: "POST", headers: h, body: "{}" }).catch(() => {});
  window.loaded = true;
}
document.getElementById("save").onclick = () =>
  fetch("/api/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ theme: "dark" }) })
    .then(() => (window.saved = "sent"), () => (window.saved = "blocked"));
load();
</script></body></html>`;

// A frontend that sends every GraphQL read as a persisted query, by POST with only a hash (#249).
const PERSISTED_PAGE = `<!doctype html><html><body><script>
async function load() {
  for (const operationName of ["searchEvents", "listCategories"]) {
    const answer = await fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      operationName, variables: { first: 10 }, extensions: { persistedQuery: { version: 1, sha256Hash: "ab12" } },
    }) }).catch(() => undefined);
    // The Task's data shows only when its query answered.
    if (answer?.ok) document.body.insertAdjacentHTML("beforeend", '<div class="event"></div>');
  }
  window.loaded = true;
}
load();
</script></body></html>`;

// A search word typed into --url (#249): capture.ts's next repeats it, and nothing else in the output does.
const PLANTED_SEARCH = "Strandkiosken";

// A page that fetches static assets next to its data (#307): a vector tile, a glyph range and an image file.
const ASSETS_PAGE = `<!doctype html><html><body><script>
Promise.all(["/tiles/14/8765/5123.pbf", "/glyphs/0-255.pbf", "/logo.png", "/data/profile"].map((u) => fetch(u))).then(() => (window.loaded = true));
</script></body></html>`;

// A frontend that names itself to its GraphQL server in request headers, as Apollo Client does (#250).
const CLIENT_HEADERS_PAGE = `<!doctype html><html><body><script>
fetch("/graphql", { method: "POST", headers: { "content-type": "application/json", "apollographql-client-name": "shop-web", "apollographql-client-version": "4.2.0" },
  body: JSON.stringify({ operationName: "getCustomer", query: "query getCustomer { getCustomer { id } }" }) }).then(() => (window.loaded = true));
</script></body></html>`;

// A REST search whose URL parameter is called `query` (#33): the typed word is a value.
const SEARCH_WORD = "Fjordkaffe";
const SEARCH_PAGE = `<!doctype html><html><body><script>
fetch("/api/search/suppliers?query=${SEARCH_WORD}&limit=25&sortBy=BestMatch").then(() => (window.loaded = true));
</script></body></html>`;

// A Task whose button opens another site in a new window (#34): closing the Task window must end the Capture.
const POPUP_PAGE = `<!doctype html><html><body><a id="shop" href="http://localhost:PORT/shop" target="_blank">shop</a><script>
fetch("/api/customers/${CUSTOMER_ID}/profile").then(() => (window.loaded = true));
</script></body></html>`;

// A Task that goes on in a tab the site opens on its own origin: closing the first tab must not end it.
const TAB_PAGE = `<!doctype html><html><body><a id="tab" href="/tab-two" target="_blank">details</a><script>
fetch("/api/customers/${CUSTOMER_ID}/profile").then(() => (window.loaded = true));
</script></body></html>`;
const TAB_TWO_PAGE = `<!doctype html><html><body><button id="more">more</button><script>
document.getElementById("more").onclick = () => fetch("/api/partners/4711").then(() => (window.more = true));
</script></body></html>`;

// A Next.js App Router page (#36): a server action (POST to the page with `next-action`) and an RSC
// stream (`?_rsc=`, text/x-component), next to the plain JSON route that holds the data.
const NEXT_PAGE = `<!doctype html><html><body><script>
async function load() {
  await fetch("/partner/4711?_rsc=1x2y3", { headers: { rsc: "1" } });
  await fetch("/partner/4711", { method: "POST", headers: { "next-action": "7f3a9c", accept: "text/x-component", "content-type": "text/plain;charset=UTF-8" }, body: '["4711"]' }).catch(() => {});
  await fetch("/api/partners/4711");
  window.loaded = true;
}
load();
</script></body></html>`;

// A Next.js pages-router site (#251): a group's events page whose path holds the group's one-word name, its
// __NEXT_DATA__ naming the route, and the page's data from _next/data and an API, none of which answers with the name.
const NEXT_GROUP = "kaffeklubben";
const NEXT_BUILD = "b1d2Xy9QwErTy5UiOp3As";
const NEXT_DATA_PAGE = `<!doctype html><html><head><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { group: { urlname: NEXT_GROUP } } }, page: "/[urlname]/events", query: { urlname: NEXT_GROUP }, buildId: NEXT_BUILD })}</script></head><body><main><h1>Events</h1></main><script>
async function load() {
  await fetch("/_next/data/${NEXT_BUILD}/en-US/${NEXT_GROUP}/events.json").then((r) => r.json());
  await fetch("/_next/data/${NEXT_BUILD}/en-US/${NEXT_GROUP}.json").then((r) => r.json());
  await fetch("/api/groups/${NEXT_GROUP}/members").then((r) => r.json());
  window.loaded = true;
}
load();
</script></body></html>`;

// An explore walk (#84): the start page loads the profile and fires a write on its own; a link leads
// to a page whose path holds the customer id; a button there changes route in the page (pushState)
// to a path holding a word from the profile, then loads settings.
const EXPLORE_PAGE = `<!doctype html><html><body><a id="bills" href="/explore/customers/${CUSTOMER_ID}/bills">bills</a><script>
async function load() {
  // Like any frontend, it reads what it fetches: a body still loading when the user moves on is lost.
  await fetch("/api/customers/${CUSTOMER_ID}/profile").then((r) => r.json());
  await fetch("/api/quotes", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
  window.loaded = true;
}
load();
</script></body></html>`;
const EXPLORE_BILLS_PAGE = `<!doctype html><html><body><button id="street">street</button><script>
fetch("/api/bills?customer=${CUSTOMER_ID}").then((r) => r.json()).then(() => (window.bills = true));
document.getElementById("street").onclick = () => {
  history.pushState({}, "", "/explore/streets/Vestergade");
  fetch("/api/settings").then((r) => r.json()).then(() => (window.street = true));
};
</script></body></html>`;

// A site with no JSON calls (#102): a server-rendered events list (no </li>, as a CGI script writes it)
// whose texts and links hold values, a Drupal-style /views/ajax call whose JSON carries an HTML fragment,
// and a detail page whose path is a slug of a title on the list.
const EVENTS_PAGE = `<!doctype html><html><head><script type="application/ld+json">{"name":"Jens Hansen","price":349.75}</script></head>
<body><ul class="events"><li class="event" data-id="${CUSTOMER_ID}"><h2 class="title">Koncert i Vestergade</h2><a id="detail" href="/events/4711">mere</a>
<li class="event"><h2 class="title">Vestergade 12</h2><time datetime="2026-12-01">349.75</time></ul>
<script>fetch("/views/ajax?view_name=calendar_block").then((r) => r.json()).then(() => (window.loaded = true));</script></body></html>`;
const EVENT_PAGE = `<!doctype html><html><body><article class="event"><h1>Jens Hansen</h1><p class="where">Vestergade 12</p></article></body></html>`;

// A sign-in on a host not yet in site.ts (#85): the tab navigates there, the page exchanges its code for a
// token with a form POST (grant_type) and then sends one more write that no rule recognises.
const PF_START_PAGE = `<!doctype html><html><body><a id="signin" href="http://localhost:PORT/pf/as/authorization.oauth2">sign in</a></body></html>`;
const PF_AUTHORIZE_PAGE = `<!doctype html><html><body><script>
async function load() {
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const t = await fetch("/pf/as/token.oauth2", { method: "POST", headers: form, body: "grant_type=authorization_code&code=c0de1234&code_verifier=v3r1f13r&client_id=web" });
  window.token = t.ok ? "yes" : "no";
  await fetch("/pf/api/begin", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
  window.done = true;
}
load();
</script></body></html>`;

// A site that hands sign-in to another host (an SSO host): the start page redirects there, the
// user posts the sign-in form there, and it redirects back. login.hosts is still empty.
const SSO_PASSWORD = "Hemmelig-Kode-77";
const SSO_LOGIN_PAGE = `<!doctype html><html><body><form method="post" action="/u/login">
<input name="username" id="username"><input name="password" id="password" type="password"><button id="go">sign in</button>
</form></body></html>`;
const SSO_HOME_PAGE = `<!doctype html><html><body><script>
fetch("/api/customers/${CUSTOMER_ID}/profile").then(() => (window.loaded = true));
</script></body></html>`;

// A start page behind a bot wall (#119): the page load answers a block page in Cloudflare's style (invented
// markup and Ray ID) with 403, and the Task's data never loads. Then a 403 page no wall rule recognises,
// and one a Task gets past: its own script loads the data (2xx).
const RAY_ID = "8f1e2d3c4b5a6978";
const BOT_WALL_PAGE = `<!doctype html><html><head><title>Attention Required! | Cloudflare</title></head>
<body><div id="cf-wrapper"><div id="cf-error-details"><h1>Sorry, you have been blocked</h1><p>Cloudflare Ray ID: ${RAY_ID}</p></div></div></body></html>`;
// The same wall as many vendors serve it: two cookies, and a frame on the site's own origin that answers 200.
const FRAMED_WALL_PAGE = BOT_WALL_PAGE.replace("</body>", '<iframe src="/_wall_resource?v=1"></iframe></body>');
const WALL_RESOURCE_PAGE = `<!doctype html><html><body><p>checking</p></body></html>`;
// A challenge served as 200 (Cloudflare's "Just a moment..." title), whose scripts never pass it.
const CHALLENGE_200_PAGE = `<!doctype html><html><head><title>Just a moment...</title></head><body><p>Checking your browser.</p></body></html>`;
// A sign-in on another host first, then the site's own page refuses the tab.
const WALL_LOGIN_PAGE = `<!doctype html><html><body><a id="back" href="http://127.0.0.1:PORT/walled">continue</a></body></html>`;
const FORBIDDEN_PAGE = `<!doctype html><html><body><h1>Forbidden</h1></body></html>`;
// A block page in Imperva's style (invented markup) whose own script calls the site's origin, answering 200 (#159).
const SENSOR_WALL_PAGE = `<!doctype html><html><head><meta name="robots" content="noindex,nofollow"></head><body>
<p>Request unsuccessful. Incapsula incident ID: 0-0</p><script>
fetch("/_wall_sensor?v=1").then((r) => r.json()).then(() => (window.loaded = true));
</script></body></html>`;
// A challenge in Cloudflare's style (its cf-mitigated header; invented markup) whose body never ends: its script
// calls the site's origin, answering 200, then moves on at once, so its page load never finishes (#219).
const RELOADING_CHALLENGE_PAGE = `<!doctype html><html><head><title>One moment</title></head><body><p>Checking</p><script>
fetch("/_wall_sensor?v=2").then((r) => r.json()).then(() => location.replace("/walled"));
</script>`;
// A SPA's empty shell that answers 200 with nothing to read in it, opened before the walled page (#160).
const SHELL_PAGE = `<!doctype html><html><head><title>Shop</title></head><body><div id="root"></div></body></html>`;
// A server-rendered home page with text to read, opened before the walled page (#160).
const WELCOME_PAGE = `<!doctype html><html><body><h1>Welcome</h1><p>Today's offers</p></body></html>`;
const FORBIDDEN_THEN_DATA_PAGE = `<!doctype html><html><body><h1>No access here</h1><script>
fetch("/api/customers/${CUSTOMER_ID}/profile").then((r) => r.json()).then(() => (window.loaded = true));
</script></body></html>`;

// A signed-in page under an auth Drift (#221): its HTML has text, its sign-in step goes through, and the site answers
// every data call (REST and GraphQL) with 401 or 403 JSON, as it does for every session.
const DENIED_PAGE = `<!doctype html><html><body><h1>Your account</h1><p>Loading</p><script>
async function load() {
  await fetch("/oauth/token", { method: "POST" });
  await fetch("/api/denied/profile");
  await fetch("/denied/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    operationName: "getCustomer", query: "query getCustomer { getCustomer { id } }",
  }) });
  await fetch("/api/denied/bills");
  window.loaded = true;
}
load();
</script></body></html>`;

// A public page whose data is in its HTML and whose script asks who is signed in, which nobody is: a 401 JSON answer that
// is part of the site, every time (#221, review).
const PUBLIC_ME_PAGE = `<!doctype html><html><body><h1>Opening hours</h1><p>Monday to Friday 9 to 17</p><script>
fetch("/api/public-me").then(() => (window.loaded = true));
</script></body></html>`;

// A page whose API is on another host with a version segment (/2/account), captured with --origin that host: signed in
// it answers with data, then 401 (#221, review). The Capture names it GET /2/account, as its shape file does.
const VERSIONED_PAGE = `<!doctype html><html><body><h1>Your account</h1><script>
fetch("http://localhost:" + location.port + "/2/account").then(() => (window.loaded = true));
</script></body></html>`;
/** Whether /2/account answers 401 (signed out, or an auth Drift) instead of its data. */
let versionedDenied = false;

// A page under an auth Drift whose side call still answers with data (a feature flag) while the Task's call answers 401
// (#221, review): written, an accepted limit of the keep rule.
const PARTLY_DENIED_PAGE = `<!doctype html><html><body><h1>Your account</h1><script>
fetch("/api/partly/flags").then(() => fetch("/api/denied/profile")).then(() => (window.loaded = true));
</script></body></html>`;

// A page whose own scripts call URLs a robots.txt rules out while its first load runs (#126): a read, an
// --allow-read POST, a sign-in step (grant_type), a .json format variant and a redirect into /api/. Its
// Speculation Rules (as WordPress and Shopify ship) have Chrome itself prefetch and prerender two more.
const GUARDED_PAGE = `<!doctype html><html><body><script type="speculationrules">
{"prefetch": [{"source": "list", "urls": ["/api/spec-prefetch"], "eagerness": "immediate"}],
 "prerender": [{"source": "list", "urls": ["/api/spec-prerender"], "eagerness": "immediate"}]}
</script><script>
async function load() {
  await Promise.allSettled([
    fetch("/api/data"),
    fetch("/api/track", { method: "POST", keepalive: true, body: "{}" }),
    fetch("/api/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=password" }),
    fetch("/guarded.json"),
    fetch("/hop"),
    fetch("/hop"),
  ]);
  await fetch("/data/profile").then((r) => r.json());
  await new Promise((r) => setTimeout(r, 1000)); // time for Chrome to preload
  window.loaded = true;
}
load();
</script></body></html>`;

// A page whose own script needs a URL the maintainer blocks (review, #126): it asks who the user is before it loads the data.
const NEEDS_ME_PAGE = `<!doctype html><html><body><script>
async function load() {
  const me = await fetch("/api/me");
  if (!me.ok) throw new Error("no user");
  await me.json();
  await fetch("/data/profile").then((r) => r.json());
  window.loaded = true;
}
load();
</script></body></html>`;

// A page whose data comes over a WebSocket (#90), as a Streamlit app's does: it sends two frames when the
// socket opens, then fires the same write to another host five times. A click sends one more frame and
// starts a Web Worker, whose own socket the page's routing cannot reach. A SharedWorker, whose socket nothing
// in Playwright sees, would send a frame too: the Capture's Chrome has none.
const SOCKET_PAGE = `<!doctype html><html><body><button id="more">more</button><script>
if (window.SharedWorker) new SharedWorker("/shared-worker.js").port.start();
const ws = new WebSocket("ws://" + location.host + "/live/${CUSTOMER_ID}/stream?token=tok_live_abcdef");
ws.binaryType = "arraybuffer";
let received = 0;
ws.onopen = () => {
  ws.send(new TextEncoder().encode("Jens Hansen"));
  ws.send(JSON.stringify({ email: "jens.hansen@example.dk" }));
};
ws.onmessage = async () => {
  if (++received !== 2) return;
  await Promise.all([1, 2, 3, 4, 5].map(() => fetch("http://localhost:" + location.port + "/api/cart", { method: "POST", body: "{}" }).catch(() => {})));
  window.loaded = true;
};
document.getElementById("more").onclick = () => {
  ws.send(JSON.stringify({ rerun: "Vestergade 12" }));
  new Worker("/socket-worker.js").onmessage = () => (window.clicked = true);
};
</script></body></html>`;
const SOCKET_WORKER = `const ws = new WebSocket("ws://" + location.host + "/live/worker");
ws.onopen = () => ws.send("010190-1234");
ws.onmessage = () => postMessage("done");`;
const SHARED_WORKER = `const ws = new WebSocket("ws://" + location.host + "/live/shared");
ws.onopen = () => ws.send("from a SharedWorker");`;

// A page that registers a WebMCP tool for agents (#247): its name, description and inputSchema are the site's published
// contract, but a page may fill them from the signed-in user: a default or example, the allowed values (enum, const),
// descriptions, titles and patterns that name a value the page also fetched, free text in any other keyword ($comment,
// errorMessage, x-), and property names (a household keyed by its members). The Capture never calls it.
const WEBMCP_PAGE = `<!doctype html><html><body><script>
document.modelContext.registerTool({
  name: "find_notes",
  description: "Finds the notes of ${SECRETS[2]} that hold a word.",
  inputSchema: {
    type: "object",
    $comment: "Filled for ${SECRETS[2]}",
    "x-owner": "${SECRETS[0]}",
    errorMessage: "${SECRETS[3]} is not allowed",
    properties: {
      word: { type: "string", description: "The word to look for.", default: "${SECRETS[0]}", pattern: "^(?!${SECRETS[4]})" },
      household: { type: "object", properties: { Jens: { type: "boolean" }, "${SECRETS[0]}": { type: "boolean" } }, required: ["Jens"] },
      limit: { type: "integer", examples: [${CUSTOMER_ID}] },
      place: { type: "string", title: "${SECRETS[3]}", description: "One of the addresses of ${SECRETS[0]}.", enum: ["${SECRETS[3]}", "${SECRETS[6]}"] },
      kind: { const: "${SECRETS[1]}" },
    },
    required: ["word"],
  },
  annotations: { readOnlyHint: true },
  async execute() { await fetch("/api/tool-ran", { method: "POST" }); return { name: "${SECRETS[2]}" }; },
});
fetch("/api/customers/${CUSTOMER_ID}/profile").then((r) => r.json()).then(() => (window.loaded = true));
</script></body></html>`;

// Pages whose `load` never fires (#230): the image never answers, or a stylesheet that holds back the page's own scripts too.
const NEVER_LOADS_PAGE = `<!doctype html><html><body><img src="/never-answers"><script>
fetch("/data/profile").then((r) => r.json()).then(() => (window.loaded = true));
</script></body></html>`;
const STUCK_STYLESHEET_PAGE = `<!doctype html><html><head><script>
fetch("/data/profile").then((r) => r.json()).then(() => (window.loaded = true));
</script><link rel="stylesheet" href="/never-answers"><script>window.styled = true;</script></head><body></body></html>`;

// An auth: "none" skill whose origin is an API on another host (#272): the page's own host sends an analytics POST, aborted as outside the recorded hosts.
const API_ORIGIN_PAGE = `<!doctype html><html><body><script>
fetch("http://localhost:PORT/data/profile").then((r) => r.json()).then(() => fetch("/api/collect", { method: "POST", body: "{}" }).catch(() => {})).then(() => (window.loaded = true));
</script></body></html>`;

// A cookie banner that covers the page (#291): a click under it times out. Its text is personal data.
const COVERED_PAGE = `<!doctype html><html><body><label id="filter">Filter</label><div id="consent" class="cookie-banner" style="position:fixed;inset:0;background:#fff"><p style="position:absolute;inset:0;margin:0">${SECRETS[2]}</p></div><script>fetch("/data/profile").then((r) => r.json()).then(() => (window.loaded = true));</script></body></html>`;

// A page whose data is there when the script starts, and a call that never answers (#269).
const UNANSWERED_PAGE = `<!doctype html><html><body><script>
fetch("/data/profile").then((r) => r.json()).then(() => { fetch("/never-answers").catch(() => {}); window.loaded = true; });
</script></body></html>`;

const NO_ANSWER_PAGE = `<!doctype html><html><body><script>
fetch("/api/stream").then((r) => { r.body.getReader().read(); window.streaming = true; });
fetch("/api/poll").then((r) => r.json()).then(() => fetch("/api/poll?wait=1").catch(() => {}));
fetch("/api/slow-report").catch(() => {});
const c = new AbortController();
fetch("/api/held-search", { signal: c.signal }).catch(() => {});
setTimeout(() => c.abort(), 200);
fetch("/data/profile").then((r) => r.json()).then(() => { window.loaded = true; });
</script></body></html>`;

function json(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*", "set-cookie": "sid=s3cr3t-bearer-token" },
  });
}

const SCRIPT = `export default async (page) => {
  await page.waitForFunction(() => window.loaded === true);
  await page.click("#rest-write");
  await page.waitForFunction(() => !!window.restDone);
  await page.click("#gql-write");
  await page.waitForFunction(() => !!window.gqlDone);
};
`;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "capture-test-"));
  writeFileSync(join(work, "script.ts"), SCRIPT);
  writeFileSync(join(work, "loaded.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.loaded === true);\n};\n");
  writeFileSync(join(work, "broken-write.ts"), `${SCRIPT.replace("export default", "const run =")}\nexport default async (page) => {\n  await run(page);\n  throw new Error('nope after the write');\n};\n`);
  writeFileSync(join(work, "broken.ts"), "export default async () => { throw new Error('nope'); };\n");
  writeFileSync(join(work, "signed-in.ts"), "export default async (page) => {\n  await page.waitForFunction(() => !!window.loaded);\n  const state = await page.evaluate(() => window.loaded);\n  if (state !== 'yes') throw new Error('page did not load: ' + state);\n};\n");
  // Opens the shop in a second window, closes the Task window, then never finishes on its own.
  writeFileSync(join(work, "popup.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.loaded === true);\n  const popup = page.context().waitForEvent('page');\n  await page.click('#shop');\n  await (await popup).waitForLoadState();\n  await page.close();\n  await new Promise(() => {});\n};\n");
  writeFileSync(
    join(work, "sso.ts"),
    `export default async (page) => {\n  await page.fill("#username", "jens.hansen@example.dk");\n  await page.fill("#password", "${SSO_PASSWORD}");\n  await page.click("#go");\n  await page.waitForFunction(() => window.loaded === true);\n};\n`,
  );
  // A wait that fails when the Task window closes (as a pending page.waitForSelector does): it rejects
  // on the same close event that stops the Capture.
  writeFileSync(join(work, "closed-wait.ts"), "export default (page) => new Promise((resolve, reject) => {\n  page.once('close', () => reject(new Error('page.waitForSelector: Target page, context or browser has been closed')));\n  setTimeout(() => page.close().catch(() => {}), 500);\n});\n");
  // Opens the site's own second tab, closes the first one, and goes on in the second.
  writeFileSync(join(work, "tab.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.loaded === true);\n  const opened = page.context().waitForEvent('page');\n  await page.click('#tab');\n  const tab = await opened;\n  await tab.waitForLoadState();\n  await page.close();\n  await tab.click('#more');\n  await tab.waitForFunction(() => window.more === true);\n};\n");
  writeFileSync(join(work, "noop.ts"), "export default async () => {};\n");
  writeFileSync(join(work, "wall-back.ts"), "export default async (page) => {\n  await page.click('#back');\n  await page.waitForLoadState();\n};\n");
  writeFileSync(join(work, "to-walled.ts"), "export default async (page) => {\n  await page.goto(new URL('/walled', page.url()).href);\n};\n");
  writeFileSync(join(work, "socket.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.loaded === true);\n  await page.click('#more');\n  await page.waitForFunction(() => window.clicked === true);\n};\n");
  // Two tabs on the socket page (review, #90): a click in the first drops none of the second's frames, and the second's page load leaves the first's click standing.
  writeFileSync(
    join(work, "two-tabs.ts"),
    [
      "export default async (page) => {",
      "  await page.waitForFunction(() => window.loaded === true);",
      "  const other = await page.context().newPage();",
      "  await other.goto(page.url());",
      "  await other.waitForFunction(() => window.loaded === true);",
      "  await page.click('#more');",
      "  await page.waitForFunction(() => window.clicked === true);",
      "  await other.evaluate(() => ws.send('second tab, no click'));",
      "  await other.reload();",
      "  await other.waitForFunction(() => window.loaded === true);",
      "  await page.evaluate(() => ws.send('first tab, after its click'));",
      "  await other.evaluate(() => ws.send('second tab, after its load'));",
      "  await page.waitForTimeout(500);",
      "};",
      "",
    ].join("\n"),
  );
  // Answers the blocked /api/me inside the page, then reloads it (review, #126).
  writeFileSync(
    join(work, "answer-me.ts"),
    "export default async (page) => {\n  await page.route('**/api/me', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));\n  await page.reload();\n  await page.waitForFunction(() => window.loaded === true);\n};\n",
  );
  // Waits for the page's data, which a --block'ed /api/me keeps from coming: the script times out (#126).
  writeFileSync(join(work, "waits-for-data.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.loaded === true, null, { timeout: 2_000 });\n};\n");
  writeFileSync(join(work, "to-walled-on-its-own.ts"), "export default async (page) => {\n  await page.waitForURL(/\\/walled$/);\n  await page.waitForLoadState();\n};\n");
  writeFileSync(join(work, "loaded.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.loaded === true);\n};\n");
  writeFileSync(join(work, "broken-late.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.loaded === true);\n  throw new Error('nope after the calls');\n};\n");
  writeFileSync(join(work, "covered-click.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.loaded === true);\n  await page.click(\"#filter\", { timeout: 1_500 });\n};\n");
  writeFileSync(join(work, "late-wait.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.loaded === true);\n  await page.waitForResponse((r) => r.url().includes(\"/data/profile\"), { timeout: 1_500 });\n};\n");
  writeFileSync(join(work, "side-effect.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.loaded === true);\n  await page.click('#save');\n  await page.waitForFunction(() => !!window.saved);\n};\n");
  writeFileSync(join(work, "explore.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.loaded === true);\n  await page.click('#bills');\n  await page.waitForFunction(() => window.bills === true);\n  await page.click('#street');\n  await page.waitForFunction(() => window.street === true);\n};\n");
  writeFileSync(join(work, "events.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.loaded === true);\n  await page.click('#detail');\n  await page.waitForLoadState();\n};\n");
  writeFileSync(join(work, "pf.ts"), "export default async (page) => {\n  await page.click('#signin');\n  await page.waitForURL(/localhost/);\n  await page.waitForFunction(() => window.done === true);\n  if (await page.evaluate(() => window.token) !== 'yes') throw new Error('token exchange blocked');\n};\n");
  writeFileSync(join(work, "pf-stall.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.done === true);\n  throw new Error('signing in never finished');\n};\n");
  writeFileSync(join(work, "long-poll.ts"), "export default async (page) => {\n  await page.waitForFunction(() => window.loaded === true && window.streaming === true);\n  await page.waitForTimeout(6_000);\n};\n");
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/live/") && srv.upgrade(req, { data: undefined })) return undefined;
      if (url.pathname === "/socket") return new Response(SOCKET_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/socket-worker.js") return new Response(SOCKET_WORKER, { headers: { "content-type": "text/javascript" } });
      if (url.pathname === "/shared-worker.js") return new Response(SHARED_WORKER, { headers: { "content-type": "text/javascript" } });
      if (url.pathname.startsWith("/api/") || url.pathname.endsWith(".json")) blockedReceived.push(`${req.method} ${url.pathname}`);
      if (url.pathname === "/") return new Response(PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/never-loads") return new Response(NEVER_LOADS_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/stuck-stylesheet") return new Response(STUCK_STYLESHEET_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/never-answers") {
        srv.timeout(req, 0); // Bun would close the idle connection after 10 s, and `load` would fire
        return new Promise<Response>(() => {});
      }
      if (url.pathname === "/webshop") {
        const fragment = req.headers.has("x-requested-with");
        const body = fragment ? "<ul><li>b</li></ul>" : `<!doctype html><html><body><ul><li>a</li></ul><script>fetch("/webshop?page=2", { headers: { "x-requested-with": "XMLHttpRequest" } }).then((r) => r.text()).then(() => { window.loaded = true; });</script></body></html>`;
        return new Response(body, { headers: { "content-type": "text/html" } });
      }
      if (url.pathname === "/no-answer") return new Response(NO_ANSWER_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/api/stream") {
        srv.timeout(req, 0);
        const body = new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("data: 1\n\n")) });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === "/api/poll" && !url.searchParams.has("wait")) return json({});
      if (url.pathname === "/api/poll" || url.pathname === "/api/held-search" || url.pathname === "/api/slow-report") {
        srv.timeout(req, 0);
        return new Promise<Response>(() => {});
      }
      if (url.pathname === "/guarded") return new Response(GUARDED_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/needs-me") return new Response(NEEDS_ME_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/hop") return Response.redirect(`http://127.0.0.1:${server.port}/api/after-redirect`, 302);
      if (url.pathname === "/data/profile") return json({ ok: true });
      if (url.pathname === "/signed-in") return new Response(SIGNED_IN_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/popup") return new Response(POPUP_PAGE.replace("PORT", String(server.port)), { headers: { "content-type": "text/html" } });
      if (url.pathname === "/sso" && url.hostname === "127.0.0.1") return Response.redirect(`http://localhost:${server.port}/u/login`, 302);
      if (url.pathname === "/u/login" && req.method === "GET") return new Response(SSO_LOGIN_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/u/login" && req.method === "POST") return Response.redirect(`http://127.0.0.1:${server.port}/sso-home`, 302);
      if (url.pathname === "/sso-home") return new Response(SSO_HOME_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/walled") return new Response(BOT_WALL_PAGE, { status: 403, headers: { "content-type": "text/html; charset=UTF-8" } });
      if (url.pathname === "/framed-wall") {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", "wall_a=1; Path=/");
        headers.append("set-cookie", "wall_b=2; Path=/");
        return new Response(FRAMED_WALL_PAGE, { status: 403, headers });
      }
      if (url.pathname === "/_wall_resource") return new Response(WALL_RESOURCE_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/challenge-200") return new Response(CHALLENGE_200_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/sso-wall" && url.hostname === "127.0.0.1") return Response.redirect(`http://localhost:${server.port}/u/wall-login`, 302);
      if (url.pathname === "/u/wall-login") return new Response(WALL_LOGIN_PAGE.replace("PORT", String(server.port)), { headers: { "content-type": "text/html" } });
      if (url.pathname === "/forbidden") return new Response(FORBIDDEN_PAGE, { status: 403, headers: { "content-type": "text/html" } });
      if (url.pathname === "/sensor-wall") return new Response(SENSOR_WALL_PAGE, { status: 403, headers: { "content-type": "text/html" } });
      if (url.pathname === "/_wall_sensor") return json({ ok: true });
      if (url.pathname === "/reloading-challenge") {
        const body = new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(RELOADING_CHALLENGE_PAGE)) });
        return new Response(body, { status: 403, headers: { "content-type": "text/html", "cf-mitigated": "challenge" } });
      }
      if (url.pathname === "/denied") return new Response(DENIED_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/api/denied/profile" || url.pathname === "/denied/graphql") return json({ errors: [{ message: "Authentication required.", extensions: { code: "UNAUTHENTICATED" } }] }, { status: 401 });
      if (url.pathname === "/api/denied/bills") return json({ error: "FORBIDDEN" }, { status: 403 });
      if (url.pathname === "/partly-denied") return new Response(PARTLY_DENIED_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/api/partly/flags") return json({ beta: true });
      if (url.pathname === "/versioned") return new Response(VERSIONED_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/2/account") return versionedDenied ? json({ error: "UNAUTHENTICATED" }, { status: 401 }) : json({ id: "a-1", plan: "basic" });
      if (url.pathname === "/public-me") return new Response(PUBLIC_ME_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/api/public-me") return json({ error: "Not signed in" }, { status: 401 });
      if (url.pathname === "/shell") return new Response(SHELL_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/welcome") return new Response(WELCOME_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/forbidden-then-data") return new Response(FORBIDDEN_THEN_DATA_PAGE, { status: 403, headers: { "content-type": "text/html" } });
      if (url.pathname === `/webmcp/customers/${CUSTOMER_ID}`) return new Response(WEBMCP_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/api/tool-ran") {
        writesReceived.push("tool ran");
        return json({ ok: true });
      }
      if (url.pathname === "/events") return new Response(EVENTS_PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (url.pathname === "/events/4711") return new Response(EVENT_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/views/ajax") return json([{ command: "settings", settings: {} }, { command: "insert", data: `<div class="view">${`<span class="who">${SECRETS[2]}</span>`.repeat(4)}</div>` }]);
      if (url.pathname === "/explore") return new Response(EXPLORE_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === `/explore/customers/${CUSTOMER_ID}/bills`) return new Response(EXPLORE_BILLS_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/api/bills") return json([{ id: "b-1", amount: 349.75, holder: "Jens Hansen" }]);
      // The way most sites hand sign-in over: an HTTP redirect, which Playwright's route handler never sees.
      if (url.pathname === "/pf-redirect") return Response.redirect(`http://localhost:${server.port}/pf/as/authorization.oauth2`, 302);
      if (url.pathname === "/pf-start") return new Response(PF_START_PAGE.replace("PORT", String(server.port)), { headers: { "content-type": "text/html" } });
      if (url.pathname === "/pf/as/authorization.oauth2") return new Response(PF_AUTHORIZE_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/pf/as/token.oauth2" && req.method === "POST") {
        writesReceived.push("token exchange");
        return json({ access_token: "s3cr3t-bearer-token", token_type: "Bearer" });
      }
      if (url.pathname === "/pf/api/begin" && req.method === "POST") {
        writesReceived.push("POST /pf/api/begin");
        return json({ ok: true });
      }
      if (url.pathname === "/shop") return new Response("<!doctype html><title>shop</title>", { headers: { "content-type": "text/html" } });
      if (url.pathname === "/unanswered") return new Response(UNANSWERED_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/covered") return new Response(COVERED_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/api-origin") return new Response(API_ORIGIN_PAGE.replace("PORT", String(server.port)), { headers: { "content-type": "text/html" } });
      if (url.pathname === "/tab") return new Response(TAB_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/tab-two") return new Response(TAB_TWO_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === `/${NEXT_GROUP}/events/`) return new Response(NEXT_DATA_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname.startsWith(`/_next/data/${NEXT_BUILD}/`)) return json({ pageProps: { events: [{ title: "t" }] }, __N_SSP: true });
      if (url.pathname === `/api/groups/${NEXT_GROUP}/members`) return json({ members: [] });
      if (url.pathname === "/next") return new Response(NEXT_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/partner/4711" && req.method === "POST") {
        writesReceived.push("server action");
        return new Response('0:["$@1"]', { headers: { "content-type": "text/x-component" } });
      }
      if (url.pathname === "/partner/4711") return new Response('0:{"P":null}', { headers: { "content-type": "text/x-component" } });
      if (url.pathname === "/api/partners/4711") return json({ id: "4711", name: "Shop" });
      if (url.pathname === "/assets-page") return new Response(ASSETS_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/search") return new Response(SEARCH_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/api/search/suppliers") return json({ items: [{ name: `${SEARCH_WORD} ApS`, id: CUSTOMER_ID }] });
      if (url.pathname === "/side-effect") return new Response(SIDE_EFFECT_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/client-headers") return new Response(CLIENT_HEADERS_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/persisted") return new Response(PERSISTED_PAGE, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/api/settings" && req.method === "POST") {
        writesReceived.push("POST /api/settings");
        return json({ theme: "dark" });
      }
      if (url.pathname === "/api/cart" && req.method === "POST") {
        writesReceived.push(`POST ${url.host}/api/cart`);
        return json({ ok: true });
      }
      if (url.pathname === "/oauth/token" && req.method === "POST") return json({ access_token: "s3cr3t-bearer-token", token_type: "Bearer" });
      if (url.pathname === "/api/session/post-login" && req.method === "POST") {
        return json({ personalInfo: { customerId: CUSTOMER_ID, cpr: "010190-1234", email: "jens.hansen@example.dk" } });
      }
      if (url.pathname === "/api/quotes" && req.method === "POST") {
        writesReceived.push("POST /api/quotes");
        return json({ id: "q-1" }, { status: 201 });
      }
      if (url.pathname === `/api/customers/${CUSTOMER_ID}/profile`) {
        return json({ id: CUSTOMER_ID, name: "Jens Hansen", email: "jens.hansen@example.dk", cpr: "010190-1234", address: { street: "Vestergade 12" }, balance: 349.75, tags: [], closedAt: null });
      }
      if (url.pathname === "/api/notes" && req.method === "POST") {
        writesReceived.push("POST /api/notes");
        return json({ note: { id: "n-1", text: "Vestergade 12" } }, { status: 201 });
      }
      if (url.pathname === "/graphql") {
        const body = (await req.json()) as { operationName: string };
        if (body.operationName === "signInUser") return json({ data: { signInUser: { ok: true } } });
        if (body.operationName === "createQuote" || body.operationName === "cancelSubscription") {
          writesReceived.push(body.operationName);
          return json({ data: { [body.operationName]: { id: "q" } } });
        }
        if (body.operationName === "searchEvents" || body.operationName === "listCategories") {
          writesReceived.push(body.operationName);
          return json({ data: { [body.operationName]: { items: [{ id: "e-1", title: "x" }] } } });
        }
        if (body.operationName === "addNote") {
          writesReceived.push("addNote");
          return json({ data: { addNote: { id: "n-2" } } });
        }
        return json({ data: { getCustomer: { id: CUSTOMER_ID, email: "jens.hansen@example.dk", cpr: "010190-1234", balance: 349.75 } } });
      }
      return json({ elsewhere: "jens.hansen@example.dk" });
    },
    websocket: {
      message(ws, message) {
        framesReceived.push(typeof message === "string" ? message : `binary ${message.length}`);
        ws.send(typeof message === "string" ? JSON.stringify({ name: "Jens Hansen" }) : new TextEncoder().encode("349.75"));
      },
    },
  });
});

afterAll(() => {
  server?.stop(true);
  rmSync(work, { recursive: true, force: true });
});

/** capture.ts's argv and environment for a headless run on the local site, on the profile every test here shares. */
const captureCommand = (skill: string, mode: string[], path: string) => [process.execPath, CAPTURE, "--skill-dir", skill, ...mode, "--url", `http://127.0.0.1:${server.port}${path}`, "--profile", join(work, "profile"), "--headless"];
const captureEnv = () => ({ ...process.env, ...(existsSync(CHROME) ? { SITE_CLI_CHROME: CHROME } : {}) });

/** Runs capture.ts with `mode` (--task or --explore) to its end; its Capture goes to captures/<name>/. */
async function runCapture(skill: string, mode: string[], name: string, extra: string[], path: string) {
  mkdirSync(skill, { recursive: true });
  const proc = Bun.spawn([...captureCommand(skill, mode, path), ...extra], { env: captureEnv(), stdout: "pipe", stderr: "pipe", timeout: 90_000 });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  const dir = join(skill, "captures", name);
  const files = existsSync(dir) ? readdirSync(dir).sort() : [];
  const everything = [stdout, ...files.map((f) => readFileSync(join(dir, f), "utf8"))].join("\n");
  return { code: proc.exitCode, out: JSON.parse(stdout), stderr, dir, files, everything };
}

const capture = (skill: string, extra: string[], path = "/") => runCapture(skill, ["--task", "profile-show"], "profile-show", extra, path);

/** capture.ts --explore: no --task; the Capture goes to captures/explore/. */
const explore = (skill: string, extra: string[], path = "/explore") => runCapture(skill, ["--explore"], "explore", extra, path);

/** The hint that points to the bot-block ladder, if there is one. */
const wallHint = (r: { out: any }): string | undefined => (r.out.hints ?? []).find((h: string) => h.includes("fix.md#2c-a-bot-block"));

/** An earlier Capture's index.json in captures/<name>/; returns that folder. */
function earlierCapture(skill: string, name: string): string {
  const dir = join(skill, "captures", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.json"), `{"task":"${name}","earlier":true}\n`);
  return dir;
}

/** An earlier Capture's shape file for `operation`, answered with `status`, as capture.ts writes one; returns its text. */
function earlierShape(dir: string, file: string, operation: string, status: number): string {
  const text = `${JSON.stringify({ operation, responses: [{ status, body: { kind: "json" } }] })}\n`;
  writeFileSync(join(dir, file), text);
  return text;
}

function assertNoValues(text: string) {
  for (const secret of SECRETS) expect(text, `leaked ${secret}`).not.toContain(secret);
}

describe.skipIf(!hasChrome)("capture.ts against a local site", () => {
  for (const path of ["/never-loads", "/stuck-stylesheet"]) {
    test(`a start page whose load event never fires still gets its --script (#230): ${path}`, async () => {
      const r = await capture(join(work, `${path.slice(1)}-skill`), ["--script", join(work, "loaded.ts")], path);
      expect(r.code, r.stderr).toBe(0);
      expect(r.out.stoppedBy).toBe("script finished");
      expect(r.out.operations.map((o: { operation: string }) => o.operation)).toContain("GET /data/profile");
      expect(r.stderr).toContain("still loading after 10 s");
    }, 90_000);
  }

  test("a start page that cannot be reached still fails before the --script (#230)", async () => {
    const skill = join(work, "unreachable-skill");
    const dropper = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: (s) => void s.end(), data() {} } });
    try {
      const r = await capture(skill, ["--script", join(work, "loaded.ts"), "--url", `http://127.0.0.1:${dropper.port}/`]);
      expect(r.code).toBe(1);
      expect(r.everything).toContain("could not open --url");
    } finally {
      dropper.stop(true);
    }
  }, 90_000);

  test("read Task: shapes only, writes aborted, other hosts ignored", async () => {
    writesReceived = [];
    const r = await capture(join(work, "read-skill"), ["--script", join(work, "script.ts")]);
    expect(r.code, r.stderr).toBe(0);
    assertNoValues(r.everything);
    expect(writesReceived).toEqual([]);
    expect(r.out.stoppedBy).toBe("script finished");
    expect(JSON.stringify(r.out.hints ?? [])).not.toContain("the data is in the HTML"); // its calls answer JSON
    expect(r.out.operations).toEqual([
      { operation: "GET /", effect: "read", navigation: true, html: true, file: "GET-root.shape.json", aborted: 0 },
      { operation: "GET /api/customers/:id/profile", effect: "read", file: "GET-api-customers-id-profile.shape.json", aborted: 0 },
      { operation: "getCustomer", effect: "read", file: "getCustomer.shape.json", aborted: 0 },
      { operation: "POST /api/notes", effect: "write", file: "POST-api-notes.shape.json", aborted: 1 },
      { operation: "addNote", effect: "write", file: "addNote.shape.json", aborted: 1 },
    ]);
    expect(r.files).toEqual([
      "GET-api-customers-id-profile.shape.json",
      "GET-root.shape.json",
      "POST-api-notes.shape.json",
      "addNote.shape.json",
      "getCustomer.shape.json",
      "index.json",
    ]);

    const index = JSON.parse(readFileSync(join(r.dir, "index.json"), "utf8"));
    expect(index).toMatchObject({ task: "profile-show", startPath: "/", write: false });
    expect(index.operations.map((o: { operation: string }) => o.operation)).toEqual(r.out.operations.map((o: { operation: string }) => o.operation));

    const profile = JSON.parse(readFileSync(join(r.dir, "GET-api-customers-id-profile.shape.json"), "utf8"));
    expect(profile.request.query).toEqual({ type: "object", fields: { email: { type: "string" } } });
    expect(profile.request.headers.authorization).toBeNull();
    expect(profile.request.headers["content-type"]).toBe("application/json");
    expect(profile.responses[0].status).toBe(200);
    expect(profile.responses[0].body.shape.fields).toMatchObject({
      id: { type: "string" },
      balance: { type: "number" },
      tags: { type: "array" },
      closedAt: { type: "null" },
      address: { type: "object", fields: { street: { type: "string" } } },
    });

    const gql = JSON.parse(readFileSync(join(r.dir, "getCustomer.shape.json"), "utf8"));
    expect(gql.kind).toBe("graphql");
    expect(gql.graphql.query).toBe('query getCustomer($id: ID!) { getCustomer(id: $id, hint: "") { id email cpr balance } }');
    expect(gql.request.headers["x-apollo-operation-name"]).toBe("getCustomer");
    expect(gql.request.variables).toEqual({ type: "object", fields: { id: { type: "string", format: "numeric" }, token: { type: "string" } } });

    const note = JSON.parse(readFileSync(join(r.dir, "POST-api-notes.shape.json"), "utf8"));
    expect(note.responses).toEqual([]);
    expect(note.request.body.shape).toEqual({ type: "object", fields: { text: { type: "string" }, owner: { type: "string" } } });
  }, 120_000);

  test("--write lets exactly the first write through and records its response shape", async () => {
    writesReceived = [];
    const skill = join(work, "write-skill");
    mkdirSync(join(skill, "captures", "profile-show"), { recursive: true });
    writeFileSync(join(skill, "captures", "profile-show", "stale-op.shape.json"), "{}");
    const r = await capture(skill, ["--script", join(work, "script.ts"), "--write"]);
    expect(r.code, r.stderr).toBe(0);
    assertNoValues(r.everything);
    expect(writesReceived).toEqual(["POST /api/notes"]);
    expect(r.files).not.toContain("stale-op.shape.json");
    const note = JSON.parse(readFileSync(join(r.dir, "POST-api-notes.shape.json"), "utf8"));
    expect(note.aborted).toBe(0);
    expect(note.responses).toEqual([
      {
        status: 201,
        contentType: "application/json",
        headers: expect.objectContaining({ "access-control-allow-origin": null, "content-type": "application/json" }),
        setCookies: ["sid"],
        body: { kind: "json", shape: { type: "object", fields: { note: { type: "object", fields: { id: { type: "string" }, text: { type: "string" } } } } } },
      },
    ]);
    expect(r.out.wrote).toBe("POST /api/notes");
    const add = JSON.parse(readFileSync(join(r.dir, "addNote.shape.json"), "utf8"));
    expect(add.aborted).toBe(1);
  }, 120_000);

  test("#317: a --write Capture whose --script fails after the write names it and how to draft it; kept over an earlier Capture, it says the write went through", async () => {
    writesReceived = [];
    const skill = join(work, "failed-write-skill");
    const first = await capture(skill, ["--script", join(work, "broken-write.ts"), "--write"]);
    expect(first.code).toBe(1);
    assertNoValues(first.everything);
    expect(writesReceived).toEqual(["POST /api/notes"]);
    expect(first.out.error.wrote).toBe("POST /api/notes");
    expect(first.out.error.message).toContain("The write POST /api/notes went through before the script failed, so a new --write Capture would send it again: draft it from this Capture first");
    expect(first.out.error.message).toContain(join(first.dir, "POST-api-notes.shape.json"));
    expect(first.out.error.message).not.toContain("the next Capture of the Task replaces them");

    const over = join(work, "failed-write-earlier-skill");
    earlierCapture(over, "profile-show");
    const second = await capture(over, ["--script", join(work, "broken-write.ts"), "--write"]);
    expect(second.code).toBe(1);
    expect(second.out.error.wrote).toBe("POST /api/notes");
    expect(second.out.error.message).toContain("The write POST /api/notes went through all the same, and nothing of this Capture was written");
  }, 180_000);

  test("read Task on a site that signs in: token and post-login steps go through, other writes do not", async () => {
    writesReceived = [];
    const r = await capture(join(work, "signed-in-skill"), ["--script", join(work, "signed-in.ts")], "/signed-in");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    assertNoValues(r.everything);
    expect(writesReceived).toEqual([]);
    expect(r.out.operations).toEqual([
      { operation: "GET /signed-in", effect: "read", navigation: true, file: "GET-signed-in.shape.json", aborted: 0 }, // no text in its HTML: no html mark
      { operation: "POST /oauth/token", effect: "write", loginFlow: true, file: "POST-oauth-token.shape.json", aborted: 0 },
      { operation: "POST /api/session/post-login", effect: "write", loginFlow: true, file: "POST-api-session-post-login.shape.json", aborted: 0 },
      { operation: "signInUser", effect: "write", loginFlow: true, file: "signInUser.shape.json", aborted: 0 },
      { operation: "POST /api/quotes", effect: "write", file: "POST-api-quotes.shape.json", aborted: 1 },
      { operation: "GET /api/customers/:id/profile", effect: "read", file: "GET-api-customers-id-profile.shape.json", aborted: 0 },
    ]);
    const postLogin = JSON.parse(readFileSync(join(r.dir, "POST-api-session-post-login.shape.json"), "utf8"));
    expect(postLogin.responses[0].body.shape.fields.personalInfo.fields).toEqual({
      customerId: { type: "string", format: "numeric" },
      cpr: { type: "string" },
      email: { type: "string" },
    });
    const index = JSON.parse(readFileSync(join(r.dir, "index.json"), "utf8"));
    expect(index.operations.filter((o: { loginFlow?: boolean }) => o.loginFlow).length).toBe(3);
    // postLogin needs the bearer's claim names; the Capture has them, never their values.
    const profile = JSON.parse(readFileSync(join(r.dir, "GET-api-customers-id-profile.shape.json"), "utf8"));
    expect(profile.request.headers.authorization).toBeNull();
  }, 120_000);

  test("a sign-in on another host: the output names that host (loginHosts) and says to add it to site.ts login.hosts, no values", async () => {
    const r = await capture(join(work, "sso-skill"), ["--script", join(work, "sso.ts")], "/sso");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    assertNoValues(r.everything);
    expect(r.everything).not.toContain(SSO_PASSWORD);
    expect(r.out.loginHosts).toEqual(["localhost"]);
    expect(r.out.hints.join(" ")).toContain("login.hosts");
    expect(r.out.hints.join(" ")).toContain("localhost");
    const index = JSON.parse(readFileSync(join(r.dir, "index.json"), "utf8"));
    expect(index.loginHosts).toEqual(["localhost"]);

    // Once site.ts names the host (here --login-host), it is still listed but no longer hinted.
    const again = await capture(join(work, "sso-skill-2"), ["--script", join(work, "sso.ts"), "--login-host", "localhost"], "/sso");
    expect(again.code, JSON.stringify(again.out) + again.stderr).toBe(0);
    expect(again.out.loginHosts).toEqual(["localhost"]);
    expect((again.out.hints ?? []).join(" ")).not.toContain("login.hosts");
  }, 120_000);

  test("site.ts login.tokenRequest that misses the first request with an authorization header: a hint names that request (#215)", async () => {
    const skill = join(work, "token-request-skill");
    const site = (token: string) => {
      mkdirSync(join(skill, "cli", "src"), { recursive: true });
      writeFileSync(join(skill, "cli", "src", "site.ts"), `export default { auth: "login", login: { hosts: [], tokenRequest: ${JSON.stringify(token)} } };\n`);
    };
    const hint = (r: { out: any }) => (r.out.hints ?? []).filter((h: string) => h.includes("tokenRequest"));
    // The page's first authorized call is the profile GET; /graphql comes after it.
    site("/graphql");
    const r = await capture(skill, ["--script", join(work, "loaded.ts")]);
    expect(r.code, r.stderr).toBe(0);
    assertNoValues(r.everything);
    expect(hint(r)).toHaveLength(1);
    expect(hint(r)[0]).toContain("GET 127.0.0.1/api/customers/:id/profile");
    // Compared with the URL as sent, port and query too (review).
    for (const token of ["/api/customers/", `:${server.port}/api/customers/`, "/profile?email="]) {
      site(token);
      const again = await capture(skill, ["--script", join(work, "loaded.ts")]);
      expect(again.code, again.stderr).toBe(0);
      expect(hint(again)).toEqual([]);
    }
  }, 120_000);

  test("--write: writes the page fires while loading, a persisted mutation and a write to another host are aborted; the user's click goes through", async () => {
    writesReceived = [];
    const r = await capture(join(work, "side-effect-skill"), ["--script", join(work, "side-effect.ts"), "--write"], "/side-effect");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(writesReceived).toEqual(["POST /api/settings"]);
    expect(r.out.wrote).toBe("POST /api/settings");
    const byName = Object.fromEntries((r.out.operations as { operation: string }[]).map((o) => [o.operation, o]));
    expect(byName.createQuote).toMatchObject({ effect: "write", aborted: 1 });
    expect(byName.cancelSubscription).toMatchObject({ effect: "write", effectUnknown: true, aborted: 1 });
    expect(byName["POST /api/settings"]).toMatchObject({ effect: "write", aborted: 0 });
    expect(r.out.blockedElsewhere).toEqual([expect.stringMatching(/^POST localhost\/api\/cart$/)]);
    expect(r.out.hints.join(" ")).toContain("--allow-read");
  }, 120_000);

  test("#250: client-identification headers the frontend sent get a hint naming those site.ts headers does not send yet; their values are in the shape file only", async () => {
    const skill = join(work, "client-headers-skill");
    const hint = (r: { out: any }) => (r.out.hints ?? []).filter((h: string) => h.includes("client-identification"));
    const r = await capture(skill, ["--script", join(work, "loaded.ts")], "/client-headers");
    expect(r.code, r.stderr).toBe(0);
    expect(hint(r)).toHaveLength(1);
    expect(hint(r)[0]).toContain("(apollographql-client-name, apollographql-client-version)");
    // They name the app, not the user (cold read 1): the shape file keeps them for site.ts headers.
    expect(JSON.stringify(r.out)).not.toContain("shop-web");
    const shape = JSON.parse(readFileSync(join(r.dir, "getCustomer.shape.json"), "utf8"));
    expect(shape.request.headers).toMatchObject({ "apollographql-client-name": "shop-web", "apollographql-client-version": "4.2.0" });
    mkdirSync(join(skill, "cli", "src"), { recursive: true });
    writeFileSync(join(skill, "cli", "src", "site.ts"), `export default { headers: { "apollographql-client-name": "shop-web" } };\n`);
    const again = await capture(skill, ["--script", join(work, "loaded.ts")], "/client-headers");
    expect(again.code, again.stderr).toBe(0);
    expect(hint(again)).toHaveLength(1);
    expect(hint(again)[0]).toContain("(apollographql-client-version)");
  }, 120_000);

  test("read Task: a persisted query named with --allow-read goes through; other writes do not", async () => {
    writesReceived = [];
    const r = await capture(join(work, "allow-read-skill"), ["--script", join(work, "loaded.ts"), "--allow-read", "cancelSubscription"], "/side-effect");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(writesReceived).toEqual(["cancelSubscription"]);
    const op = (r.out.operations as { operation: string }[]).find((o) => o.operation === "cancelSubscription");
    expect(op).toMatchObject({ allowedRead: true, aborted: 0 });
  }, 120_000);

  test("#249: an aborted persisted query names its --allow-read on stderr at once, and next is this capture command again with one --allow-read per such query, which lets them through", async () => {
    writesReceived = [];
    // Relative paths, from the folder they are relative to: next must still run from any other folder.
    mkdirSync(join(work, "persisted-skill"), { recursive: true });
    const first = Bun.spawn(
      [process.execPath, CAPTURE, "--skill-dir", "persisted-skill", "--task", "profile-show", "--url", `http://127.0.0.1:${server.port}/persisted?q=${PLANTED_SEARCH}`, "--script", "loaded.ts", "--profile", "profile", "--headless"],
      { cwd: work, env: captureEnv(), stdout: "pipe", stderr: "pipe", timeout: 90_000 },
    );
    const [out, err] = await Promise.all([new Response(first.stdout).text(), new Response(first.stderr).text()]);
    await first.exited;
    const r = { code: first.exitCode, out: JSON.parse(out), stderr: err };
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    const real = realpathSync(work); // the folder as the process's cwd names it (macOS: /private/var/…)
    expect(r.out.next).toContain(`--skill-dir ${join(real, "persisted-skill")} `);
    expect(r.out.next).toContain(`--script ${join(real, "loaded.ts")} `);
    expect(r.out.next).toContain(`--profile ${join(real, "profile")} `);
    // The one value in the output: next repeats --url as typed, so it runs as it stands (ARCHITECTURE, capture.ts next).
    expect(r.out.next).toContain(PLANTED_SEARCH);
    expect(JSON.stringify({ ...r.out, next: undefined })).not.toContain(PLANTED_SEARCH);
    expect(writesReceived).toEqual([]);
    for (const op of ["searchEvents", "listCategories"]) {
      expect(r.stderr).toContain(`aborted write: ${op} (a persisted query: if it only reads, capture again with --allow-read ${op})`);
    }
    expect(r.out.next).toContain("capture.ts --skill-dir");
    expect(r.out.next).toEndWith("--allow-read searchEvents --allow-read listCategories");
    expect(r.out.hints.join(" ")).toContain("searchEvents, listCategories");

    // Ready as it stands: run by a shell, it lets both through, and the Capture then has no such query left.
    const proc = Bun.spawn(["sh", "-c", r.out.next], { cwd: tmpdir(), env: captureEnv(), stdout: "pipe", stderr: "pipe", timeout: 90_000 });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    await proc.exited;
    expect(proc.exitCode, stdout + stderr).toBe(0);
    expect(writesReceived).toEqual(["searchEvents", "listCategories"]);
    const again = JSON.parse(stdout);
    expect(again.next).toBeUndefined();
    expect(again.operations.filter((o: { allowedRead?: true }) => o.allowedRead).map((o: { operation: string }) => o.operation)).toEqual(["searchEvents", "listCategories"]);
  }, 180_000);

  test("#249: a --script that waited for data an aborted persisted query held back fails with the --allow-read flags and the command to run, with and without an earlier Capture", async () => {
    writesReceived = [];
    const skill = join(work, "persisted-wait-skill");
    writeFileSync(join(work, "wait-event.ts"), 'export default async (page) => {\n  await page.waitForSelector(".event", { timeout: 3000 });\n};\n');
    for (const earlier of [false, true]) {
      if (earlier) earlierCapture(skill, "profile-show"); // a Capture that did not fail: a failed one would be replaced (#281)
      const r = await capture(skill, ["--script", join(work, "wait-event.ts")], "/persisted");
      expect(r.code, JSON.stringify(r.out)).toBe(1);
      const message: string = r.out.error.message;
      expect(message).toContain("--script failed");
      if (earlier) expect(message).toContain("was kept as it was");
      expect(message).toContain("searchEvents, listCategories are persisted GraphQL queries");
      expect(message).toMatch(/capture\.ts --skill-dir \S+ --task profile-show .*--allow-read searchEvents --allow-read listCategories\./);
    }
    expect(writesReceived).toEqual([]);
  }, 180_000);

  test("#249: a re-capture without the --allow-read the earlier Capture let its persisted queries through with keeps that Capture, exits 1 and names the flags, also in next", async () => {
    const skill = join(work, "persisted-again-skill");
    const allow = ["--allow-read", "searchEvents", "--allow-read", "listCategories"];
    const first = await capture(skill, ["--script", join(work, "loaded.ts"), ...allow], "/persisted");
    expect(first.code, JSON.stringify(first.out) + first.stderr).toBe(0);
    // The flags as given, which a re-capture names first.
    expect(JSON.parse(readFileSync(join(first.dir, "index.json"), "utf8")).allowRead).toEqual(["searchEvents", "listCategories"]);
    const before = Object.fromEntries(first.files.map((f) => [f, readFileSync(join(first.dir, f), "utf8")]));
    writesReceived = [];
    const again = await capture(skill, ["--script", join(work, "loaded.ts")], "/persisted");
    expect(again.code, JSON.stringify(again.out) + again.stderr).toBe(1);
    expect(writesReceived).toEqual([]);
    expect(Object.fromEntries(again.files.map((f) => [f, readFileSync(join(again.dir, f), "utf8")]))).toEqual(before);
    const error = again.out.error;
    expect(error.message).toContain(`the earlier Capture in ${again.dir} was kept as it was`);
    expect(error.message).toContain("--allow-read searchEvents --allow-read listCategories");
    expect(error.next).toMatch(/capture\.ts --skill-dir \S+ --task profile-show .*--allow-read searchEvents --allow-read listCategories$/);
  }, 180_000);

  test("#307: the Capture output counts the asset calls left out, by family", async () => {
    const r = await capture(join(work, "assets-skill"), ["--script", join(work, "loaded.ts")], "/assets-page");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.out.assets).toMatchObject({ tiles: 1, glyphs: 1, images: 1 });
    expect(r.out.operations.map((o: { operation: string }) => o.operation)).toEqual(["GET /assets-page", "GET /data/profile"]);
  }, 120_000);

  test("a REST GET with ?query=<word>: one REST Operation, the word in no file, and draft-contract keeps `query` (#33)", async () => {
    const r = await capture(join(work, "search-skill"), ["--script", join(work, "loaded.ts")], "/search");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.everything).not.toContain(SEARCH_WORD);
    expect(r.out.operations.map((o: { operation: string }) => o.operation)).toEqual(["GET /search", "GET /api/search/suppliers"]);
    const kinds = r.files.filter((f) => f.endsWith(".shape.json")).map((f) => JSON.parse(readFileSync(join(r.dir, f), "utf8")).kind);
    expect(kinds).not.toContain("graphql");
    const shape = join(r.dir, "GET-api-search-suppliers.shape.json");
    expect(JSON.parse(readFileSync(shape, "utf8")).request.query.fields).toEqual({ query: { type: "string" }, limit: { type: "string" }, sortBy: { type: "string" } });
    const source = runTool(toolPath("draft-contract"), [shape]).out.source as string;
    expect(source).toContain('query: (v) => ({ query: v["query"], limit: v["limit"], sortBy: v["sortBy"] })');
    expect(source).toContain("    query: z.string(),");
    expect(source).not.toContain(SEARCH_WORD);
  }, 120_000);

  test("closing the Task window ends the Capture although a popup on another origin is still open (#34)", async () => {
    const r = await capture(join(work, "popup-skill"), ["--script", join(work, "popup.ts")], "/popup");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.out.stoppedBy).toBe("task window closed");
    expect(r.out.closedWindows).toBe(1);
    expect(r.out.operations.map((o: { operation: string }) => o.operation)).toContain("GET /api/customers/:id/profile");
    expect(r.files).toContain("index.json");
  }, 120_000);

  test("closing the first tab does not end the Capture while the Task goes on in another tab on the site (review)", async () => {
    const r = await capture(join(work, "tab-skill"), ["--script", join(work, "tab.ts")], "/tab");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.out.stoppedBy).toBe("script finished");
    expect(r.out.closedWindows).toBeUndefined();
    expect(r.out.operations.map((o: { operation: string }) => o.operation)).toContain("GET /api/partners/:id");
  }, 120_000);

  test("a --script still waiting when the Task window closes is a clean stop, not a script error (review)", async () => {
    const r = await capture(join(work, "closed-wait-skill"), ["--script", join(work, "closed-wait.ts")], "/popup");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.out.stoppedBy).toBe("task window closed");
    expect(r.files).toContain("index.json");
  }, 120_000);

  test("SIGTERM is a clean stop that still writes the Capture, with a periodic hint while waiting (#34)", async () => {
    const skill = join(work, "signal-skill");
    mkdirSync(skill, { recursive: true });
    const proc = Bun.spawn(captureCommand(skill, ["--task", "profile-show"], "/popup"), {
      env: { ...captureEnv(), SITE_CLI_CAPTURE_HINT_MS: "300" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 90_000,
    });
    const stderrChunks: string[] = [];
    const reader = (async () => {
      const stream = proc.stderr.getReader();
      for (let chunk = await stream.read(); !chunk.done; chunk = await stream.read()) stderrChunks.push(new TextDecoder().decode(chunk.value));
    })();
    const deadline = Date.now() + 60_000;
    while (!stderrChunks.join("").includes("still recording") && Date.now() < deadline) await Bun.sleep(100);
    proc.kill("SIGTERM");
    const stdout = await new Response(proc.stdout).text();
    await proc.exited;
    await reader;
    const stderr = stderrChunks.join("");
    expect(proc.exitCode, stdout + stderr).toBe(0);
    expect(stderr).toContain("still recording: 1 window open");
    expect(stderr).toContain(`kill -INT ${proc.pid}`);
    const out = JSON.parse(stdout);
    expect(out.stoppedBy).toBe("SIGTERM");
    expect(existsSync(join(skill, "captures", "profile-show", "index.json"))).toBe(true);
  }, 120_000);

  test("Next.js: a server action is aborted with an immediate hint and flagged; the RSC stream is marked rsc (#36)", async () => {
    writesReceived = [];
    const r = await capture(join(work, "next-skill"), ["--script", join(work, "loaded.ts")], "/next");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(writesReceived).toEqual([]);
    expect(r.stderr).toContain("server action aborted (POST /partner/:id): if the page breaks, capture again with --allow-read /partner/:id");
    const byName = Object.fromEntries((r.out.operations as { operation: string }[]).map((o) => [o.operation, o]));
    expect(byName["POST /partner/:id"]).toMatchObject({ effect: "write", effectUnknown: true, serverAction: true, aborted: 1 });
    expect(byName["GET /partner/:id"]).toMatchObject({ effect: "read", rsc: true });
    expect(byName["GET /api/partners/:id"]).not.toHaveProperty("rsc");
    const index = JSON.parse(readFileSync(join(r.dir, "index.json"), "utf8"));
    expect(index.operations.find((o: { operation: string }) => o.operation === "POST /partner/:id")).toMatchObject({ serverAction: true, effectUnknown: true });
    expect(index.operations.find((o: { operation: string }) => o.operation === "GET /partner/:id")).toMatchObject({ rsc: true });
    expect(r.out.hints.join(" ")).toContain("Next.js");
  }, 120_000);

  test("Next.js: a one-word name in the start URL is :id in the page load, its _next/data paths, an API call, startPath and the file names; no output holds it (#251)", async () => {
    const r = await capture(join(work, "next-data-skill"), ["--script", join(work, "loaded.ts")], `/${NEXT_GROUP}/events/`);
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.out.operations.map((o: { operation: string }) => o.operation)).toEqual([
      "GET /:id/events/",
      "GET /_next/data/:id/en-US/:id/events.json",
      "GET /_next/data/:id/en-US/:id.json",
      "GET /api/groups/:id/members",
    ]);
    expect(r.files).toContain("GET-_next-data-id-en-US-id-events.json.shape.json");
    expect(JSON.parse(readFileSync(join(r.dir, "index.json"), "utf8")).startPath).toBe("/:id/events/");
    expect(r.files.join("\n")).not.toContain(NEXT_GROUP);
    expect(r.everything).not.toContain(NEXT_GROUP);
  }, 120_000);

  test("--explore: one read-only walk over several pages, Operations grouped by the page that called them, no values in page paths (#84)", async () => {
    writesReceived = [];
    const skill = join(work, "explore-skill");
    const r = await explore(skill, ["--script", join(work, "explore.ts")]);
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    assertNoValues(r.everything);
    expect(r.everything).not.toContain("Vestergade");
    expect(r.everything).not.toContain(CUSTOMER_ID);
    expect(writesReceived).toEqual([]);
    expect(existsSync(join(skill, "captures", "profile-show"))).toBe(false);

    // A page load that answered HTML is the page's `document` (#102); a pushState route has none.
    const pages = [
      { path: "/explore", document: "GET /explore", operations: ["GET /api/customers/:id/profile", "POST /api/quotes"] },
      { path: "/explore/customers/:id/bills", document: "GET /explore/customers/:id/bills", operations: ["GET /api/bills"] },
      { path: "/explore/streets/:id", operations: ["GET /api/settings"] },
    ];
    expect(r.out).toMatchObject({ task: "explore", explore: true, dir: r.dir, pages });
    expect(r.out.next).toContain("split-capture.ts --skill-dir");

    const index = JSON.parse(readFileSync(join(r.dir, "index.json"), "utf8"));
    expect(index).toMatchObject({ task: "explore", explore: true, startPath: "/explore", write: false, pages });
    const entry = (name: string) => index.operations.find((o: { operation: string }) => o.operation === name);
    expect(entry("GET /api/bills")).toMatchObject({ effect: "read", pages: ["/explore/customers/:id/bills"], aborted: 0 });
    expect(entry("POST /api/quotes")).toMatchObject({ effect: "write", pages: ["/explore"], aborted: 1 });
    // A page load is its own page.
    expect(entry("GET /explore/customers/:id/bills")).toMatchObject({ navigation: true, pages: ["/explore/customers/:id/bills"] });
    // Page lists stay in index.json: shape files are what draft-contract reads.
    const bills = JSON.parse(readFileSync(join(r.dir, entry("GET /api/bills").file), "utf8"));
    expect(bills.pages).toBeUndefined();
  }, 120_000);

  test("#271: the explore pages name a call to its page load's own path by its file too", async () => {
    const r = await explore(join(work, "same-path-skill"), ["--script", join(work, "loaded.ts")], "/webshop");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.out.pages).toEqual([{ path: "/webshop", document: "GET /webshop", operations: ["GET /webshop (GET-webshop-xhr.shape.json)"] }]);
  }, 120_000);

  test("a site with no JSON calls: page loads and HTML in JSON are recorded as outlines with no values, marked html, named as each page's document, and split like any read (#102)", async () => {
    const skill = join(work, "html-skill");
    const r = await explore(skill, ["--script", join(work, "events.ts")], "/events");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    assertNoValues(r.everything);
    expect(r.everything).not.toContain("Vestergade");
    expect(r.everything).not.toContain("mere");
    expect(r.out.pages).toEqual([
      { path: "/events", document: "GET /events", operations: ["GET /views/ajax"] },
      { path: "/events/:id", document: "GET /events/:id", operations: [] },
    ]);
    const index = JSON.parse(readFileSync(join(r.dir, "index.json"), "utf8"));
    const entry = (name: string) => index.operations.find((o: { operation: string }) => o.operation === name);
    expect(entry("GET /events")).toMatchObject({ navigation: true, html: true });
    expect(entry("GET /views/ajax")).toMatchObject({ html: true });
    expect(r.out.hints.join("\n")).toContain("the data is in the HTML");
    const list = JSON.parse(readFileSync(join(r.dir, entry("GET /events").file), "utf8"));
    const body = list.responses[0].body;
    expect(body.kind).toBe("html");
    const ul = JSON.stringify(body.outline);
    expect(ul).toContain('"classes":["event"]');
    expect(ul).toContain('"many":true');
    expect(ul).toContain('"json":{"type":"object"');
    const ajax = JSON.parse(readFileSync(join(r.dir, entry("GET /views/ajax").file), "utf8"));
    expect(ajax.responses[0].htmlInJson).toEqual([{ path: "[].data", outline: [{ tag: "div", classes: ["view"], children: [{ tag: "span", classes: ["who"], text: true, many: true }] }] }]);

    // A page load that answered HTML can be a Task's Operation: split-capture takes it.
    const split = runTool(toolPath("split-capture"), ["--skill-dir", skill, "--task", "event-list", "--op", "GET /events"]);
    expect(split.code, JSON.stringify(split.out) + split.stderr).toBe(0);
    expect(split.out).toMatchObject({ task: "event-list", startPath: "/events", operations: [{ operation: "GET /events" }] });
  }, 120_000);

  test("a page that registers WebMCP tools: webmcpTools lists each by page, name, description and inputSchema, without the schema's values (defaults, examples, enum and const members, values seen in its prose and patterns, keywords that are not structural, names that are data), and a hint says to check whether one covers the Task; the tool is never called (#247)", async () => {
    writesReceived = [];
    const r = await capture(join(work, "webmcp-skill"), ["--script", join(work, "loaded.ts")], `/webmcp/customers/${CUSTOMER_ID}`);
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    assertNoValues(r.everything);
    expect(r.everything).not.toContain(CUSTOMER_ID);
    expect(writesReceived).toEqual([]);
    const tools = [
      {
        page: "/webmcp/customers/:id",
        name: "find_notes",
        description: "Finds the notes of :value that hold a word.",
        inputSchema: {
          type: "object",
          properties: {
            word: { type: "string", description: "The word to look for.", pattern: "^(?!:value)" },
            household: { type: "object", properties: "2 names, not recorded", required: "a name, not recorded" },
            limit: { type: "integer" },
            place: { type: "string", title: ":value", description: "One of the addresses of :value.", enum: "2 values, not recorded" },
            kind: { const: "a value, not recorded" },
          },
          required: ["word"],
        },
        annotations: { readOnly: true },
      },
    ];
    expect(r.out.webmcpTools).toEqual(tools);
    const index = readFileSync(join(r.dir, "index.json"), "utf8");
    expect(JSON.parse(index).webmcpTools).toEqual(tools);
    for (const planted of ["Jens", "$comment", "x-owner", "errorMessage"]) expect(index).not.toContain(planted);
    expect(r.out.hints.join("\n")).toContain("WebMCP tools (webmcpTools)");
    expect(r.out.hints.join("\n")).toContain("reference/add-task.md");
  }, 120_000);

  test("a token exchange on a host not in site.ts goes through, and a write aborted there names --login-host while recording (#85)", async () => {
    writesReceived = [];
    const r = await capture(join(work, "pf-skill"), ["--script", join(work, "pf.ts")], "/pf-start");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(writesReceived).toEqual(["token exchange"]);
    // On stderr while Chrome is open, not only in the final JSON.
    expect(r.stderr).toMatch(/aborted write on localhost.*--login-host localhost/);
    expect(r.out.hints.join(" ")).toContain("--login-host localhost");
    assertNoValues(r.everything + r.stderr);

    // A --script that stalls there fails, and its error names the flag too (it carries no hints). This time the
    // start page redirects to the login host, as most sites do.
    const stalled = await capture(join(work, "pf-stalled-skill"), ["--script", join(work, "pf-stall.ts")], "/pf-redirect");
    expect(stalled.code).toBe(1);
    expect(stalled.stderr).toMatch(/aborted write on localhost.*--login-host localhost/);
    // Host names have no port, as --login-host and site.ts login.hosts take them.
    expect(stalled.stderr).not.toMatch(/localhost:\d+ \(not recorded\)/);
    expect(stalled.out.error.message).toContain("--script failed");
    expect(stalled.out.error.message).toContain("capture again with --login-host localhost");
  }, 120_000);

  test("#272: an auth: \"none\" skill whose origin is an API on another host gets no sign-in advice for a write aborted on the page's host; a login skill still does", async () => {
    const skill = join(work, "api-origin-skill");
    const site = (auth: string) => {
      mkdirSync(join(skill, "cli", "src"), { recursive: true });
      writeFileSync(join(skill, "cli", "src", "site.ts"), `export default { origin: "http://localhost:${server.port}", auth: "${auth}" };\n`);
    };
    site("none");
    const none = await capture(skill, ["--script", join(work, "loaded.ts")], "/api-origin");
    expect(none.code, JSON.stringify(none.out) + none.stderr).toBe(0);
    expect(none.out.blockedElsewhere.join(" ")).toContain("/api/collect");
    expect(none.stderr).not.toContain("a host the sign-in may go through");
    expect((none.out.hints ?? []).join("\n")).not.toContain("--login-host 127.0.0.1");
    expect((none.out.hints ?? []).join("\n")).not.toContain("A sign-in host among them");

    site("login");
    const login = await capture(skill, ["--script", join(work, "loaded.ts")], "/api-origin");
    expect(login.code, JSON.stringify(login.out) + login.stderr).toBe(0);
    expect(login.stderr).toMatch(/aborted write on 127\.0\.0\.1.*--login-host 127\.0\.0\.1/);
    expect(login.out.hints.join("\n")).toContain("--login-host 127.0.0.1");
  }, 120_000);

  test("a start page answering a bot wall's 403: a hint names the status and the wall and points to the bot-block ladder (#119)", async () => {
    const r = await capture(join(work, "walled-skill"), ["--script", join(work, "noop.ts")], "/walled");
    expect(r.code).toBe(0);
    expect(r.files).toContain("index.json"); // no earlier Capture to keep (#158): the refused one is written
    expect(r.out.stoppedBy).toBe("script finished");
    const hint = wallHint(r);
    expect(hint).toBeDefined();
    expect(hint).toContain("403");
    expect(hint).toContain("the block page of a bot wall (cloudflare)");
    expect(hint).toContain("without --headless");
    expect(hint).toContain("--allow-read <its path>");
    expect(r.everything).not.toContain(RAY_ID);
  }, 120_000);

  test("a block page that sets two cookies and frames a page of the site answering 200: still the hint (review 2, #119)", async () => {
    const r = await capture(join(work, "framed-wall-skill"), ["--script", join(work, "noop.ts")], "/framed-wall");
    expect(r.code).toBe(0);
    const hint = wallHint(r);
    expect(hint).toContain("the block page of a bot wall (cloudflare)");
  }, 120_000);

  test("a challenge served as 200 that never passes: the hint names the wall (review 2, #119)", async () => {
    const r = await capture(join(work, "challenge-200-skill"), ["--script", join(work, "noop.ts")], "/challenge-200");
    expect(r.code).toBe(0);
    const hint = wallHint(r);
    expect(hint).toContain("answered 200, the block page of a bot wall (cloudflare)");
  }, 120_000);

  test("a block page whose own script calls the site's origin, answering 200: still the hint (#159)", async () => {
    const r = await capture(join(work, "sensor-wall-skill"), ["--script", join(work, "loaded.ts")], "/sensor-wall");
    expect(r.code).toBe(0);
    const hint = wallHint(r);
    expect(hint).toContain("answered 403, the block page of a bot wall (imperva)");
  }, 120_000);

  test("a challenge whose script calls the site's origin, answering 200, and moves on before its page load finished: that call is the wall's, so the hint has no earlier data (#219)", async () => {
    const r = await capture(join(work, "reloading-challenge-skill"), ["--script", join(work, "to-walled-on-its-own.ts")], "/reloading-challenge");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    const hint = wallHint(r);
    expect(hint).toContain("answered 403, the block page of a bot wall (cloudflare)");
    expect(hint).not.toContain("an earlier page load");
  }, 120_000);

  test("a SPA's empty shell answering 200, then the walled page: still the hint (#160)", async () => {
    const r = await capture(join(work, "shell-wall-skill"), ["--script", join(work, "to-walled.ts")], "/shell");
    expect(r.code).toBe(0);
    const hint = wallHint(r);
    expect(hint).toContain("answered 403, the block page of a bot wall (cloudflare)");
    expect(hint).not.toContain("an earlier page load");
  }, 120_000);

  test("a home page with text answering 200, then the walled page: the hint as a note and the Capture written (exit 0); over an earlier Capture, that one is kept and it exits 1 with the note (#160, review)", async () => {
    const r = await capture(join(work, "welcome-wall-skill"), ["--script", join(work, "to-walled.ts")], "/welcome");
    expect(r.code).toBe(0);
    const hint = wallHint(r);
    expect(hint).toContain("The tab's last page load answered 403, the block page of a bot wall (cloudflare), but an earlier page load or call answered with data");
    expect(hint).toContain("If the Task's data was meant to come from that last page");
    expect(r.out.operations.map((op: { operation: string }) => op.operation)).toEqual(["GET /welcome", "GET /walled"]);
    expect(r.everything).not.toContain(RAY_ID);

    const skill = join(work, "welcome-wall-earlier-skill");
    const dir = earlierCapture(skill, "profile-show");
    const over = await capture(skill, ["--script", join(work, "to-walled.ts")], "/welcome");
    expect(over.code).toBe(1);
    expect(over.files).toEqual(["index.json"]);
    expect(readFileSync(join(dir, "index.json"), "utf8")).toBe('{"task":"profile-show","earlier":true}\n');
    const message: string = over.out.error.message;
    expect(message).toContain(`the earlier Capture in ${dir} was kept`);
    expect(message).toContain("but an earlier page load or call answered with data (2xx or 304); the earlier Capture of the Task was kept all the same.");
    expect(message).toEndWith("If the Task's data really came from an earlier page, end the --script (or the clicks) before the refused page and capture again.");
    expect(over.everything).not.toContain(RAY_ID);
  }, 120_000);

  test("a sign-in on another host, then the site's page refuses the tab: the hint names that page load (review 2, #119)", async () => {
    const r = await capture(join(work, "sso-wall-skill"), ["--script", join(work, "wall-back.ts"), "--login-host", "localhost"], "/sso-wall");
    expect(r.code).toBe(0);
    const hint = wallHint(r);
    expect(hint).toContain("answered 403, the block page of a bot wall (cloudflare)");
  }, 120_000);

  test("a --script that fails on a refused start page: the error says the start page was refused (#119)", async () => {
    const r = await capture(join(work, "walled-broken-skill"), ["--script", join(work, "broken.ts")], "/walled");
    expect(r.code).toBe(1);
    expect(r.out.error.message).toContain("--script failed: nope");
    expect(r.out.error.message).toContain("The tab's last page load answered 403");
    expect(r.out.error.message).toContain("fix.md#2c-a-bot-block");
  }, 120_000);

  test("a refused Capture with an earlier Capture of the Task: exit 1, the earlier Capture kept byte for byte, the bot-block hint in the error (#158)", async () => {
    const skill = join(work, "walled-earlier-skill");
    const dir = earlierCapture(skill, "profile-show");
    writeFileSync(join(dir, "GET-api-customers-id-profile.shape.json"), '{"earlier":true}\n');
    const r = await capture(skill, ["--script", join(work, "noop.ts")], "/walled");
    expect(r.code).toBe(1);
    expect(r.files).toEqual(["GET-api-customers-id-profile.shape.json", "index.json"]);
    expect(readFileSync(join(dir, "GET-api-customers-id-profile.shape.json"), "utf8")).toBe('{"earlier":true}\n');
    expect(readFileSync(join(dir, "index.json"), "utf8")).toBe('{"task":"profile-show","earlier":true}\n');
    const message: string = r.out.error.message;
    expect(message).toContain(`the earlier Capture in ${dir} was kept`);
    expect(message).toContain("The tab's last page load answered 403, the block page of a bot wall (cloudflare)");
    expect(message).not.toContain("the shapes hold only the refusal");
    expect(message).toContain("without --headless");
    expect(message).toContain("fix.md#2c-a-bot-block");
    expect(r.everything).not.toContain(RAY_ID);
  }, 120_000);

  test("a failing --script on a refused start page with an earlier Capture: the earlier Capture is kept too (#158)", async () => {
    const skill = join(work, "walled-broken-earlier-skill");
    const dir = earlierCapture(skill, "profile-show");
    const r = await capture(skill, ["--script", join(work, "broken.ts")], "/walled");
    expect(r.code).toBe(1);
    expect(r.files).toEqual(["index.json"]);
    expect(readFileSync(join(dir, "index.json"), "utf8")).toBe('{"task":"profile-show","earlier":true}\n');
    expect(r.out.error.message).toContain("--script failed: nope");
    expect(r.out.error.message).toContain(`the earlier Capture in ${dir} was kept`);
    expect(r.out.error.message).toContain("fix.md#2c-a-bot-block");
  }, 120_000);

  test("a --script that fails after the page's calls, with an earlier Capture of the Task: exit 1, the earlier Capture kept byte for byte, the error says so (#214)", async () => {
    const skill = join(work, "broken-earlier-skill");
    const dir = earlierCapture(skill, "profile-show");
    writeFileSync(join(dir, "GET-api-customers-id-profile.shape.json"), '{"earlier":true}\n');
    const r = await capture(skill, ["--script", join(work, "broken-late.ts")]);
    expect(r.code).toBe(1);
    expect(r.files).toEqual(["GET-api-customers-id-profile.shape.json", "index.json"]);
    expect(readFileSync(join(dir, "GET-api-customers-id-profile.shape.json"), "utf8")).toBe('{"earlier":true}\n');
    expect(readFileSync(join(dir, "index.json"), "utf8")).toBe('{"task":"profile-show","earlier":true}\n');
    const message: string = r.out.error.message;
    expect(message).toContain("--script failed: nope after the calls");
    expect(message).toContain(`the earlier Capture in ${dir} was kept`);
    expect(message).not.toContain("shapes so far written");
    expect(message).not.toContain("fix.md#2c-a-bot-block");
    expect(message).not.toContain("page.route(");
    expect(r.out.error.blockedRequests).toBeUndefined();
  }, 120_000);

  test("#291: a click that a covering element intercepts fails with that element's tag, id and classes, never its text, with or without an earlier Capture", async () => {
    const skill = join(work, "covered-skill");
    for (const earlier of [false, true]) {
      if (earlier) earlierCapture(skill, "profile-show");
      const r = await capture(skill, ["--script", join(work, "covered-click.ts")], "/covered");
      expect(r.code, r.stderr).toBe(1);
      const message: string = r.out.error.message;
      expect(message).toContain("--script failed: click: Timeout 1500ms exceeded.");
      expect(message).toContain('(<div id="consent" class="cookie-banner"> intercepts pointer events: something covers the target, such as a cookie banner; accept or close it in the script first');
      expect(message.split("intercepts pointer events").length).toBe(2);
      expect(message).not.toContain("\u001b");
      expect(message).toContain(earlier ? "was kept as it was" : "shapes so far written");
      assertNoValues(r.everything);
    }
  }, 180_000);

  test("#269: a --script whose waitForResponse waits for a call the start page made before the script started fails with a note saying so, and the error names a call recorded without its answer", async () => {
    const r = await capture(join(work, "late-wait-skill"), ["--script", join(work, "late-wait.ts")], "/unanswered");
    expect(r.code, r.stderr).toBe(1);
    const message: string = r.out.error.message;
    expect(message).toContain('--script failed: waitForResponse: Timeout 1500ms exceeded while waiting for event "response"');
    expect(message).toContain("before the --script starts");
    expect(message).toContain("only after an action the script takes itself");
    expect(message).toContain("GET /never-answers was recorded without its answer");
    expect(message).toContain("shapes so far written to");
    const index = JSON.parse(readFileSync(join(r.dir, "index.json"), "utf8"));
    const lost = index.operations.find((o: { operation: string }) => o.operation === "GET /never-answers");
    expect(lost).toMatchObject({ seen: 1, aborted: 0 });
  }, 120_000);

  test("#281: a failed --script with no earlier Capture marks index.json scriptFailed; the next Capture replaces it, failed (still marked) or finished (mark dropped)", async () => {
    const skill = join(work, "failed-twice-skill");
    const index = (r: { dir: string }) => JSON.parse(readFileSync(join(r.dir, "index.json"), "utf8"));
    const first = await capture(skill, ["--script", join(work, "broken.ts")]);
    expect(first.code).toBe(1);
    expect(first.out.error.message).toContain("shapes so far written to");
    expect(first.out.error.message).toContain("the next Capture of the Task replaces them");
    expect(index(first).scriptFailed).toBe(true);

    writeFileSync(join(first.dir, "GET-planted.shape.json"), '{"planted":true}\n');
    const second = await capture(skill, ["--script", join(work, "broken-late.ts")]);
    expect(second.code).toBe(1);
    expect(second.out.error.message).toContain("shapes so far written to");
    expect(second.out.error.message).not.toContain("was kept");
    expect(second.files).not.toContain("GET-planted.shape.json");
    expect(index(second).scriptFailed).toBe(true);

    const third = await capture(skill, ["--script", join(work, "loaded.ts")]);
    expect(third.code, third.stderr).toBe(0);
    expect(index(third).scriptFailed).toBeUndefined();
  }, 180_000);

  test("#317: a stream still open, a long poll (sent again after an answer) and a call the page cancelled get no capture-again hint and are counted; a slow call sent once keeps the hint", async () => {
    const r = await capture(join(work, "no-answer-skill"), ["--script", join(work, "long-poll.ts")], "/no-answer");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    const lost = (r.out.hints ?? []).filter((h: string) => h.includes("recorded without"));
    expect(lost).toHaveLength(1);
    expect(lost[0]).toStartWith("GET /api/slow-report was recorded without its answer");
    const shape = (f: string) => JSON.parse(readFileSync(join(r.dir, f), "utf8"));
    expect(shape("GET-api-stream.shape.json")).toMatchObject({ seen: 1, streams: 1, responses: [] });
    expect(shape("GET-api-poll.shape.json")).toMatchObject({ seen: 2, longPolls: 1 });
    expect(shape("GET-api-poll.shape.json").responses).toHaveLength(1);
    expect(shape("GET-api-slow-report.shape.json")).toMatchObject({ seen: 1, responses: [] });
    expect(shape("GET-api-slow-report.shape.json")).not.toHaveProperty("longPolls");
    expect(shape("GET-api-held-search.shape.json")).toMatchObject({ cancelled: 1 });
  }, 120_000);

  test("#317: a refused or denied Capture never replaces an earlier one marked scriptFailed: exit 1, the failed Capture kept byte for byte", async () => {
    for (const [path, script] of [["/walled", "noop.ts"], ["/denied", "loaded.ts"]] as const) {
      const skill = join(work, `${path.slice(1)}-over-failed-skill`);
      const dir = earlierCapture(skill, "profile-show");
      const index = '{"task":"profile-show","scriptFailed":true}\n';
      writeFileSync(join(dir, "index.json"), index);
      writeFileSync(join(dir, "GET-planted.shape.json"), '{"planted":true}\n');
      const r = await capture(skill, ["--script", join(work, script)], path);
      expect(r.code, path + JSON.stringify(r.out)).toBe(1);
      expect(r.files).toEqual(["GET-planted.shape.json", "index.json"]);
      expect(readFileSync(join(dir, "index.json"), "utf8")).toBe(index);
      expect(readFileSync(join(dir, "GET-planted.shape.json"), "utf8")).toBe('{"planted":true}\n');
      expect(r.out.error.message).toContain(`the earlier Capture in ${dir} was kept as it was (still marked scriptFailed: build nothing on it)`);
      if (path === "/denied") expect(r.out.error.message).toContain("a denied Capture never replaces an earlier one, not even one whose --script failed");
    }
  }, 180_000);

  test("#317 review: a refused or denied Capture kept over a failed one whose write went through names that write's draft-contract command, or says it cannot be drafted, before any advice to remove it", async () => {
    for (const [path, script, answered] of [["/denied", "loaded.ts", true], ["/walled", "noop.ts", false]] as const) {
      const skill = join(work, `${path.slice(1)}-over-wrote-skill`);
      const dir = earlierCapture(skill, "profile-show");
      writeFileSync(
        join(dir, "index.json"),
        JSON.stringify({ task: "profile-show", scriptFailed: true, write: true, wrote: "POST /api/notes", operations: [{ operation: "POST /api/notes", kind: "rest", effect: "write", method: "POST", host: "127.0.0.1", path: "/api/notes", file: "POST-api-notes.shape.json", seen: 1, aborted: 0 }] }) + "\n",
      );
      writeFileSync(join(dir, "POST-api-notes.shape.json"), JSON.stringify({ operation: "POST /api/notes", responses: answered ? [{ status: 201, body: { kind: "json" } }] : [] }) + "\n");
      const r = await capture(skill, ["--script", join(work, script)], path);
      expect(r.code, path + JSON.stringify(r.out)).toBe(1);
      expect(r.files).toEqual(["POST-api-notes.shape.json", "index.json"]);
      const message: string = r.out.error.message;
      expect(message).not.toContain("(still marked scriptFailed: build nothing on it)");
      if (answered) {
        const draft = `draft-contract.ts ${join(dir, "POST-api-notes.shape.json")}`;
        expect(message).toContain(draft);
        expect(message.indexOf(draft)).toBeLessThan(message.indexOf(`remove ${dir}`));
      } else expect(message).toContain("its write POST /api/notes went through before its script failed and was recorded without its answer, so draft-contract cannot draft it: tell the user");
    }
  }, 180_000);

  test("a refused --explore keeps the earlier explore Capture (#158)", async () => {
    const skill = join(work, "walled-explore-skill");
    const dir = earlierCapture(skill, "explore");
    const r = await explore(skill, ["--script", join(work, "noop.ts")], "/walled");
    expect(r.code).toBe(1);
    expect(r.files).toEqual(["index.json"]);
    expect(readFileSync(join(dir, "index.json"), "utf8")).toBe('{"task":"explore","earlier":true}\n');
    expect(r.out.error.message).toContain(`the earlier Capture in ${dir} was kept`);
  }, 120_000);

  test("a 403 start page no wall rule recognises, and nothing else answered: the hint names the status only (#119)", async () => {
    const r = await capture(join(work, "forbidden-skill"), ["--script", join(work, "noop.ts")], "/forbidden");
    expect(r.code).toBe(0);
    const hint = wallHint(r);
    expect(hint).toContain("The tab's last page load answered 403");
    expect(hint).toContain("or is down");
    expect(hint).toContain("If it is a bot wall");
    expect(hint).not.toContain("cloudflare");
  }, 120_000);

  test("a 403 start page whose Task still loads its data (2xx): no bot-wall hint (#119)", async () => {
    const r = await capture(join(work, "forbidden-data-skill"), ["--script", join(work, "loaded.ts")], "/forbidden-then-data");
    expect(r.code).toBe(0);
    expect(wallHint(r)).toBeUndefined();
  }, 120_000);

  /** The hint every Capture gets when no data call answered with data and some answered 401 or 403 (#221). */
  const DENIED_HINT = "The site answered every data call of this Capture with";

  test("#221: an Operation that had data in the earlier Capture now answers 401 or 403 and no data call has data: exit 1, the earlier Capture kept byte for byte, the message names it", async () => {
    const skill = join(work, "denied-earlier-skill");
    const dir = earlierCapture(skill, "profile-show");
    const shape = earlierShape(dir, "GET-api-denied-profile.shape.json", "GET /api/denied/profile", 200);
    const over = await capture(skill, ["--script", join(work, "loaded.ts")], "/denied");
    expect(over.code, JSON.stringify(over.out) + over.stderr).toBe(1);
    expect(over.files).toEqual(["GET-api-denied-profile.shape.json", "index.json"]);
    expect(readFileSync(join(dir, "GET-api-denied-profile.shape.json"), "utf8")).toBe(shape);
    expect(readFileSync(join(dir, "index.json"), "utf8")).toBe('{"task":"profile-show","earlier":true}\n');
    const message: string = over.out.error.message;
    expect(message).toContain(
      `the earlier Capture in ${dir} was kept as it was: GET /api/denied/profile answered with data in it and now answers 401, and this Capture's data calls answered only 401 or 403 (sign-in steps aside), so it never replaces an earlier one. If the Task's data is in the page's HTML and you are signed out, sign in and capture again.`,
    );
    expect(message).not.toContain("holds only the site's error answers");
    expect(message).toContain("reference/fix.md#2a-drift");
    expect(message).not.toContain("fix.md#2c-a-bot-block");
  }, 120_000);

  test("#221: the denied Operation's name differs from the earlier Capture's: written (no keep), with the denied hint", async () => {
    const skill = join(work, "denied-renamed-skill");
    const dir = earlierCapture(skill, "profile-show");
    earlierShape(dir, "GET-api-v1-profile.shape.json", "GET /api/v1/profile", 200);
    const r = await capture(skill, ["--script", join(work, "loaded.ts")], "/denied");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.files).toContain("GET-api-denied-profile.shape.json");
    expect(r.files).not.toContain("GET-api-v1-profile.shape.json");
    expect((r.out.hints ?? []).join("\n")).toContain(DENIED_HINT);
  }, 120_000);

  test("#221: two signed-out Captures in a row: both written, both with the denied hint", async () => {
    const skill = join(work, "denied-skill");
    for (const run of ["first", "second"]) {
      const r = await capture(skill, ["--script", join(work, "loaded.ts")], "/denied");
      expect(r.code, run + JSON.stringify(r.out) + r.stderr).toBe(0);
      expect((r.out.hints ?? []).join("\n"), run).toContain(`${DENIED_HINT} 401 or 403 (sign-in steps aside)`);
    }
  }, 120_000);

  test("#221: a public page with its data in the page load and a who-is-signed-in call that answers 401: written, first and as a re-capture, with the denied hint that ends with the HTML sentence and no HTML hint", async () => {
    const skill = join(work, "public-me-skill");
    for (const run of ["first", "again"]) {
      const r = await capture(skill, ["--script", join(work, "loaded.ts")], "/public-me");
      expect(r.code, run + JSON.stringify(r.out) + r.stderr).toBe(0);
      const hints: string[] = r.out.hints ?? [];
      expect(hints.join("\n"), run).not.toContain("the data is in the HTML");
      expect(hints.filter((h) => h.startsWith(DENIED_HINT)), run).toEqual([
        expect.stringMatching(/ If the Task's data is in the page's HTML \(a public page whose script only asks who is signed in\), ignore this hint and keep the page load as an HTML Operation\.$/),
      ]);
    }
  }, 120_000);

  test("#221: an API on its own host with a version segment (/2/account, --origin) that had data and now answers 401: exit 1, the earlier Capture kept byte for byte (review)", async () => {
    const skill = join(work, "versioned-skill");
    const api = ["--script", join(work, "loaded.ts"), "--origin", `http://localhost:${server.port}`];
    versionedDenied = false;
    try {
      const first = await capture(skill, api, "/versioned");
      expect(first.code, JSON.stringify(first.out) + first.stderr).toBe(0);
      expect(first.out.operations.map((o: { operation: string }) => o.operation)).toContain("GET /2/account");
      const before = Object.fromEntries(first.files.map((f) => [f, readFileSync(join(first.dir, f), "utf8")]));
      versionedDenied = true;
      const again = await capture(skill, api, "/versioned");
      expect(again.code, JSON.stringify(again.out) + again.stderr).toBe(1);
      expect(Object.fromEntries(again.files.map((f) => [f, readFileSync(join(again.dir, f), "utf8")]))).toEqual(before);
      expect(again.out.error.message).toContain("GET /2/account answered with data in it and now answers 401");
    } finally {
      versionedDenied = false;
    }
  }, 120_000);

  test("#221: earlier with data, now one call answers 200 with data and the Task's call 401: written (an accepted limit)", async () => {
    const skill = join(work, "partly-denied-skill");
    const dir = earlierCapture(skill, "profile-show");
    earlierShape(dir, "GET-api-denied-profile.shape.json", "GET /api/denied/profile", 200);
    const r = await capture(skill, ["--script", join(work, "loaded.ts")], "/partly-denied");
    expect(r.code, JSON.stringify(r.out) + r.stderr).toBe(0);
    expect(r.files).toContain("GET-api-partly-flags.shape.json");
    expect((r.out.hints ?? []).join("\n")).not.toContain(DENIED_HINT);
  }, 120_000);

  test("--block: requests the page makes while its first load runs never reach the site, over sign-in steps, --allow-read and Speculation Rules, and are listed in blockedRequests; a redirect into one is named, on stderr once (#126)", async () => {
    blockedReceived = [];
    const r = await capture(join(work, "guard-skill"), ["--script", join(work, "loaded.ts"), "--block", "/api/", "--block", ".json", "--allow-read", "/api/track"], "/guarded");
    expect(r.code).toBe(0);
    // Only the redirect hop, which Chrome follows before any route sees it, reached the site.
    expect(blockedReceived).toEqual(["GET /api/after-redirect", "GET /api/after-redirect"]);
    expect(r.out.blockedRequests).toEqual(["GET 127.0.0.1/api/data", "GET 127.0.0.1/guarded.json", "POST 127.0.0.1/api/token", "POST 127.0.0.1/api/track"]);
    const ops: { operation: string; loginFlow?: boolean }[] = r.out.operations;
    expect(ops.filter((o) => /\/api\/|\.json/.test(o.operation) || o.loginFlow)).toEqual([]);
    expect(ops.map((o) => o.operation)).toEqual(expect.arrayContaining(["GET /guarded", "GET /hop", "GET /data/profile"]));
    expect(r.out.hints).toEqual(expect.arrayContaining([expect.stringMatching(/a redirect reached a --block URL.*GET 127\.0\.0\.1\/api\/after-redirect/i)]));
    expect(JSON.parse(readFileSync(join(r.dir, "index.json"), "utf8"))).not.toHaveProperty("block");
    expect(r.stderr).toContain("aborted --block request");
    // Each redirect hop's line is printed once, then counted (#90).
    const redirects = r.stderr.split("\n").filter((l) => l.includes("a redirect reached a --block URL"));
    expect(redirects).toEqual([expect.not.stringContaining("times in all"), expect.stringMatching(/, 2 times in all$/)]);
  }, 120_000);

  test("--block on a URL the page's own script needs: a hint says so and how to answer it inside the page, stderr names its path; a page.route that answers it, then a reload, gets the data without the site seeing it (review, #126)", async () => {
    blockedReceived = [];
    const broken = await capture(join(work, "needs-me-skill"), ["--script", join(work, "noop.ts"), "--block", "/api/me"], "/needs-me");
    expect(broken.code, broken.stderr).toBe(0);
    expect(broken.out.blockedRequests).toEqual(["GET 127.0.0.1/api/me"]);
    expect(broken.out.operations.map((o: { operation: string }) => o.operation)).not.toContain("GET /data/profile");
    expect(broken.stderr).toContain("aborted --block request: GET 127.0.0.1/api/me (not recorded)");
    const hint = (broken.out.hints ?? []).filter((h: string) => h.includes("blockedRequests"));
    expect(hint).toHaveLength(1);
    expect(hint[0]).toContain("page.route(");
    expect(hint[0]).toContain("fulfill");
    expect(hint[0]).toContain("page.reload()");
    const answered = await capture(join(work, "needs-me-skill"), ["--script", join(work, "answer-me.ts"), "--block", "/api/me"], "/needs-me");
    expect(answered.code, answered.stderr).toBe(0);
    expect(answered.out.operations.map((o: { operation: string }) => o.operation)).toContain("GET /data/profile");
    expect(blockedReceived).toEqual([]);
  }, 120_000);

  test("a --script that fails because --block broke the page: the error carries the block hint and blockedRequests, with or without an earlier Capture (#126, review)", async () => {
    blockedReceived = [];
    const skill = join(work, "needs-me-failed-skill");
    for (const earlier of [false, true]) {
      if (earlier) earlierCapture(skill, "profile-show"); // a Capture that did not fail: a failed one would be replaced (#281)
      const r = await capture(skill, ["--script", join(work, "waits-for-data.ts"), "--block", "/api/me"], "/needs-me");
      expect(r.code, r.stderr).toBe(1);
      const { message, blockedRequests } = r.out.error;
      expect(message).toContain("--script failed:");
      expect(message).toContain(earlier ? "was kept as it was" : "shapes so far written");
      expect(message).toContain("blockedRequests");
      expect(message).toContain("page.route(");
      expect(message).toContain("page.reload()");
      expect(blockedRequests).toEqual(["GET 127.0.0.1/api/me"]);
    }
    expect(blockedReceived).toEqual([]);
  }, 120_000);

  test("a WebSocket: listed in sockets with no values and a hint, frames after a click dropped, a Worker's socket named unstopped, no SharedWorker; a write repeated outside the recorded hosts prints one line, then a count (#90)", async () => {
    framesReceived = [];
    writesReceived = [];
    const r = await capture(join(work, "socket-skill"), ["--script", join(work, "socket.ts")], "/socket");
    expect(r.code, r.stderr).toBe(0);
    const sockets = [
      { host: "127.0.0.1", path: "/live/:id/stream", pages: ["/socket"], sent: 2, received: 2, dropped: 1 },
      { host: "127.0.0.1", path: "/live/worker", pages: ["/socket"], sent: 1, received: 1, dropped: 0, unstopped: true },
    ];
    expect(r.out.sockets).toEqual(sockets);
    expect(JSON.parse(readFileSync(join(r.dir, "index.json"), "utf8")).sockets).toEqual(sockets);
    // The frame sent after the click never reached the site; the Worker's did; no SharedWorker ran.
    expect(framesReceived).toHaveLength(3);
    expect(framesReceived).not.toContain("from a SharedWorker");
    expect(framesReceived.join("\n")).not.toContain("rerun");
    const hints: string[] = r.out.hints;
    expect(hints.filter((h) => h.includes("cannot build Contracts"))).toHaveLength(1);
    expect(hints.filter((h) => h.includes("unstopped"))).toHaveLength(1);
    const lines = r.stderr.split("\n");
    const count = (end: string) => lines.filter((l) => l.endsWith(end)).length;
    expect(count("aborted write outside the recorded hosts: POST localhost (not recorded)")).toBe(1);
    expect(count("aborted write outside the recorded hosts: POST localhost (not recorded), 5 times in all")).toBe(1);
    expect(lines.filter((l) => l.includes("dropped WebSocket frame"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("WebSocket") && l.includes("not stopped"))).toHaveLength(1);
    expect(writesReceived).toEqual([]);
    assertNoValues(r.everything + r.stderr);
  }, 120_000);

  test("WebSocket frames are judged by their own tab's clicks: a click in one tab drops none of another's frames, and a page load starts over only its own tab (review, #90)", async () => {
    framesReceived = [];
    const r = await capture(join(work, "two-tabs-skill"), ["--script", join(work, "two-tabs.ts")], "/socket");
    expect(r.code, r.stderr).toBe(0);
    expect(framesReceived).toEqual(expect.arrayContaining(["second tab, no click", "second tab, after its load"]));
    expect(framesReceived).not.toContain("first tab, after its click");
    expect(framesReceived.join("\n")).not.toContain("rerun");
  }, 120_000);

  test("--profile whose Preferences is no JSON object: kept as Preferences.bad, as Chrome does, and the Capture runs with preloading off (review, #126)", async () => {
    for (const broken of ["{not json", "null"]) {
      const profile = join(work, `bad-prefs-${broken.length}`);
      mkdirSync(join(profile, "Default"), { recursive: true });
      writeFileSync(join(profile, "Default", "Preferences"), broken);
      const r = await capture(join(work, "bad-prefs-skill"), ["--script", join(work, "loaded.ts"), "--profile", profile]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toContain(join(profile, "Default", "Preferences"));
      expect(readFileSync(join(profile, "Default", "Preferences.bad"), "utf8")).toBe(broken);
      expect(JSON.parse(readFileSync(join(profile, "Default", "Preferences"), "utf8")).net.network_prediction_options).toBe(2);
    }
  }, 120_000);

  test("nothing recorded: an error, and the previous Capture is left alone", async () => {
    const skill = join(work, "empty-skill");
    const dir = join(skill, "captures", "profile-show");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "kept.shape.json"), "{}");
    const r = await capture(skill, ["--script", join(work, "noop.ts"), "--origin", "https://nothing.example"]);
    expect(r.code).toBe(1);
    expect(r.out.error.message).toContain("no calls to https://nothing.example were recorded");
    expect(r.files).toEqual(["kept.shape.json"]);
  }, 120_000);

  test("a failing --script still writes shapes, then reports the failure as JSON", async () => {
    const r = await capture(join(work, "broken-skill"), ["--script", join(work, "broken.ts")]);
    expect(r.code).toBe(1);
    expect(r.out.error.message).toContain("--script failed: nope");
    expect(r.files).toContain("index.json");
    assertNoValues(r.everything);
  }, 120_000);
});

describe("capture.ts flags", () => {
  test("bad input is a JSON error before Chrome starts", () => {
    const run = (args: string[]) => runTool(CAPTURE, args);
    expect(run(["--task", "x", "--url", "https://a.example"]).out.error.message).toContain("missing --skill-dir");
    expect(run(["--skill-dir", work, "--task", "Bad Task", "--url", "https://a.example"]).out.error.message).toContain("kebab-case");
    expect(run(["--skill-dir", work, "--task", "x", "--url", "nope"]).out.error.message).toContain("--url must be a URL");
    expect(run(["--skill-dir", work, "--task", "x", "--url", "https://a.example", "--script", join(work, "missing.ts")]).code).toBe(1);
    writeFileSync(join(work, "unparsable.ts"), 'export default async (page) => { await page.click("a" b"); };\n');
    const unparsable = run(["--skill-dir", work, "--task", "x", "--url", "https://a.example", "--script", join(work, "unparsable.ts")]);
    expect(unparsable.code).toBe(1);
    expect(unparsable.out.error.message).toMatch(/could not load --script .*unparsable\.ts: .*errors building.*; Expected "\)" but found "b"/);
    expect(run(["--skill-dir", work, "--task", "x", "--url", "https://a.example", "--write-op", "addNote"]).out.error.message).toContain("--write-op needs --write");
    expect(run(["--skill-dir", work, "--url", "https://a.example"]).out.error.message).toContain("missing --task (or --explore)");
    expect(run(["--skill-dir", work, "--explore", "--task", "x", "--url", "https://a.example"]).out.error.message).toContain("--explore records no Task");
    expect(run(["--skill-dir", work, "--explore", "--write", "--url", "https://a.example"]).out.error.message).toContain("--explore is read-only");
    expect(run(["--skill-dir", work, "--task", "explore", "--url", "https://a.example"]).out.error.message).toContain("reserved for --explore");
    // Ten bun start-ups in a row: only slow (5 s default timeout under --parallel=3 on a runner), nothing shared.
  }, 30_000);

  test("--block: bad parts are a JSON error before Chrome starts (#126)", () => {
    const run = (args: string[]) => runTool(CAPTURE, ["--skill-dir", work, "--task", "x", ...args]).out.error.message as string;
    expect(run(["--url", "https://a.example/api/x", "--block", "/api/"])).toContain("--url matches --block /api/");
    expect(run(["--url", "https://a.example", "--block", " "])).toContain("--block needs a part of a URL");
    expect(run(["--url", "https://a.example/api/x", "--block", "https://a.example/api/"])).toContain("--url matches --block");
    const star = run(["--url", "https://a.example", "--block", "/*?format="]);
    expect(star).toContain("robots.txt pattern");
    expect(star).toContain("?format=");
    expect(run(["--url", "https://a.example", "--block", "/*.json$"])).toContain("robots.txt pattern");
  }, 30_000);

  test("--help documents every flag and the --script contract, exit 0", () => {
    const { code, out } = runTool(CAPTURE, ["--help"]);
    expect(code).toBe(0);
    expect(Object.keys(out.flags)).toEqual(["--skill-dir", "--task", "--explore", "--url", "--write", "--write-op", "--allow-read", "--block", "--script", "--profile", "--headless", "--origin", "--login-host"]);
    expect(out.notes.join(" ")).toContain("export default async (page)");
  });
});
