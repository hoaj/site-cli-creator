// HTML Operations (SPEC §6): a page, an HTML fragment, or HTML inside a JSON answer, whose values the
// Contract picks with CSS selectors (`html.fields`). The picked object is then parsed by `response`
// like any JSON body, so a changed layout shows up as Drift: a list's container that is gone
// (`no_match`), inline JSON, or a variable's JSON literal or JSON.parse payload, that no longer parses
// (`invalid_json`), or, through Zod, a field that is now missing or empty.
import { selectAll, selectOne } from "css-select";
import type { AnyNode, Document, Element } from "domhandler";
import * as DomUtils from "domutils";
import { parse, parseFragment } from "parse5";
import { adapter } from "parse5-htmlparser2-tree-adapter";
import { ContractError } from "./envelope";

/**
 * How one value is picked, relative to the page or to the list item it sits in:
 * - `"h2.title"`: the first match's text (whitespace collapsed, trimmed), or null when nothing matches;
 * - `{ css, attr }`: the first match's attribute instead (null when the element or the attribute is missing);
 * - `{ css, all: true }`: every match's text (or `attr`), as a list;
 * - `{ css, json: true }`: the first match's text parsed as JSON, for inline state
 *   (`<script type="application/ld+json">`, `<script id="__NEXT_DATA__">`); null when nothing matches;
 * - `{ css, json: true, find?, where? }`: the value under `find` (or, with `where` alone, the object) of the first
 *   object, a whole script's JSON or one inside it, depth-first through each matching script in page order, whose keys
 *   hold `where`'s values; `all: true` lists every hit; a script that does not parse is skipped; no hit is `no_match`;
 * - `{ css, lines: true }`: the first match's text split at `<br>` and block boundaries (a newline in the
 *   text, even in `<pre>`, is a space), each line collapsed and trimmed, empty lines left out, as a list;
 *   null when nothing matches (as for text), `[]` when the element is there with no lines;
 * - `{ css, jsVar }`: the value the first matching script assigns to that variable (`var|let|const <name> =`,
 *   `window.<name> =`), parsed: a JSON literal (`[…]`/`{…}`), a `JSON.parse('…')` payload, or a single JSON value
 *   (number, string, true, false, null), for data a CMS plugin writes into a script among other code
 *   (`let events = [{…}]`); a literal or payload in any matching script wins over a single value; the value must end
 *   the statement (`[…].concat(…)` is not read); null when none (`jsAssignments`);
 * - `{ each, in?, empty?, fields }`: a list, one object per element matching `each`, its `fields` picked inside
 *   that element. `in` names the list's container, which must be on the page even when the list is
 *   empty: without it a changed layout would read as an empty list instead of Drift. `empty` names what the
 *   site shows for no results (`div.no-results`): with it, a list whose `each` finds nothing is `[]` only when
 *   `empty` matches (in the list's scope: the page, or the item a nested list sits in), and Drift otherwise,
 *   whether or not `in` matched (a site that swaps the list for that box; items a stray end tag put outside `in`);
 *   items with `empty` beside them are Drift too, so an element the page always has (hidden) is caught at `check`.
 *
 * `css: ":scope"` is the list item itself (`{ css: ":scope", attr: "data-id" }`).
 */
export type HtmlField =
  | string
  | { css: string; attr?: string; all?: boolean; json?: boolean; lines?: never; jsVar?: never; find?: never; where?: never }
  | { css: string; json: true; find?: string; where?: Record<string, JsonScalar>; all?: boolean; attr?: never; lines?: never; jsVar?: never }
  | { css: string; lines: true; attr?: never; all?: never; json?: never; jsVar?: never; find?: never; where?: never }
  | { css: string; jsVar: string; attr?: never; all?: never; json?: never; lines?: never; find?: never; where?: never }
  | { each: string; in?: string; empty?: string; fields: HtmlFields };

export type HtmlFields = Record<string, HtmlField>;

type JsonScalar = string | number | boolean | null;

export type HtmlContract = {
  /**
   * When the HTML comes inside a JSON answer (Drupal's /views/ajax, a CMS field): returns the HTML
   * string from the parsed body. Throwing, or returning anything but a string, is Drift at `from`.
   */
  from?(body: unknown): unknown;
  /**
   * With `from`: the JSON values beside the HTML (a total, a page count), as an object whose keys join html.fields'
   * in the picked object `response` parses (#266). Throwing, or returning anything but an object, is Drift at `extra`;
   * a key html.fields also has, or `extra` without `from`, is a ContractError.
   */
  extra?(body: unknown): Record<string, unknown>;
  fields: HtmlFields;
};

export type Extracted = { ok: true; value: Record<string, unknown> } | { ok: false; path: string; code: "no_match" | "invalid_json" };

