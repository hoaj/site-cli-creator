// Shapes describe JSON by type only. Nothing in a Shape is ever taken from a
// value: strings become {type:"string"}, and object keys that look like data
// (ids, emails, numbers) collapse into a "record" so they can't leak either.

/** What every observed string looked like, never the string: digits only, an ISO date, an ISO date-time. */
type StringFormat = "numeric" | "date" | "datetime";

export type Shape =
  | { type: "string"; format?: StringFormat }
  | { type: "number" | "boolean" | "null" }
  | { type: "array"; items?: Shape }
  | { type: "object"; fields: Record<string, Shape>; optional?: string[] }
  | { type: "record"; values?: Shape }
  | { type: "union"; anyOf: Shape[] };

const MAX_DEPTH = 64;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENTIFIER = /^[A-Za-z_$][\w$.:-]*$/;

function digitCount(s: string): number {
  return s.replace(/\D/g, "").length;
}

// `jens.hansen`, `mette.larsen`: a dot between letters, unless it ends in a file extension.
const DOTTED_NAME = /[A-Za-z]\.[A-Za-z]/;
const FILE_EXTENSION = /\.(?:m?js|css|html?|json|xml|txt|ico|png|jpe?g|gif|svg|webp|avif|woff2?|ttf|map|php|aspx?|jsp|cgi|pdf|csv|ics)$/i;

function isDottedName(text: string): boolean {
  return DOTTED_NAME.test(text) && !FILE_EXTENSION.test(text);
}

/** The words and numbers of a name: `getMSISDNList` → get, MSISDN, List; `oauth2Login` → oauth, 2, Login. */
const NAME_PARTS = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;

/**
 * A per-session random token that appears nowhere else in the traffic (PingFederate's `/as/aB3dE5fGh1/resume`):
 * 8 or more letters and digits that split into many one- and two-character runs, where a camelCase name
 * splits into words (`getMSISDNList`, `eSIMsForUser`, `oauth2Login` stay names).
 */
function looksRandom(segment: string): boolean {
  if (segment.length < 8 || !/^[A-Za-z0-9]+$/.test(segment)) return false;
  const parts = segment.match(NAME_PARTS) ?? [];
  const average = segment.length / parts.length;
  if (/\d/.test(segment) && /[A-Za-z]/.test(segment)) return parts.length >= 4 && average < 3;
  return parts.length >= 5 && average <= 2;
}

