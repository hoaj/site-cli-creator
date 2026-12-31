// The outline of an HTML answer (a page, a fragment, or HTML inside JSON): what an HTML Operation's
// `html.fields` selectors are written from (SPEC §6). Like every Shape it holds no values: tag names,
// ids and classes that are site code, attribute names, and whether an element has text of its own,
// never the text or an attribute's value. Repeated siblings (a list's items) collapse into one node
// marked `many`, so a page of 500 events is one item's outline.
import type { AnyNode, Element } from "domhandler";
import * as DomUtils from "domutils";
import { jsAssignments, parseHtml, parseInlineJson, type JsAssignment } from "../../starter/skill/cli/src/runtime/html";
import { isIdLike, isValueLikeKey, mergeOptional, shapeOf, type Shape } from "./shape";

export type HtmlNode = {
  tag: string;
  /** The element's id, or ":id" when it carries data (`event-12345`). */
  id?: string;
  /** Class names, without those that carry data. */
  classes?: string[];
  /** Attribute names (not class, id or style), never their values. */
  attrs?: string[];
  /** `<script type>` or `<input type>`: a media type or an input kind, kept to tell inline JSON and form fields apart. */
  type?: string;
  /** The element has text of its own (never recorded). */
  text?: true;
  /** It repeats among its siblings: a list item. */
  many?: true;
  /** Inline JSON (`<script type="application/ld+json">`, `application/json`): its Shape. */
  json?: Shape;
  /**
   * What an inline script assigns to each variable (`let events = […]`, `window.state = {…}`): the variable's name
   * (site code) and the Shape of its literal or `JSON.parse` payload, else of a single value for a name the page
   * assigns neither. A `{ css: "script", jsVar: "<name>" }` field reads it.
   */
  jsVars?: Record<string, Shape>;
  /** Names in jsVars that the page assigns a literal or `JSON.parse` payload (JSON or not) to more than once (two scripts, or two functions of one script): a jsVar field reads the first script's first. A single value never counts. */
  jsVarsRepeated?: string[];
  children?: HtmlNode[];
};

export type HtmlOutline = { outline: HtmlNode[]; truncated?: true };

/** Where a JSON answer held HTML strings, as a Fingerprint path, and the outline of what they held. */
export type HtmlInJson = { path: string } & HtmlOutline;

type Node = AnyNode;

/** Elements whose content is never page data: dropped with everything in them. */
const DROPPED = new Set(["style", "noscript", "template", "link", "meta", "base", "title"]);
/** Kept as a leaf: their insides are graphics or another document. */
const LEAVES = new Set(["svg", "iframe", "object", "canvas", "video", "audio", "picture"]);
const MAX_DEPTH = 60;
const MAX_NODES = 4000;
const SAFE_TYPE = /^[a-z0-9.+/-]{1,40}$/i;

const CHROME_TAGS = new Set(["nav", "header", "footer", "aside"]);
const CHROME_CLASS = /(?:^|[-_])(?:menu|nav|navbar|navigation|breadcrumbs?|footer|header|pager|pagination)(?:$|[-_])/i;
/** What is chrome even inside the content: a list item or an article may have a header and a footer of its own. */
const MENU_CLASS = /(?:^|[-_])(?:menu|nav|navbar|navigation|breadcrumbs?|pager|pagination)(?:$|[-_])/i;

/** A menu, a breadcrumb or a pager, by tag or by a class that names one. */
export function isMenuElement(tag: string, classes: string[] = []): boolean {
  return tag === "nav" || (tag !== "html" && tag !== "body" && classes.some((c) => MENU_CLASS.test(c)));
}

/**
 * The site's own chrome: navigation, header and footer, by tag or by a class that names one. Never `html` or `body`,
 * which hold the content too, whatever their classes say (a theme's `header-width-full`).
 */
export function isChromeElement(tag: string, classes: string[] = []): boolean {
  if (tag === "html" || tag === "body") return false;
  return CHROME_TAGS.has(tag) || classes.some((c) => CHROME_CLASS.test(c));
}

const OVERLAY_ATTRS = ["hidden", "aria-hidden", "aria-modal"];
const OVERLAY_CLASS = /(?:^|[-_])(?:modals?|popups?|pop-up|popovers?|dialogs?|overlays?|lightbox(?:es)?|drawers?|tooltips?|toasts?|cookies?|consent|calculators?|widgets?)(?:$|[-_])/i;

