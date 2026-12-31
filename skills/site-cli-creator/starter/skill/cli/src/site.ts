// The site this CLI skill wraps. Written by add-skill, then edited by the agent from the Capture.
// Never store personal data.
import { defineSite, type Auth } from "./runtime/site";

export default defineSite({
  plugin: "__PLUGIN__",
  skill: "__SKILL__",
  repo: "__REPO__",
  version: "0.1.0",
  generatedWith: "__GENERATOR_VERSION__",
  origin: "__ORIGIN__",
  // The site the user knows (add-skill's --site, else the origin): SKILL.md, the MCP server and the sign-in messages name it.
  site: "__SITE__",
  graphqlPath: "/graphql",
  auth: "__AUTH__" as Auth,
  needsChrome: false,
  // Whether the plugin repo's daily drift check (.github/workflows/drift-check.yml) runs this skill's read-only `check`. add-skill
  // asks; false keeps the skill out of it (a site that must not see traffic from CI, a short-lived sign-in).
  dailyCheck: true,
  // When the site refuses plain fetch but answers a browser (a 403 or a challenge page where the
  // Capture saw JSON), send every request from a Chrome tab on the site instead. Slower: Chrome
  // starts once per run. browserWindow: true when it also refuses headless Chrome (check --writes's triggers too).
  // headers: { "x-requested-with": "XMLHttpRequest" }, // sent with every request to the origin, for a site that refuses plain fetch without them
  // transport: "browser",
  //#@login
  login: {
    startUrl: "__ORIGIN__/",
    hosts: [],
    tokenRequest: "/api/",
    // When a signed-out request gets 200 or 404 instead of 401/403 (the site serves it as an
    // anonymous user), set this to a GET path that answers 2xx only while signed in, such as
    // /api/me: the CLI asks it once per run, so an expired sign-in is exit 4, not Drift.
    // sessionProbe: "/api/me",
    // An expired sign-in that the site answers with a redirect to its own sign-in page (302 Location:
    // /login on the origin) or with a 200 that shows the sign-in form in place is not seen as signed
    // out by `hosts` alone, and would read as false Drift. Name the page and/or an element only it has:
    // paths: ["/login"],
    // signedOutSelector: "form#login",
    timeoutMs: 600_000,
    postLogin: async () => ({}),
    // When the sign-in's token call answers with a refresh_token, add `refresh` (from, keep,
    // renew; see the generator's reference/contracts.md): an expired session is then renewed with
    // plain fetch, without Chrome, also on a remote server.
  },
  //#@none
  // Only when the public API wants a cookie or token first (one the front page sets): fetch it here, and every
  // request sends the headers it returns.
  // bootstrap: async () => ({ headers: {} }),
  // A public site that shows a busy signed-out visitor its sign-in page instead of the content.
  // Name it, and it exits 5 (blocked "sign-in-wall") instead of Drift:
  // signInWall: { paths: ["/login"], selector: "form#login" },
  //#@end
  // A site that serves an item from one of its own other domains and redirects a read there (an item on
  // its country domain): name those hosts, or such a redirect is Drift. Matched against the whole host
  // name, as if written ^(?:…)$, so it never matches part of one; https and reads only:
  // redirectHosts: /www\.example\.(dk|se)/,
  // Non-GET requests the pages send that change no data (token refresh, post-login), so
  // check --writes lets them through; every other non-GET is aborted while a trigger runs.
  readOnlyRequests: [],
  // Requests this CLI never sends, whatever a command or --confirm says: what the maintainer decided
  // it must never do (place an order, pay, delete the account). { method?, path, why } or
  // { graphql, why }; see the generator's reference/contracts.md.
  never: [],
  accounts: async () => [],
});
