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

/** A persisted query's hash the server does not know (Apollo's code or message): the frontend changed and sends another hash now (#250). */
export const isPersistedMiss = (e: GqlError) => gqlCode(e) === "PERSISTED_QUERY_NOT_FOUND" || gqlMessage(e) === "PersistedQueryNotFound";
export const isValidation = (e: GqlError) => VALIDATION_CODES.has(gqlCode(e)) || VALIDATION_MESSAGE.test(gqlMessage(e));