/**
 * What the user may not be looking at: a hidden element, a modal or pop-up, or a widget beside the content, by tag
 * (`dialog`), by an attribute's name (`hidden`, `aria-hidden`, `aria-modal`: the outline keeps names only, so
 * `aria-hidden="false"` counts too) or by a class that names one. Never `html` or `body`, as for chrome (#258).
 */
export function isOverlayElement(tag: string, classes: string[] = [], attrs: string[] = []): boolean {
  if (tag === "html" || tag === "body") return false;
  return tag === "dialog" || attrs.some((a) => OVERLAY_ATTRS.includes(a)) || classes.some((c) => OVERLAY_CLASS.test(c));
}

/** An HTML string, as a JSON field can carry one: starts with a tag and closes one. */
export function looksLikeHtml(text: string): boolean {
  return /^\s*<(?:[a-z][\w-]*|!doctype)[\s>/]/i.test(text) && /<\/[a-z][\w-]*\s*>\s*$/i.test(text);
}

/** The outline of `html`. */
export function htmlOutline(html: string): HtmlOutline {
  const doc = parseHtml(html);
  // What each inline script assigns, and how often the page assigns each variable a literal or payload (JSON or not),
  // read before the walk: a name's single values are left out wherever any script assigns it one, and scripts collapse
  // into one node.
  const assigned = new Map<string, number>();
  const assignments = new Map<Element, JsAssignment[]>();
  for (const el of DomUtils.findAll((e) => e.name === "script", doc.children)) {
    if (el.attribs.src !== undefined || (el.attribs.type ?? "").toLowerCase().includes("json")) continue;
    const found = jsAssignments(DomUtils.textContent(el)).filter((a) => a.name !== "__proto__" && !isValueLikeKey(a.name));
    assignments.set(el, found);
    for (const a of found) if (!(a.json && a.scalar)) assigned.set(a.name, (assigned.get(a.name) ?? 0) + 1);
  }
  let count = 0;
  let truncated = false;
  // Siblings collapse as they are walked, and `count` holds the nodes left after it, so a list of 500 items costs
  // one item's outline and what comes after it (a pager, later sections) still fits.
  const walk = (nodes: Node[], depth: number): HtmlNode[] => {
    const out: HtmlNode[] = [];
    const at = new Map<string, number>();
    const seen = new Map<string, number>();
    const add = (n: HtmlNode) => {
      const sig = signature(n);
      seen.set(sig, (seen.get(sig) ?? 0) + 1);
      const i = at.get(sig);
      if (i === undefined) {
        at.set(sig, out.length);
        out.push(n);
        return;
      }
      const before = sizeOf([out[i]!, n]);
      out[i] = mergeNode(out[i]!, n);
      count -= before - sizeOf([out[i]!]);
    };
    for (const node of nodes) {
      if (node.type === "text") continue;
      if (node.type !== "tag" && node.type !== "script") continue; // comments, directives, <style> (type "style")
      const el = node as Element;
      const name = el.name.toLowerCase();
      if (DROPPED.has(name)) continue;
      if (name === "script") {
        const script = scriptNode(el, assigned, assignments);
        if (script) add(script);
        continue;
      }
      if (name === "head") {
        for (const n of walk(el.children as Node[], depth)) add(n); // only its inline JSON and script literals survive
        continue;
      }
      if (count >= MAX_NODES || depth > MAX_DEPTH) {
        truncated = true;
        continue;
      }
      count++;
      const own: HtmlNode = { tag: name, ...describe(el) };
      for (const child of el.children) {
        if (child.type !== "text") continue;
        const text = (child as { data: string }).data.trim();
        if (!text) continue;
        own.text = true;
        break;
      }
      if (!LEAVES.has(name)) {
        const children = walk(el.children as Node[], depth + 1);
        if (children.length) own.children = children;
      }
      add(own);
    }
    const marked = out.map((n) => ((seen.get(signature(n)) ?? 0) > 1 ? { ...n, many: true as const } : n));
    const before = sizeOf(marked);
    const grouped = regroup(marked);
    count -= before - sizeOf(grouped);
    return grouped;
  };
  const outline = markRepeated(walk(doc.children as Node[], 0), assigned);
  // <html><body> wrap every page: start the outline at what is inside them.
  const unwrapped = unwrap(outline);
  return truncated ? { outline: unwrapped, truncated: true } : { outline: unwrapped };
}

function unwrap(nodes: HtmlNode[]): HtmlNode[] {
  return nodes.flatMap((n) => (n.tag === "html" || n.tag === "body") && !n.id && !n.classes ? unwrap(n.children ?? []) : [n]);
}

