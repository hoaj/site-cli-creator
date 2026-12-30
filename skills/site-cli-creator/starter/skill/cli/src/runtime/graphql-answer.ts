// What a GraphQL answer says about its request: its errors, by kind, and whether any of it took effect.
// Messages and codes are read, never kept: only schema names and codes reach a Fingerprint.

type GqlError = { message?: unknown; extensions?: { code?: unknown } };

const VALIDATION_CODES = new Set(["GRAPHQL_VALIDATION_FAILED", "GRAPHQL_PARSE_FAILED", "VALIDATION_ERROR", "ValidationError", "InvalidSyntax"]);
const VALIDATION_MESSAGE = /^(Cannot query field|Unknown argument|Unknown type|Unknown fragment|Unknown operation|Unknown directive|Syntax Error|Variable "\$\w+" of (required )?type|Field "[^"]+" argument "[^"]+" of type|Field "[^"]+" of type "[^"]+" must have a selection|Field "[^"]+" must not have a selection|Argument "[^"]+" has invalid value)/;
export const INPUT_CODES = new Set(["BAD_USER_INPUT", "BAD_REQUEST"]);

/** A GraphQL answer whose `data` is an object with at least one non-null root field: part of it may have taken effect. */
export function hasRootData(body: unknown): boolean {
  const data = (body as { data?: unknown } | null | undefined)?.data;
  return typeof data === "object" && data !== null && !Array.isArray(data) && Object.values(data).some((v) => v !== null && v !== undefined);
}

export function gqlErrors(body: unknown): GqlError[] {
  const errors = (body as { errors?: unknown } | null | undefined)?.errors;
  return Array.isArray(errors) ? errors.filter((e) => e && typeof e === "object") : [];
}

export const gqlCode = (e: GqlError) => (typeof e.extensions?.code === "string" ? e.extensions.code : "");
export const gqlMessage = (e: GqlError) => (typeof e.message === "string" ? e.message : "");
export const unauthenticated = (body: unknown) => gqlErrors(body).some((e) => gqlCode(e) === "UNAUTHENTICATED");

/** Schema coordinates named by a validation message ("Type.field"), never values. */
export function gqlPath(message: string): string {
  const field = /^Cannot query field "([^"]+)" on type "([^"]+)"/.exec(message);
  if (field) return `${field[2]}.${field[1]}`;
  const arg = /^Unknown argument "([^"]+)" on field "([^"]+)"/.exec(message);
  if (arg) return `${arg[2]}(${arg[1]})`;
  return "";
}

const SERVER_CODES = new Set(["INTERNAL_SERVER_ERROR", "SERVICE_UNAVAILABLE"]);

/**
 * A GraphQL answer (often HTTP 200) whose `data` is null and whose errors carry a server-side
 * code: the site failed, not the Contract, so it is network like a 5xx. Returns that code.
 */
export function gqlServerError(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const data = (body as { data?: unknown }).data;
  if (data !== null && data !== undefined) return undefined;
  const codes = gqlErrors(body).map(gqlCode);
  return codes.find((c) => SERVER_CODES.has(c) || c.startsWith("INTERNAL"));
}

/**
 * A persisted query's hash the server does not know (Apollo Server's code or message, Apollo Router's and GraphQL Yoga's
 * code for a hash missing from its list): the frontend changed and sends another hash now (#250).
 */
export const isPersistedMiss = (e: GqlError) => PERSISTED_MISS_CODES.has(gqlCode(e)) || gqlMessage(e) === "PersistedQueryNotFound";
const PERSISTED_MISS_CODES = new Set(["PERSISTED_QUERY_NOT_FOUND", "PERSISTED_QUERY_NOT_IN_LIST"]);
export const isValidation = (e: GqlError) => VALIDATION_CODES.has(gqlCode(e)) || VALIDATION_MESSAGE.test(gqlMessage(e));

/**
 * The codes a server that runs only persisted queries answers query text with (#250): Apollo Router (safelisting with
 * require_id, or a document not in its safelist), GraphQL Yoga and Hive Gateway (allowArbitraryOperations false).
 */
const PERSISTED_ONLY_CODES = new Set(["PERSISTED_QUERY_ID_REQUIRED", "QUERY_NOT_IN_SAFELIST", "CANNOT_SEND_PQ_ID_AND_BODY"]);
/**
 * The messages of one without such a code: any naming persisted queries or operations (GraphQL Yoga's PersistedQueryOnly)
 * or trusted documents, or a query, operation or document with a safelist or an allowlist (Hasura's per-role refusal);
 * Hasura's and Envelop's own refusals. A safelist or allowlist alone is often of origins, addresses or values, not queries.
 */
const PERSISTED_ONLY_MESSAGE = /persisted.?(quer|operation|document)|trusted.?document|(quer|operation|document).*(safe|allow).?list|(safe|allow).?list.*(quer|operation|document)|^query is not allowed$|^must provide operation id$/i;
/**
 * Query text refused because the server runs only persisted queries: a code above, or such a message on an error raised
 * before execution (no `path`: a field's error is not the document's refusal) that is neither a schema validation error
 * nor an input error (a value not on some allowlist of the site's).
 */
export const wantsPersisted = (e: GqlError) =>
  PERSISTED_ONLY_CODES.has(gqlCode(e)) ||
  (!("path" in e) && !isValidation(e) && !INPUT_CODES.has(gqlCode(e)) && PERSISTED_ONLY_MESSAGE.test(gqlMessage(e)));