/** What `html.extra` adds to the picked object; undefined when the answer no longer carries it (it threw, or returned no object). */
export function extraValues(html: HtmlContract, body: unknown): Record<string, unknown> | undefined {
  if (!html.from) throw new ContractError("html.extra reads the JSON answer the HTML sits in: it needs html.from");
  let v: unknown;
  try {
    v = html.extra!(body);
  } catch {
    return undefined;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const clash = Object.keys(v).find((k) => Object.hasOwn(html.fields, k));
  if (clash !== undefined) throw new ContractError(`html.extra returns ${JSON.stringify(clash)}, which html.fields picks too: give one of them another name`);
  return v as Record<string, unknown>;
}

/** The lists in `fields` with no container (`in`), as paths (`events`, `events[].tags`): regen.ts warns about each. */
export function listsWithoutContainer(fields: HtmlFields, prefix = ""): string[] {
  const out: string[] = [];
  for (const [name, field] of Object.entries(fields)) {
    if (typeof field !== "object" || !("each" in field)) continue;
    const path = prefix ? `${prefix}.${name}` : name;
    if (field.in === undefined) out.push(path);
    out.push(...listsWithoutContainer(field.fields, `${path}[]`));
  }
  return out;
}

/** regen.ts's warning for a list `listsWithoutContainer` found. */
export function noContainerWarning(operation: string, path: string): string {
  return `${operation}: the html list ${path} has no container (in), so a changed layout reads as an empty list instead of Drift. Set in to the element that holds the list, which the page has even when the list is empty.`;
}

type Doc = Document;
type Node = AnyNode;

/**
 * `html` as a browser builds it (parse5 follows the HTML standard: an open `<p>` ends at the next `<li>`,
 * a missing `</li>` is implied). A whole page (`<!doctype html` or `<html` in its first 4 KB) is parsed as a document, anything
 * else (a fragment from an HTML or JSON answer) as a fragment, so its table rows stay rows.
 */
export function parseHtml(html: string): Doc {
  // A doctype or <html> near the start, even after output a server printed first (a PHP notice), is a page.
  const doc = /<(?:!doctype\s+html|html[\s>])/i.test(html.slice(0, 4096))
    ? parse(html, { treeAdapter: adapter })
    : parseFragment(html, { treeAdapter: adapter });
  // A declarative shadow root (<template shadowrootmode="open|closed">) is rendered in its host: its content is read
  // in place, as if the page had no shadow root (#255). Any other <template>'s content is inert: a browser's selectors
  // never match inside it, so neither do ours. In document order, so a shadow root inside a shadow root is found too.
  for (const t of DomUtils.findAll((el) => el.name === "template", doc.children)) {
    if (isShadowRoot(t)) for (const child of t.children.flatMap((c) => (c.type === "root" ? (c as Document).children : [c]))) DomUtils.prepend(t, child);
    DomUtils.removeElement(t);
  }
  return doc;
}

/** A `<template>` the browser turns into its parent's shadow root: `shadowrootmode` open or closed (any other value leaves it a template). */
function isShadowRoot(t: Element): boolean {
  const mode = t.attribs.shadowrootmode?.toLowerCase();
  return mode === "open" || mode === "closed";
}

class Mismatch {
  constructor(
    readonly path: string,
    readonly code: "no_match" | "invalid_json",
  ) {}
}

/** One HTML text, parsed at most once however many readers it has: the sign-in selector checks and html.fields (#295). */
export class HtmlPage {
  #doc: Doc | undefined;
  constructor(readonly text: string) {}
  get doc(): Doc {
    return (this.#doc ??= parseHtml(this.text));
  }
}

/** Picks `fields` out of `html`. Never throws for the page's content; a selector the parser refuses is a ContractError. */
export function extractHtml(html: string | HtmlPage, fields: HtmlFields): Extracted {
  const page = typeof html === "string" ? new HtmlPage(html) : html;
  // Before the tree is asked for: an Operation that reads only scripts by id may never need it.
  const fast = fastScriptJson(page.text, fields);
  if (fast) return { ok: true, value: fast };
  try {
    return { ok: true, value: pick(page.doc, fields, "") };
  } catch (e) {
    if (e instanceof Mismatch) return { ok: false, path: e.path, code: e.code };
    throw e;
  }
}

const SCRIPT_ID = /^script#([A-Za-z_][\w-]*)$/;

/**
 * `fields` read without parse5, when each is exactly `{ css: "script#<id>", json: true }` (`__NEXT_DATA__`) or
 * `{ css: "script#<id>", jsVar }`: the script's text sliced off the raw page and read, in a fraction of a millisecond
 * (the JSON) where parse5 takes tens on a large page (#238, #295). Undefined, so parse5 reads the page, whenever that
 * is not the answer parse5 would give for certain: no such script, invalid JSON, a variable's literal or payload that
 * is no JSON, a jsVar that is no variable name, or a page `scriptText` is not sure of.
 */
export function fastScriptJson(html: string, fields: HtmlFields): Record<string, unknown> | undefined {
  const entries = Object.entries(fields);
  if (entries.length === 0) return undefined;
  const out: Record<string, unknown> = {};
  for (const [name, field] of entries) {
    if (typeof field !== "object" || Object.keys(field).length !== 2 || !("css" in field)) return undefined;
    const jsVar = "jsVar" in field ? field.jsVar : undefined;
    if (jsVar === undefined ? !("json" in field) || field.json !== true : !JS_NAME.test(jsVar)) return undefined;
    const id = SCRIPT_ID.exec(field.css)?.[1];
    const raw = id === undefined ? undefined : scriptText(html, id);
    if (raw === undefined) return undefined;
    // parse5, as a browser, reads a CR (alone or before a LF) as a LF: so does this, or the two would differ (review).
    const text = raw.replace(/\r\n?/g, "\n");
    if (jsVar !== undefined) {
      const hit = assignmentOf(text, jsVar);
      if (hit && !hit.json) return undefined;
      out[name] = hit ? hit.value : null;
      continue;
    }
    try {
      out[name] = parseInlineJson(text);
    } catch {
      return undefined;
    }
  }
  return out;
}

const isWs = (c: string | undefined) => c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";
/** Elements whose content the HTML tokenizer reads as text up to their own end tag. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"]);
/**
 * HTML elements after which the scan cannot follow parse5: inert content, or an insertion mode that drops start tags
 * (a fragment's top-level `<col>` puts parse5 in "in column group", which ignores every later script).
 */
const UNSURE = new Set(["template", "plaintext", "select", "frameset", "col"]);
/** Tags in <svg> or <math> that leave it or hold HTML again (the HTML standard's "in foreign content" rules), and scripts. */
const FOREIGN_UNSURE = new Set([
  "b", "big", "blockquote", "body", "br", "center", "code", "dd", "div", "dl", "dt", "em", "embed", "h1", "h2", "h3", "h4", "h5", "h6",
  "head", "hr", "i", "img", "li", "listing", "menu", "meta", "nobr", "ol", "p", "pre", "ruby", "s", "small", "span", "strong", "strike",
  "sub", "sup", "table", "tt", "u", "ul", "var", "font", "foreignobject", "desc", "title", "annotation-xml", "mi", "mo", "mn", "ms", "mtext", "script",
]);

type Tag = { name: string; attrs: Map<string, string>; selfClosing: boolean; next: number };

/** The tag at `s[i]` (`<name` or `</name`) as the HTML tokenizer reads it: name and attributes lower-cased (the first of a name wins). */
function readTag(s: string, i: number): Tag | undefined {
  let j = s[i + 1] === "/" ? i + 2 : i + 1;
  const start = j;
  while (j < s.length && !isWs(s[j]) && s[j] !== "/" && s[j] !== ">") j++;
  const tag: Tag = { name: s.slice(start, j).toLowerCase(), attrs: new Map(), selfClosing: false, next: 0 };
  while (j < s.length) {
    const c = s[j]!;
    if (isWs(c)) j++;
    else if (c === ">") return { ...tag, next: j + 1 };
    else if (c === "/") {
      j++;
      if (s[j] === ">") return { ...tag, selfClosing: true, next: j + 1 };
    } else {
      const from = j++; // the first character is part of the name, "=" included
      while (j < s.length && !isWs(s[j]) && s[j] !== "/" && s[j] !== ">" && s[j] !== "=") j++;
      const name = s.slice(from, j).toLowerCase();
      while (j < s.length && isWs(s[j])) j++;
      let value = "";
      if (s[j] === "=") {
        j++;
        while (j < s.length && isWs(s[j])) j++;
        const quote = s[j];
        if (quote === '"' || quote === "'") {
          const close = s.indexOf(quote, j + 1);
          if (close < 0) return undefined;
          value = s.slice(j + 1, close);
          j = close + 1;
        } else {
          const from = j;
          while (j < s.length && !isWs(s[j]) && s[j] !== ">") j++;
          value = s.slice(from, j);
        }
      }
      if (!tag.attrs.has(name)) tag.attrs.set(name, value);
    }
  }
  return undefined; // the input ends inside the tag
}

/**
 * The text of the page's one HTML `<script>` whose id is `id`, read off the raw string with the HTML tokenizer's rules
 * for tags, comments and raw text. Undefined when there is none or more than one, and wherever parse5 might read the
 * page otherwise: a NUL, an unclosed tag, comment or raw-text element, a script holding `<!--`, an id written with a
 * character reference, `<template>`, `<select>`, `<plaintext>`, `<frameset>`, `<col>`, or `<svg>`/`<math>` content beyond
 * plain nested elements.
 */
function scriptText(s: string, id: string): string | undefined {
  if (s.includes("\0")) return undefined;
  const foreign: string[] = []; // the open <svg> or <math> and the elements inside it
  let found: string | undefined;
  for (let i = s.indexOf("<"); i >= 0; i = s.indexOf("<", i)) {
    const next = s[i + 1] ?? "";
    if (s.startsWith("<!--", i)) {
      if (s.startsWith("<!-->", i)) i += 5;
      else if (s.startsWith("<!--->", i)) i += 6;
      else {
        const dashes = s.indexOf("-->", i + 4);
        const bang = s.indexOf("--!>", i + 4);
        if (dashes < 0 && bang < 0) return undefined;
        i = bang < 0 || (dashes >= 0 && dashes < bang) ? dashes + 3 : bang + 4;
      }
    } else if (next === "!" || next === "?" || (next === "/" && s[i + 2] !== undefined && !/[A-Za-z>]/.test(s[i + 2]!))) {
      if (foreign.length > 0 && s.startsWith("<![CDATA[", i)) return undefined;
      const end = s.indexOf(">", i + 2); // a doctype or a bogus comment
      if (end < 0) return undefined;
      i = end + 1;
    } else if (next === "/" && s[i + 2] === ">") i += 3;
    else if (next === "/" && /[A-Za-z]/.test(s[i + 2] ?? "")) {
      const tag = readTag(s, i);
      if (!tag) return undefined;
      if (foreign.length > 0) {
        const at = foreign.lastIndexOf(tag.name);
        if (at < 0) return undefined; // an end tag that may close HTML elements around the <svg>
        foreign.length = at;
      }
      i = tag.next;
    } else if (!/[A-Za-z]/.test(next)) i++;
    else {
      const tag = readTag(s, i);
      if (!tag) return undefined;
      i = tag.next;
      if (foreign.length > 0) {
        if (FOREIGN_UNSURE.has(tag.name)) return undefined;
        if (!tag.selfClosing) foreign.push(tag.name);
      } else if (UNSURE.has(tag.name)) return undefined;
      else if (tag.name === "svg" || tag.name === "math") {
        if (!tag.selfClosing) foreign.push(tag.name);
      } else if (RAW_TEXT.has(tag.name)) {
        const close = new RegExp(`</${tag.name}[\\t\\n\\f\\r />]`, "gi");
        close.lastIndex = i;
        const end = close.exec(s);
        if (!end) return undefined;
        if (tag.name === "script") {
          const text = s.slice(i, end.index);
          const own = tag.attrs.get("id");
          if (text.includes("<!--") || own?.includes("&")) return undefined;
          if (own === id) {
            if (found !== undefined) return undefined;
            found = text;
          }
        }
        i = end.index;
      }
    }
  }
  return found;
}

function pick(scope: Doc | Element, fields: HtmlFields, prefix: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(fields)) {
    const path = prefix ? `${prefix}.${name}` : name;
    if (typeof field === "string") out[name] = textOf(first(scope, field));
    else if ("each" in field) out[name] = list(scope, field, path);
    else if (field.find !== undefined || field.where !== undefined) out[name] = found(scope, field, path);
    else if (field.lines) out[name] = linesOf(first(scope, field.css));
    else if (field.jsVar !== undefined) out[name] = assigned(scope, field.css, field.jsVar, path);
    else out[name] = value(scope, field, path);
  }
  return out;
}

function list(scope: Doc | Element, field: { each: string; in?: string; empty?: string; fields: HtmlFields }, path: string): Record<string, unknown>[] {
  const within = field.in === undefined ? scope : first(scope, field.in);
  const items = within ? all(within, field.each) : [];
  if (field.empty !== undefined) {
    // `empty` is there exactly when nothing is: beside items it is an element the page always has (shown or hidden),
    // which would let a gone container read as an empty list (review).
    if ((items.length === 0) !== (first(scope, field.empty) !== null)) throw new Mismatch(path, "no_match");
    if (items.length === 0) return [];
  }
  if (!within) throw new Mismatch(path, "no_match");
  return items.map((item) => pick(item, field.fields, `${path}[]`));
}

function value(scope: Doc | Element, field: { css: string; attr?: string; all?: boolean; json?: boolean }, path: string): unknown {
  const read = (el: Element | null): unknown => {
    if (!el) return null;
    if (field.attr !== undefined) return DomUtils.getAttributeValue(el, field.attr) ?? null;
    if (!field.json) return textOf(el);
    try {
      return parseInlineJson(DomUtils.textContent(el));
    } catch {
      throw new Mismatch(path, "invalid_json");
    }
  };
  if (field.all) return all(scope, field.css).map(read);
  return read(first(scope, field.css));
}

/** A `find`/`where` field's hits across the inline JSON of every script `css` matches: the first, or all of them. */
function found(scope: Doc | Element, field: { css: string; attr?: unknown; all?: boolean; json?: unknown; find?: unknown; where?: unknown }, path: string): unknown {
  const bug = (why: string) => new ContractError(`html.fields: ${why}`);
  const { find, where } = field;
  if (field.json !== true) throw bug("find and where read inline JSON: they need json: true");
  if (field.attr !== undefined) throw bug("find and where cannot be combined with attr");
  if (find !== undefined && (typeof find !== "string" || find === "")) throw bug("find must be a non-empty key");
  const scalar = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);
  if (where !== undefined && (typeof where !== "object" || where === null || Array.isArray(where) || Object.keys(where).length === 0 || !Object.values(where).every(scalar)))
    throw bug("where must name at least one key, each with a string, number, boolean or null");
  const hits: unknown[] = [];
  for (const el of all(scope, field.css)) {
    let root: unknown;
    try {
      root = parseInlineJson(DomUtils.textContent(el));
    } catch {
      continue;
    }
    for (const hit of jsonHits(root, find as string | undefined, where as Record<string, JsonScalar> | undefined)) {
      if (!field.all) return hit;
      hits.push(hit);
    }
  }
  if (hits.length === 0) throw new Mismatch(path, "no_match");
  return hits;
}