/** Class and id prefixes a CMS puts before a value: WordPress's `category-jazz`, `tag-<slug>`, `author-<name>`. */
const VALUE_PREFIX = /^(category|tag|author|term|postid|post_tag|cat|taxonomy|user|member|profile)[-_](?=.)/i;

/**
 * A name with data in it keeps only its pattern: a record number (`post-123` → `post-:id`; one digit stays,
 * `col-md-6`), or the value after a CMS prefix (`author-jensen` → `author-:id`).
 */
function withoutValues(name: string, cmsRecord: boolean): string {
  const prefix = cmsRecord ? VALUE_PREFIX.exec(name) : null;
  if (prefix) return `${prefix[0]}:id`;
  return name.replace(/\d{2,}/g, ":id");
}

/**
 * An element a CMS marks as one record (WordPress's post and body classes): a class with a record number
 * (`post-123`, `page-id-45`), `hentry`, or two classes with a value prefix. Only there is `author-<x>` a value;
 * elsewhere `user-menu`, `tag-list` and `author-bio` are the site's own names.
 */
function isCmsRecord(classes: string[]): boolean {
  return classes.some((c) => /\d{2,}/.test(c)) || classes.includes("hentry") || classes.filter((c) => VALUE_PREFIX.test(c)).length >= 2;
}

/** An id that is a slug of words (a heading's anchor, `mit-foredrag-om-jazz`) is the page's text, not site code. */
function isTextId(id: string): boolean {
  return id.split(/[-_]/).filter(Boolean).length >= 4;
}

/** An element's id and class names as they may be shown, here and in a failed --script's error (#291): without the id-like classes, data in a name as `:id`, classes in their order. */
export function elementNames(id: string | undefined, classAttr = ""): { id?: string; classes: string[] } {
  const raw = classAttr.split(/\s+/).filter((c) => c && !isIdLike(c));
  const record = isCmsRecord(raw);
  return {
    ...(id ? { id: isIdLike(id) || isTextId(id) ? ":id" : withoutValues(id, record) } : {}),
    classes: [...new Set(raw.map((c) => withoutValues(c, record)))],
  };
}

function describe(el: Element): Omit<HtmlNode, "tag"> {
  const out: Omit<HtmlNode, "tag"> = {};
  const attribs = el.attribs ?? {};
  const names = elementNames(attribs.id, attribs.class);
  if (names.id) out.id = names.id;
  if (names.classes.length) out.classes = names.classes.sort();
  const attrs = Object.keys(attribs)
    .map((a) => a.toLowerCase())
    .filter((a) => a !== "id" && a !== "class" && a !== "style" && !isValueLikeKey(a))
    .sort();
  if (attrs.length) out.attrs = [...new Set(attrs)];
  if ((el.name === "input" || el.name === "script") && attribs.type && SAFE_TYPE.test(attribs.type)) out.type = attribs.type.toLowerCase();
  return out;
}

/**
 * A script's node: inline JSON's Shape, or the Shapes of what an inline script assigns to variables (`jsAssignments`);
 * null for any other script. As at runtime, a name's first literal or `JSON.parse` payload in the script decides: one
 * that is no JSON leaves the name out, since a jsVar field could never read a later one there. Its first single value
 * counts only when the page assigns the name no literal or payload (`assigned`, JSON or not). A name with data in it,
 * and `__proto__` (which a drafted object key would turn into a prototype), are left out.
 */
function scriptNode(el: Element, assigned: Map<string, number>, assignments: Map<Element, JsAssignment[]>): HtmlNode | null {
  const type = (el.attribs?.type ?? "").toLowerCase();
  if (!type.includes("json")) {
    const found = assignments.get(el);
    if (!found) return null;
    const first = new Map<string, Shape | null>();
    const single = new Map<string, Shape>();
    for (const a of found) {
      if (a.json && a.scalar) {
        if (!single.has(a.name)) single.set(a.name, shapeOf(a.value));
      } else if (!first.has(a.name)) first.set(a.name, a.json ? shapeOf(a.value) : null);
    }
    for (const [name, shape] of single) if (!assigned.has(name)) first.set(name, shape);
    const jsVars = [...first].filter((e): e is [string, Shape] => e[1] !== null);
    return jsVars.length ? { tag: "script", ...describe(el), jsVars: Object.fromEntries(jsVars) } : null;
  }
  const node: HtmlNode = { tag: "script", ...describe(el) };
  try {
    const value: unknown = parseInlineJson(DomUtils.textContent(el));
    node.json = shapeOf(value);
  } catch {
    node.text = true;
  }
  return node;
}