/** A segment of ASCII punctuation only (Algolia's `*`): no letter, digit or space, so no data (#270). */
export function isPunctuation(segment: string): boolean {
  return /^[!-\/:-@\[-`{-~]+$/.test(segment);
}

/** A URL path segment that carries data rather than naming a resource. */
export function isIdLike(segment: string): boolean {
  if (segment === "") return false;
  if (isPunctuation(segment)) return false;
  if (isDottedName(segment)) return true;
  if (/^\d+$/.test(segment) || UUID.test(segment) || segment.includes("@")) return true;
  if (/^[0-9a-f]{12,}$/i.test(segment)) return true;
  if (digitCount(segment) >= 4) return true;
  if (segment.length >= 16 && /\d/.test(segment)) return true;
  if (segment.length >= 24 && /^[\w-]+=*$/.test(segment)) return true; // base64url tokens
  if (looksRandom(segment)) return true;
  return /[^\w.~-]/.test(segment); // spaces, plus signs, commas: free text
}

/** An object key that carries data (a map keyed by id, email, date…). */
export function isValueLikeKey(key: string): boolean {
  if (!IDENTIFIER.test(key)) return true;
  return key.length > 48 || digitCount(key) >= 4 || UUID.test(key) || isDottedName(key);
}

/** The format class of a string (never the string): numeric (`"399.00"`), ISO date, ISO date-time. */
function stringFormat(value: string): StringFormat | undefined {
  if (/^-?\d+(?:[.,]\d+)?$/.test(value)) return "numeric";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return "date";
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value)) return "datetime";
  return undefined;
}

export function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Every string value inside a JSON value (not its keys: those name fields), for recognising values in URL paths later. */
export function collectStrings(value: unknown, into: (s: string) => void, depth = 0): void {
  if (depth > 32 || value === null || value === undefined) return;
  if (typeof value === "string") into(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, into, depth + 1);
  else if (typeof value === "object") for (const v of Object.values(value as Record<string, unknown>)) collectStrings(v, into, depth + 1);
}

/** Next.js's data path, `/_next/data/<build>/<locale>/<page>.json` (#251): a page's own data, so its path is judged as the page's. */
export const isNextData = (path: string) => /(?:^|\/)_next\/data\//.test(path);

/** Each segment of `path` through `map`; a Next.js data path's last one without its `.json`, which stays after it (`/:id.json`). */
export function mapSegments(path: string, map: (segment: string) => string): string {
  const segments = path.split("/");
  const last = isNextData(path) ? segments.length - 1 : -1;
  return segments.map((s, i) => (i === last && s.length > 5 && s.endsWith(".json") ? `${map(s.slice(0, -5))}.json` : map(s))).join("/");
}

/** `/customers/1234/orders/9f…` → `/customers/:id/orders/:id`. Query and fragment dropped. */
export function redactPath(pathname: string): string {
  const path = pathname.split(/[?#]/, 1)[0] || "/";
  return mapSegments(path, (seg) => (isIdLike(safeDecode(seg)) ? ":id" : seg));
}

export function shapeOf(value: unknown, depth = 0): Shape {
  if (value === null || value === undefined) return { type: "null" };
  if (depth > MAX_DEPTH) return { type: "object", fields: {} };
  switch (typeof value) {
    case "string": {
      const format = stringFormat(value as string);
      return format ? { type: "string", format } : { type: "string" };
    }
    case "number":
    case "bigint":
      return { type: "number" };
    case "boolean":
      return { type: "boolean" };
  }
  if (Array.isArray(value)) {
    const items = mergeAll(value.map((el) => shapeOf(el, depth + 1)));
    return items ? { type: "array", items } : { type: "array" };
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.some(([k]) => isValueLikeKey(k))) {
      const values = mergeAll(entries.map(([, v]) => shapeOf(v, depth + 1)));
      return values ? { type: "record", values } : { type: "record" };
    }
    const fields: Record<string, Shape> = {};
    for (const [k, v] of entries) fields[k] = shapeOf(v, depth + 1);
    return { type: "object", fields };
  }
  return { type: "null" };
}

/**
 * A JWT payload: its top-level keys are claim names, the schema postLogin decodes, so they stay even when
 * one is dotted (`pi.sri`) or namespaced (`https://example.dk/claims/roles`). Only a claim name that is
 * itself a value (an email, a UUID, a number) becomes `:id`. Claim values are shaped as usual.
 */
export function claimsShape(payload: Record<string, unknown>): Shape {
  const fields: Record<string, Shape> = {};
  for (const [key, value] of Object.entries(payload)) {
    const name = isValueClaimName(key) ? ":id" : key;
    fields[name] = mergeOptional(fields[name], shapeOf(value, 1)) as Shape;
  }
  return { type: "object", fields };
}

function isValueClaimName(key: string): boolean {
  if (/^https?:\/\/[^\s@]+$/.test(key)) return false; // a namespaced claim
  return key.includes("@") || UUID.test(key) || digitCount(key) >= 4 || /\s/.test(key) || key.length > 200;
}

/** mergeShapes when both are there, else whichever is. */
export function mergeOptional(a?: Shape, b?: Shape): Shape | undefined {
  return a && b ? mergeShapes(a, b) : (a ?? b);
}

/** Every observation joined into one, or undefined for none. */
function mergeAll(shapes: Shape[]): Shape | undefined {
  return shapes.reduce<Shape | undefined>(mergeOptional, undefined);
}

function sameKind(a: Shape, b: Shape): boolean {
  return a.type === b.type;
}

/** Joins two observations of the same place: unions of types, optional keys for keys seen only sometimes. */
export function mergeShapes(a: Shape, b: Shape): Shape {
  if (a.type === "union" || b.type === "union") {
    const members = [...(a.type === "union" ? a.anyOf : [a])];
    for (const m of b.type === "union" ? b.anyOf : [b]) {
      const i = members.findIndex((x) => sameKind(x, m));
      if (i === -1) members.push(m);
      else members[i] = mergeShapes(members[i] as Shape, m);
    }
    return members.length === 1 ? (members[0] as Shape) : { type: "union", anyOf: members };
  }
  if (!sameKind(a, b)) {
    if (a.type === "record" && b.type === "object") return mergeShapes(a, toRecord(b));
    if (a.type === "object" && b.type === "record") return mergeShapes(toRecord(a), b);
    return { type: "union", anyOf: [a, b] };
  }
  switch (a.type) {
    case "array": {
      const items = mergeOptional(a.items, (b as typeof a).items);
      return items ? { type: "array", items } : { type: "array" };
    }
    case "record": {
      const values = mergeOptional(a.values, (b as typeof a).values);
      return values ? { type: "record", values } : { type: "record" };
    }
    case "object": {
      const o = b as typeof a;
      const fields: Record<string, Shape> = {};
      const optional = new Set([...(a.optional ?? []), ...(o.optional ?? [])]);
      for (const key of new Set([...Object.keys(a.fields), ...Object.keys(o.fields)])) {
        const merged = mergeOptional(a.fields[key], o.fields[key]);
        if (merged) fields[key] = merged;
        if (!(key in a.fields) || !(key in o.fields)) optional.add(key);
      }
      return optional.size
        ? { type: "object", fields, optional: [...optional].sort() }
        : { type: "object", fields };
    }
    case "string": {
      // A format holds only while every observation has it.
      const format = a.format !== undefined && a.format === (b as typeof a).format ? a.format : undefined;
      return format ? { type: "string", format } : { type: "string" };
    }
    default:
      return a;
  }
}

function toRecord(o: Extract<Shape, { type: "object" }>): Shape {
  const values = mergeAll(Object.values(o.fields));
  return values ? { type: "record", values } : { type: "record" };
}

/** The media type without parameters (a multipart boundary is random, a charset is noise). */
export function mediaType(contentType: string | undefined | null): string | undefined {
  const t = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  return t || undefined;
}

export function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** Query parameter names only, as an object shape of strings. */
export function queryShape(search: URLSearchParams): Shape | undefined {
  const keys = [...new Set(search.keys())];
  if (keys.length === 0) return undefined;
  return shapeOf(Object.fromEntries(keys.map((k) => [k, ""])));
}