/** In document order, each object of `root` (itself included) that holds `where`'s values: the object, or its `find` value. */
function* jsonHits(root: unknown, find: string | undefined, where: Record<string, JsonScalar> | undefined): Generator<unknown> {
  const stack: unknown[] = [root];
  const wanted = Object.entries(where ?? {});
  while (stack.length > 0) {
    const node = stack.pop();
    if (typeof node !== "object" || node === null) continue;
    if (!Array.isArray(node)) {
      const o = node as Record<string, unknown>;
      if (wanted.every(([k, want]) => Object.hasOwn(o, k) && o[k] === want) && (find === undefined || Object.hasOwn(o, find))) yield find === undefined ? o : o[find];
    }
    const children = Object.values(node);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
}

/**
 * A page's inline JSON (`json: true`), parsed as a browser's structured-data parser reads it (#267): when strict
 * `JSON.parse` fails, once more with each raw control character inside a string (a template's line break in a
 * description) escaped. Throws when that fails too, so JSON broken in any other way is still `invalid_json`.
 */
export function parseInlineJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    const escaped = escapeControlsInStrings(text);
    if (escaped === text) throw e;
    return JSON.parse(escaped);
  }
}

/** `text` with each control character (U+0000-U+001F) inside a JSON string written as its escape; the rest untouched. */
function escapeControlsInStrings(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (!inString) {
      if (c === '"') inString = true;
      out += c;
    } else if (c === "\\") {
      out += c + (text[i + 1] ?? "");
      i++;
    } else if (c === '"') {
      inString = false;
      out += c;
    } else if (c < " ") out += c === "\n" ? "\\n" : c === "\r" ? "\\r" : c === "\t" ? "\\t" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
    else out += c;
  }
  return out;
}