/** Marks each script node whose jsVars hold a name the page assigned more than once (`jsVarsRepeated`). */
function markRepeated(nodes: HtmlNode[], assigned: Map<string, number>): HtmlNode[] {
  return nodes.map((n) => {
    const repeated = Object.keys(n.jsVars ?? {}).filter((name) => (assigned.get(name) ?? 0) > 1).sort();
    const children = n.children ? markRepeated(n.children, assigned) : undefined;
    return { ...n, ...(children ? { children } : {}), ...(repeated.length ? { jsVarsRepeated: repeated } : {}) };
  });
}

/**
 * What makes two siblings one list: tag, classes, type, and a stable id (`#header` and `#content` are two
 * sections). An id with data in it (`ev-:id`) differs per item, so it does not count.
 */
function signature(n: HtmlNode): string {
  const id = n.id && !n.id.includes(":id") ? n.id : "";
  return [n.tag, (n.classes ?? []).join("."), n.type ?? "", id].join("|");
}

/** The nodes in an outline, children included. */
export function sizeOf(nodes: HtmlNode[]): number {
  return nodes.reduce((n, c) => n + 1 + sizeOf(c.children ?? []), 0);
}

/**
 * Siblings of one tag whose classes differ only beside a class they all share are one list too: Drupal's
 * `views-row views-row-1 views-row-odd` rows become one `div.views-row` marked `many`. Siblings without a shared
 * class, or with stable ids of their own (`#header`, `#content`), stay apart.
 */
function regroup(nodes: HtmlNode[]): HtmlNode[] {
  const byTag = new Map<string, HtmlNode[]>();
  for (const n of nodes) byTag.set(`${n.tag}|${n.type ?? ""}`, [...(byTag.get(`${n.tag}|${n.type ?? ""}`) ?? []), n]);
  const joined = new Map<HtmlNode, HtmlNode | null>();
  for (const group of byTag.values()) {
    if (group.length < 2 || group.some((n) => !n.classes?.length || (n.id && !n.id.includes(":id")))) continue;
    const shared = group.slice(1).reduce((common, n) => common.filter((c) => n.classes!.includes(c)), group[0]!.classes!);
    if (!shared.length) continue;
    const merged = group.reduce((a, b) => mergeNode(a, b));
    joined.set(group[0]!, { ...merged, classes: shared, many: true });
    for (const n of group.slice(1)) joined.set(n, null);
  }
  return nodes.flatMap((n) => {
    const j = joined.get(n);
    return j === undefined ? [n] : j === null ? [] : [j];
  });
}

/** Two observations of one element joined: attribute names and children of both, text when either had it. */
export function mergeNode(a: HtmlNode, b: HtmlNode): HtmlNode {
  const attrs = [...new Set([...(a.attrs ?? []), ...(b.attrs ?? [])])].sort();
  const children = mergeOutlines(a.children ?? [], b.children ?? []);
  const json = mergeOptional(a.json, b.json);
  const names = [...new Set([...Object.keys(a.jsVars ?? {}), ...Object.keys(b.jsVars ?? {})])];
  // Own keys only: a variable named toString must not read Object.prototype's.
  const own = (vars: Record<string, Shape> | undefined, name: string) => (vars && Object.hasOwn(vars, name) ? vars[name] : undefined);
  const jsVars = Object.fromEntries(names.map((name) => [name, mergeOptional(own(a.jsVars, name), own(b.jsVars, name))!]));
  const jsVarsRepeated = [...new Set([...(a.jsVarsRepeated ?? []), ...(b.jsVarsRepeated ?? [])])].sort();
  // One id on every observation is the element's; ids that differ are the items' own (data).
  const id = a.id === b.id ? a.id : a.id !== undefined || b.id !== undefined ? ":id" : undefined;
  return {
    tag: a.tag,
    ...(id !== undefined ? { id } : {}),
    ...(a.classes ? { classes: a.classes } : {}),
    ...(attrs.length ? { attrs } : {}),
    ...(a.type ? { type: a.type } : {}),
    ...(a.text || b.text ? { text: true as const } : {}),
    ...(a.many || b.many ? { many: true as const } : {}),
    ...(json ? { json } : {}),
    ...(names.length ? { jsVars } : {}),
    ...(jsVarsRepeated.length ? { jsVarsRepeated } : {}),
    ...(children.length ? { children } : {}),
  };
}

