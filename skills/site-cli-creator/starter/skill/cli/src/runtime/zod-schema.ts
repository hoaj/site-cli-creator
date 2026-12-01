// Reading a Zod schema's structure: the one place that knows Zod's internals (`_zod.def`), for field
// paths (fingerprint.ts), rejected fields, output schemas and flags.

/** Zod 4's internal definition of a schema, or undefined for anything else. */
export function defOf(schema: unknown): any {
  return (schema as { _zod?: { def?: unknown } } | null | undefined)?._zod?.def;
}

/** Whether a key may be left out: Zod 4 marks `.optional()` as optin "optional" and `.default()` as "defaulted". */
export function mayBeLeftOut(schema: unknown): boolean {
  const optin = (schema as { _zod?: { optin?: string } } | undefined)?._zod?.optin;
  return optin === "optional" || optin === "defaulted";
}

/** Wrappers around one schema (`innerType`) that keep its shape. */
export const WRAPPERS = ["optional", "nullable", "default", "prefault", "catch", "readonly", "nonoptional", "success"];

/** The schema behind z.lazy. Zod memoizes it in `_zod.innerType`; `getter()` can build a new one per call, which a recursive schema never finishes walking. */
export function lazyInner(schema: unknown): unknown {
  return (schema as { _zod?: { innerType?: unknown } })._zod?.innerType ?? defOf(schema).getter();
}

/** The schema behind wrappers that do not change where a key sits (optional, nullable, default, pipe, lazy…). */
export function unwrap(schema: unknown): unknown {
  for (let i = 0; i < 32; i++) {
    const def = defOf(schema);
    if (!def) return schema;
    if (WRAPPERS.includes(def.type)) schema = def.innerType;
    else if (def.type === "pipe") schema = defOf(def.in)?.type === "transform" ? def.out : def.in; // z.preprocess: the schema after the transform
    else if (def.type === "lazy") schema = lazyInner(schema);
    else return schema;
  }
  return schema;
}

/** The most schemas `reachable` visits and `resolves` follows at once: a hostile or recursive Contract cannot make a failed call run away. */
const BUDGET = 2000;

/** Every schema reachable from `schema`, each seen through its wrappers, at any depth (objects, arrays, tuples, sets, unions, intersections, record values). */
function reachable(schema: unknown): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<unknown>();
  const walk = (s: unknown, depth: number): void => {
    if (depth > 32 || out.length >= BUDGET || s === undefined || s === null) return;
    const inner = unwrap(s);
    if (seen.has(inner)) return;
    seen.add(inner);
    out.push(inner);
    const def = defOf(inner);
    if (!def) return;
    const next = (child: unknown) => walk(child, depth + 1);
    switch (def.type) {
      case "object":
        for (const child of Object.values(def.shape ?? {})) next(child);
        next(def.catchall);
        break;
      case "array":
        next(def.element);
        break;
      case "tuple":
        for (const item of def.items ?? []) next(item);
        next(def.rest);
        break;
      case "union":
        for (const option of def.options ?? []) next(option);
        break;
      case "intersection":
        next(def.left);
        next(def.right);
        break;
      case "record":
      case "map":
      case "set":
        next(def.valueType);
        break;
    }
  };
  walk(schema, 0);
  return out;
}

/** Every field name a schema declares, at any depth (through objects, arrays, optional, nullable, default, unions and similar wrappers). */
export function declaredNames(schema: unknown): Set<string> {
  const names = new Set<string>();
  for (const s of reachable(schema)) {
    const def = defOf(s);
    if (def?.type === "object") for (const key of Object.keys(def.shape ?? {})) names.add(key);
  }
  return names;
}

/** A schema with its unions and intersections opened: the object, array and other schemas it can be. */
function alternatives(schema: unknown, depth = 0): unknown[] {
  const s = unwrap(schema);
  const def = defOf(s);
  if (!def || depth > 32) return [];
  if (def.type === "union") return (def.options ?? []).flatMap((o: unknown) => alternatives(o, depth + 1));
  if (def.type === "intersection") return [...alternatives(def.left, depth + 1), ...alternatives(def.right, depth + 1)];
  return [s];
}

/** Whether the names (and `[]` indices) lead from the root, or from any nested object, through declared fields. A record key is site data and stops it. */
export function resolves(segs: readonly string[], variables: unknown): boolean {
  let frontier = reachable(variables);
  for (const seg of segs) {
    const next = new Set<unknown>();
    for (const s of frontier) {
      for (const alt of alternatives(s)) {
        const def = defOf(alt);
        if (seg === "[]") {
          if (def?.type === "array") next.add(def.element);
          else if (def?.type === "tuple") for (const item of [...(def.items ?? []), def.rest]) if (item) next.add(item);
        } else if (def?.type === "object" && Object.hasOwn(def.shape ?? {}, seg)) next.add(def.shape[seg]);
      }
    }
    if (next.size === 0) return false;
    frontier = [...next].slice(0, BUDGET);
  }
  return true;
}