const JS_NAME = /^[A-Za-z_$][\w$]*$/;

/**
 * The value the first script matching `css` assigns to `name` (`jsAssignments`), or null when none does: a literal or
 * payload in any of them wins over a single value (a `var state = null;` placeholder before the data).
 */
function assigned(scope: Doc | Element, css: string, name: string, path: string): unknown {
  if (!JS_NAME.test(name)) throw new ContractError(`html.fields: jsVar ${JSON.stringify(name)} is not a JavaScript variable name`);
  let single: { value: unknown } | undefined;
  for (const el of all(scope, css)) {
    const text = DomUtils.textContent(el);
    if (!text.includes(name)) continue; // no assignment to name: most of a page's scripts
    const hit = assignmentOf(text, name);
    if (!hit) continue;
    if (!hit.json) throw new Mismatch(path, "invalid_json");
    if (!hit.scalar) return hit.value;
    single ??= { value: hit.value };
  }
  return single ? single.value : null;
}

/** What one script assigns to `name`: its first literal or payload, else its first single value. */
function assignmentOf(script: string, name: string): JsAssignment | undefined {
  const hits = jsAssignments(script).filter((a) => a.name === name);
  return hits.find((a) => !(a.json && a.scalar)) ?? hits[0];
}

export type JsAssignment = { name: string; json: true; value: unknown; scalar?: true } | { name: string; json: false };