/** Two observations' outlines and `truncated` flags joined (the shape of an HTML body and of an `htmlInJson` entry). */
export function mergeOutlined(a: { outline?: HtmlNode[]; truncated?: true }, b: { outline?: HtmlNode[]; truncated?: true }): { outline?: HtmlNode[]; truncated?: true } {
  const outline = mergeOutlines(a.outline ?? [], b.outline ?? []);
  return { ...(outline.length ? { outline } : {}), ...(a.truncated || b.truncated ? { truncated: true as const } : {}) };
}

/** Two observations' `htmlInJson` lists joined by path (a response seen twice, or in two Captures). */
export function mergeHtmlInJson(a: HtmlInJson[], b: HtmlInJson[]): HtmlInJson[] {
  const out = [...a];
  for (const e of b) {
    const i = out.findIndex((x) => x.path === e.path);
    if (i === -1) out.push(e);
    else out[i] = { path: e.path, outline: [], ...mergeOutlined(out[i]!, e) };
  }
  return out;
}

/** An outline with something to read in it: an element with text, or inline JSON. A SPA's shell (`<div id="root">`) has neither. */
export function outlineHasData(nodes: HtmlNode[] | undefined): boolean {
  return (nodes ?? []).some((n) => n.text || n.json || outlineHasData(n.children));
}

/**
 * Whether a JSON answer's HTML strings are its data (Drupal's `/views/ajax`, whose JSON is commands around
 * the HTML) rather than one rich-text field of a JSON API: they hold a repeated element or half its text.
 */
function htmlIsTheData(found: HtmlInJson[], htmlChars: number, jsonChars: number): boolean {
  if (!found.some((e) => outlineHasData(e.outline))) return false;
  return jsonChars > 0 && htmlChars / jsonChars >= 0.5;
}

/** The characters of the HTML strings inside a JSON value. */
function htmlCharsInJson(value: unknown, depth = 0): number {
  if (depth > 64) return 0;
  if (typeof value === "string") return looksLikeHtml(value) ? value.length : 0;
  if (Array.isArray(value)) return value.reduce<number>((n, v) => n + htmlCharsInJson(v, depth + 1), 0);
  if (value && typeof value === "object") return Object.values(value).reduce<number>((n, v) => n + htmlCharsInJson(v, depth + 1), 0);
  return 0;
}

/** Two outlines of the same place (two loads of one page) joined node by node. */
export function mergeOutlines(a: HtmlNode[], b: HtmlNode[]): HtmlNode[] {
  const out = [...a];
  for (const n of b) {
    const i = out.findIndex((x) => signature(x) === signature(n));
    if (i === -1) out.push(n);
    else out[i] = mergeNode(out[i]!, n);
  }
  return out;
}

/**
 * The places in a JSON answer that hold HTML strings (Drupal's `/views/ajax` commands, a CMS body
 * field), with the outline of what each held. Paths are written as in a Fingerprint: `[].data`, with
 * keys that carry data as `{}`.
 */
export function htmlInJson(value: unknown): HtmlInJson[] {
  const found = new Map<string, HtmlOutline>();
  // A sample per path is enough for its outline: a JSON API with 500 rich-text items is not parsed 500 times.
  const outlined = new Map<string, number>();
  const walk = (v: unknown, path: string, depth: number) => {
    if (depth > 64 || found.size > 20) return;
    if (typeof v === "string") {
      if (!looksLikeHtml(v) || (outlined.get(path) ?? 0) >= 20) return;
      outlined.set(path, (outlined.get(path) ?? 0) + 1);
      const o = htmlOutline(v);
      const seen = found.get(path);
      found.set(path, seen ? { outline: [], ...mergeOutlined(seen, o) } : o);
    } else if (Array.isArray(v)) {
      for (const item of v) walk(item, `${path}[]`, depth + 1);
    } else if (v && typeof v === "object") {
      for (const [k, item] of Object.entries(v)) walk(item, path ? `${path}.${isValueLikeKey(k) ? "{}" : k}` : isValueLikeKey(k) ? "{}" : k, depth + 1);
    }
  };
  walk(value, "", 0);
  return [...found].map(([path, o]) => ({ path, ...o }));
}

/** The HTML inside a JSON answer (undefined: the answer was no JSON), and whether it is the answer's data. */
export function embeddedHtml(json: unknown): { embedded: HtmlInJson[]; isData: boolean } {
  const embedded = json === undefined ? [] : htmlInJson(json);
  return { embedded, isData: embedded.length > 0 && htmlIsTheData(embedded, htmlCharsInJson(json), JSON.stringify(json).length) };
}
