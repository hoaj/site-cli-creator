// Which requests are sign-in steps. A read Task aborts every write, except the sign-in steps the
// maintainer needs before the Task's data appears. The exemption is narrow on purpose: a word such
// as "token" or "session" alone does not make a write a sign-in step (`DELETE /api/sessions/all`,
// `POST /api/payment-tokens` and `revokeApiToken` are real writes and are aborted).
import { mediaType, parseJson } from "./shape";

/** Words that name signing in wherever they appear in a path or operation name. */
const SIGN_IN_WORDS = new Set([
  "login", "logon", "signin", "signon", "sso", "saml", "saml2", "oauth", "oauth2", "openid", "oidc",
  "authorize", "authorise", "authenticate", "authentication", "postlogin",
]);
/** Words of a token or session endpoint (`/api/token`, `/auth/refresh`, `refreshToken`, `createSession`). */
const STEP_WORDS = new Set(["token", "session", "sessions", "auth", "refresh", "jwt"]);
const STEP_VERBS = new Set(["create", "get", "obtain", "issue", "new", "verify", "access", "id", "start", "exchange", "renew"]);
/** Words that make a write a change to the account even inside a sign-in path. */
const NOT_SIGN_IN_WORDS = new Set([
  "logout", "logoff", "signout", "signoff", "revoke", "revocation", "delete", "remove", "cancel", "change",
  "reset", "update", "unlink", "deactivate", "disable", "preferences", "settings",
]);
/** First host labels that usually mean a sign-in host (a guess; site.ts and --login-host name them for sure). */
const LOGIN_HOST_LABELS = new Set(["id", "idp", "login", "signin", "sso", "auth", "oauth"]);

function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export const namesChange = (text: string) => words(text).some((w) => NOT_SIGN_IN_WORDS.has(w));

function hasSignInWord(ws: string[]): boolean {
  return ws.some((w, i) => SIGN_IN_WORDS.has(w) || SIGN_IN_WORDS.has(w + (ws[i + 1] ?? "")));
}

/** Every word is a token/session word or verb, and at least one is a token/session word. */
function isTokenStep(ws: string[]): boolean {
  return ws.length > 0 && ws.some((w) => STEP_WORDS.has(w)) && ws.every((w) => STEP_WORDS.has(w) || STEP_VERBS.has(w));
}

/**
 * Whether a write is a sign-in step, from its method and its path or GraphQL operation name:
 * `/oauth/token`, `/api/session/post-login`, `/u/login`, `signIn`, `refreshToken`, `POST /api/session`.
 * DELETE never is, and neither is anything that names a change (`logout`, `revoke`, `reset`, `…-preferences`).
 */
export function isSignInStep(method: string, pathOrName: string): boolean {
  if (method.toUpperCase() === "DELETE") return false;
  const ws = words(pathOrName);
  if (ws.some((w) => NOT_SIGN_IN_WORDS.has(w))) return false;
  if (hasSignInWord(ws)) return true;
  if (!pathOrName.includes("/")) return isTokenStep(ws); // a GraphQL operation name
  const segments = pathOrName.split("/").filter((s) => s && !s.startsWith(":"));
  if (isTokenStep(words(segments.at(-1) ?? ""))) return true;
  // `/token/refresh`, `/auth/new`: a verb under a token or session segment.
  return words(segments.at(-1) ?? "").every((w) => STEP_VERBS.has(w)) && isTokenStep(words(segments.slice(-2).join("-")));
}

export function isLoginHostName(host: string): boolean {
  return LOGIN_HOST_LABELS.has(host.split(".", 1)[0] ?? "");
}

/**
 * Domains that only sign people in: national eIDs and their brokers, and hosted sign-in providers.
 * Their hosts (the domain or a subdomain of it) are login hosts without site.ts or --login-host.
 */
const SIGN_IN_PROVIDER_DOMAINS = [
  "mitid.dk", // MitID (Denmark) and its brokers' hosts under it
  "signicat.com",
  "criipto.id",
  "idporten.no",
  "bankid.no",
  "bankid.com",
  "auth0.com",
  "okta.com",
  "oktapreview.com",
  "okta-emea.com",
  "pingone.com",
  "pingone.eu",
  "pingidentity.com",
  "login.microsoftonline.com",
  "b2clogin.com",
  "amazoncognito.com",
  "onelogin.com",
  "accounts.google.com",
  "appleid.apple.com",
];

export function isSignInProviderHost(host: string): boolean {
  const h = host.toLowerCase();
  return SIGN_IN_PROVIDER_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
}

/**
 * An OAuth token request (RFC 6749: a POST whose form or JSON body has `grant_type`): the code-for-token
 * exchange or a refresh, a sign-in step on any host. Reads only the field name, never a value.
 */
function isTokenRequest(method: string, postData: Buffer | null | undefined, contentType: string | undefined): boolean {
  if (method.toUpperCase() !== "POST" || !postData || postData.length === 0) return false;
  const text = postData.toString("utf8");
  if (mediaType(contentType) === "application/x-www-form-urlencoded") return new URLSearchParams(text).has("grant_type");
  const parsed = parseJson(text);
  return parsed.ok && typeof parsed.value === "object" && parsed.value !== null && typeof (parsed.value as Record<string, unknown>).grant_type === "string";
}

/** A sign-in form on a login host: anything but a DELETE or a path that names a change. */
export function isSignInForm(method: string, path: string): boolean {
  return method !== "DELETE" && !namesChange(path);
}

/** A write that is a sign-in step on a host no one named as a login host: by its path, a token request, or a form on a host named like one. */
export function isSignInRequest(req: { method: string; host: string; path: string; resourceType: string; postData?: Buffer | null; contentType?: string }): boolean {
  return (
    isSignInStep(req.method, req.path) ||
    isTokenRequest(req.method, req.postData, req.contentType) ||
    (isLoginHostName(req.host) && req.resourceType === "document" && isSignInForm(req.method, req.path))
  );
}