/** A `//` comment, or an HTML-like `<!--` one, which a classic script also reads as a comment to the line's end (Annex B). */
const LINE_COMMENT = String.raw`(?:(?://|<!--)[^\n\r\u2028\u2029]*)`;
/** JavaScript's white space (any but a line break: NBSP, a form feed, a BOM too) or a block comment on the value's own line. */
const SAME_LINE = String.raw`(?:[^\S\n\r\u2028\u2029]|/\*(?:[^*\n\r\u2028\u2029]|\*(?!/))*\*/)`;
/** A block comment with a line break in it (U+2028 and U+2029 are line breaks too): JavaScript reads it as that line break. */
const LINES_COMMENT = String.raw`/\*(?:[^*\n\r\u2028\u2029]|\*(?!/))*[\n\r\u2028\u2029](?:[^*]|\*(?!/))*\*/`;
/**
 * White space or a whole comment. A `-->` with only white space and comments before it on its line is one too, to the
 * line's end (Annex B).
 */
const BLANK = String.raw`(?:\s|${LINE_COMMENT}(?![^\n\r\u2028\u2029])|/\*(?:[^*]|\*(?!/))*\*/|(?=-->)(?<=(?:^|[\n\r\u2028\u2029]|${LINES_COMMENT})${SAME_LINE}*)-->[^\n\r\u2028\u2029]*(?![^\n\r\u2028\u2029]))`;
/**
 * What goes on with an expression when the next line starts with it: JavaScript puts no `;` before it. Not `,`, which
 * ends any assignment's value (the next name of a `var` list, or the comma operator), nor `++`/`--`: no line break may
 * come before a postfix one, so that line starts a new statement. Nor `<!--`, a comment, nor a `-->` one at a line's start,
 * which BLANK steps over.
 */
const GOES_ON = String.raw`(?:[*%.?:\[(=>&|^\x60]|<(?!!--)|\+(?!\+)|-(?!-)|/(?![/*])|!=|(?:in|instanceof)(?![\w$]))`;
/**
 * What may follow a value (a literal, a single value, a `JSON.parse(…)` call): the statement ends here, so it is the
 * whole value. A closing bracket ends it too (`(window.a = 5)`). Comments on its line are skipped (a `// …` or
 * `<!-- …` one runs to the line's end).
 */
const END = String.raw`(?=${SAME_LINE}*(?:[;,})\]]|(?:${LINE_COMMENT}?[\n\r\u2028\u2029]|${LINES_COMMENT})(?!${BLANK}*${GOES_ON})|${LINE_COMMENT}?$))`;
const JSON_PARSE = /JSON\s*\.\s*parse\s*\(\s*/y;
const PAYLOAD_END = new RegExp(String.raw`\s*\)` + END, "y");
const LITERAL_END = new RegExp(END, "y");
const SCALAR = new RegExp(String.raw`(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|"(?:[^"\\\n\r]|\\.)*")` + END, "y");

/**
 * What a script assigns with `var|let|const <name> =` or `window.<name> =`, in order, and whether it is JSON (then its
 * value). Three forms are read: a `[…]` or `{…}` literal; a `JSON.parse(…)` of one `'` or `"` string, unescaped as
 * JavaScript and parsed by strict `JSON.parse`, as the page parses it; and a single JSON value (number, string, true,
 * false, null: `scalar`), recorded only when it is JSON. A literal, payload or single value must end the statement (END), else nothing is recorded:
 * `[1].concat(more)` is a computed value.
 * Comments and strings are skipped, between assignments and inside a literal, so a commented-out or quoted assignment
 * is never read. Not a JavaScript parser: an assignment of anything else (`= load()`), a bare or member one (`x =`,
 * `obj.x =`) and a regex literal are not recognised. After a literal that is not JSON, or that the statement goes on after, the scan goes on
 * right after its `=`, so a literal cut wrong hides no later assignment.
 */
export function jsAssignments(script: string): JsAssignment[] {
  const out: JsAssignment[] = [];
  const assignment = /(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=(?![=>])\s*|window\s*\.\s*([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/y;
  let i = 0;
  while (i < script.length) {
    const past = skipped(script, i);
    if (past > i) {
      i = past;
      continue;
    }
    assignment.lastIndex = i;
    const m = /[\w$.]/.test(script[i - 1] ?? "") ? null : assignment.exec(script);
    if (!m) {
      i++;
      continue;
    }
    const at = assignment.lastIndex;
    const name = (m[1] ?? m[2])!;
    if (script[at] !== "[" && script[at] !== "{") {
      JSON_PARSE.lastIndex = at;
      if (JSON_PARSE.test(script)) {
        const q = JSON_PARSE.lastIndex;
        const payload = parsePayload(script, q);
        if (payload) {
          const { text } = payload;
          try {
            if (text === undefined) throw new Error("not a JavaScript string");
            out.push({ name, json: true, value: JSON.parse(text) });
          } catch {
            out.push({ name, json: false });
          }
        }
        i = q; // the main loop's `skipped` steps over the string
        continue;
      }
      SCALAR.lastIndex = at;
      const single = SCALAR.exec(script);
      if (single) {
        try {
          out.push({ name, json: true, value: JSON.parse(single[0]), scalar: true });
        } catch {
          // a string that is JavaScript but no JSON ("\x41"): not recorded
        }
      }
      i = at;
      continue;
    }
    const end = literalEnd(script, at);
    LITERAL_END.lastIndex = end;
    if (!LITERAL_END.test(script)) {
      i = at + 1; // the expression goes on (`[…].concat(…)`): a computed value, not recorded; the rest is still scanned
      continue;
    }
    try {
      out.push({ name, json: true, value: JSON.parse(script.slice(at, end)) });
      i = end;
    } catch {
      out.push({ name, json: false });
      i = at + 1;
    }
  }
  return out;
}

/**
 * The argument of a `JSON.parse(` whose string opens at `q`, when it is one quoted string and the call ends the
 * statement; undefined for anything else. `text` is undefined when the string does not unescape.
 */
function parsePayload(script: string, q: number): { text: string | undefined } | undefined {
  const quote = script[q];
  if (quote !== "'" && quote !== '"') return undefined;
  let close = q + 1;
  while (close < script.length && script[close] !== quote) close += script[close] === "\\" ? 2 : 1;
  if (close >= script.length) return undefined;
  PAYLOAD_END.lastIndex = close + 1;
  return PAYLOAD_END.test(script) ? { text: unescapeJs(script.slice(q + 1, close)) } : undefined;
}

const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v" };

/** A quoted string's body as JavaScript reads it; undefined when JavaScript would refuse it (in strict mode). */
function unescapeJs(body: string): string | undefined {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === "\n" || c === "\r") return undefined;
    if (c !== "\\") {
      out += c;
      continue;
    }
    const e = body[++i];
    if (e === undefined) return undefined;
    if (Object.hasOwn(ESCAPES, e)) out += ESCAPES[e];
    else if (e === "0") {
      if (/\d/.test(body[i + 1] ?? "")) return undefined;
      out += "\0";
    } else if (e >= "1" && e <= "9") return undefined;
    else if (e === "x" || e === "u") {
      const hex = (e === "x" ? /^[0-9A-Fa-f]{2}/ : /^(?:[0-9A-Fa-f]{4}|\{[0-9A-Fa-f]{1,6}\})/).exec(body.slice(i + 1, i + 9))?.[0];
      if (!hex) return undefined;
      const code = parseInt(hex.replace(/[{}]/g, ""), 16);
      if (code > 0x10ffff) return undefined;
      out += String.fromCodePoint(code);
      i += hex.length;
    } else if (e === "\r") {
      if (body[i + 1] === "\n") i++; // a line continuation adds nothing
    } else if (e !== "\n" && e !== "\u2028" && e !== "\u2029") out += e;
  }
  return out;
}

/** The index past a comment or a string that starts at `i` (an unclosed one runs to the end), or `i` when none does. */
function skipped(s: string, i: number): number {
  const c = s[i];
  if (c === "/" && s[i + 1] === "/") {
    const nl = s.indexOf("\n", i);
    return nl === -1 ? s.length : nl;
  }
  if (c === "/" && s[i + 1] === "*") {
    const close = s.indexOf("*/", i + 2);
    return close === -1 ? s.length : close + 2;
  }
  if (c === '"' || c === "'" || c === "`") {
    for (let j = i + 1; j < s.length; j++) {
      if (s[j] === "\\") j++;
      else if (s[j] === c) return j + 1;
    }
    return s.length;
  }
  return i;
}

/** The index past the bracket that closes the literal opening at `at`, comments and strings skipped; the text's end when none does. */
function literalEnd(s: string, at: number): number {
  let depth = 0;
  let i = at;
  while (i < s.length) {
    const past = skipped(s, i);
    if (past > i) {
      i = past;
      continue;
    }
    const c = s[i];
    if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return s.length;
}

/** A content-type header's media type, without its parameters; "" when there is none. */
export const mediaType = (contentType: string | null | undefined) => (contentType ?? "").split(";")[0]!.trim().toLowerCase();

/** Whether a content-type header names HTML: `text/html` or `application/xhtml+xml` (parameters ignored). */
export function isHtmlType(contentType: string | null | undefined): boolean {
  const type = mediaType(contentType);
  return type === "text/html" || type === "application/xhtml+xml";
}

/** Whether `css` parses, as css-select reads it: undefined when it does, else the parser's message. */
export function selectorProblem(css: string): string | undefined {
  try {
    selectOne(css, []);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

/** Whether any element of `html` matches `css` (login.signedOutSelector, SPEC §7). A selector the parser refuses is a ContractError. */
export function htmlMatches(html: string | HtmlPage, css: string): boolean {
  compiled(css, () => selectOne(css, [])); // a refused selector is a ContractError before any shortcut
  const page = typeof html === "string" ? new HtmlPage(html) : html;
  if (cannotMatch(page.text, css)) return false;
  return compiled(css, () => selectOne<Node, Element>(css, page.doc.children)) !== null;
}

/** Tags, ids, classes, `*` and combinators only. */
const PLAIN_SELECTOR = /^[A-Za-z0-9_\-#.\s>+~*,]+$/;

/**
 * Whether no element of the page `text` is parsed from can match `css`, told without parsing it: a plain selector
 * whose every comma-separated alternative names an id or a class the text nowhere spells. Sound because an id or class
 * value is one contiguous run in the raw text, written plainly or with character references, and css-select is
 * case-sensitive (the `i` flag only over-approximates).
 */
function cannotMatch(text: string, css: string): boolean {
  if (!PLAIN_SELECTOR.test(css)) return false;
  return css.split(",").every((alt) => [...alt.matchAll(/[#.](-?[A-Za-z_][\w-]*)/g)].some((m) => !spelled(m[1]!).test(text)));
}

/** `name` as HTML text may write it: each character itself or any character reference; `&fjlig;` is the one that spells two. */
function spelled(name: string): RegExp {
  const unit = (c: string) => `(?:${c}|&#?[a-z0-9]+;?)`;
  let source = "";
  for (let i = 0; i < name.length; i++) {
    if (/^fj/i.test(name.slice(i, i + 2))) {
      source += `(?:${unit(name[i]!)}${unit(name[i + 1]!)}|&fjlig;?)`;
      i++;
    } else source += unit(name[i]!);
  }
  return new RegExp(source, "i");
}

function isScope(css: string): boolean {
  return css.trim() === ":scope";
}

function first(scope: Doc | Element, css: string): Element | null {
  if (isScope(css)) return scope.type === "root" ? null : (scope as Element);
  return compiled(css, () => selectOne<Node, Element>(css, scope.type === "root" ? scope.children : (scope as Element)));
}

function all(scope: Doc | Element, css: string): Element[] {
  if (isScope(css)) return scope.type === "root" ? [] : [scope as Element];
  return compiled(css, () => selectAll<Node, Element>(css, scope.type === "root" ? scope.children : (scope as Element)));
}

/** A selector css-select cannot parse is the Contract's own mistake (a bug), never the site's. */
function compiled<T>(css: string, run: () => T): T {
  try {
    return run();
  } catch (e) {
    if (e instanceof Mismatch) throw e;
    throw new ContractError(`html.fields: the CSS selector ${JSON.stringify(css)} does not parse (${(e as Error).message})`);
  }
}

/** Elements a browser shows on a line (or in a cell) of their own: a space between their texts. */
const BREAKS = new Set([
  "br", "p", "div", "li", "ul", "ol", "dl", "dt", "dd", "tr", "td", "th", "table", "thead", "tbody", "tfoot", "caption",
  "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "header", "footer", "nav", "main", "aside", "blockquote",
  "pre", "figure", "figcaption", "address", "form", "fieldset", "legend", "hr", "details", "summary",
]);
/** Never visible text: a <noscript> holds markup (parse5 parses it as text, as a browser with scripts on does). */
const HIDDEN = new Set(["noscript", "template"]);

/** An element's text: whitespace collapsed, `<br>` and block boundaries a space, scripts, styles and `<noscript>` inside it left out. */
function textOf(el: Element | null): string | null {
  return el ? collapse(segmentsOf(el).join(" ")) : null;
}

/** An element's lines (`lines: true`): its text split at `<br>` and block boundaries, each collapsed, empty ones left out; null without one. */
function linesOf(el: Element | null): string[] | null {
  return el ? segmentsOf(el).map(collapse).filter((line) => line !== "") : null;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** An element's raw text, split at `<br>` and block boundaries; scripts, styles and `<noscript>` left out. */
function segmentsOf(el: Element): string[] {
  const segments = [""];
  const walk = (node: Node) => {
    if (node.type === "text") segments[segments.length - 1] += (node as { data: string }).data;
    else if (node.type === "tag") {
      const tag = (node as Element).name;
      if (HIDDEN.has(tag)) return;
      if (BREAKS.has(tag)) segments.push("");
      for (const child of (node as Element).children) walk(child as Node);
      if (BREAKS.has(tag)) segments.push("");
    }
  };
  for (const child of el.children) walk(child as Node);
  return segments;
}
