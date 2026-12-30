// Path segments that are the site's data, told by the links a page's content holds (#120): a list of pages under
// one path (`/kalender/koncert-i-parken`, `/kalender/jazz-i-haven`, …) is a list of records, and each record's
// slug a value. Links in memory only. A menu's links are the site's routes, and so are short names (`/nyheder/indland`)
// and what a front page links to at the root, so they never count; what stays in doubt is a hint (slugHint).
import type { AnyNode, Element } from "domhandler";
import { parseHtml, parseInlineJson } from "../../starter/skill/cli/src/runtime/html";
import { isChromeElement, isMenuElement } from "./html-outline";
import type { OperationShape } from "./operation-shape";
import { collectStrings, isNextData, mapSegments, safeDecode } from "./shape";

/** Pages linked under one path that make a list. */
const LIST = 3;

/** Elements that hold content: inside them a header or a footer is an item's own. */
const CONTENT = new Set(["main", "article", "li"]);

/** A title written into a path: three words or more. A route's name seldom has that many. */
const isSlug = (segment: string) => segment.split(/[-_]/).filter(Boolean).length >= 3;

export class LinkedSlugs {
  /** The slugs linked under each path, decoded. Never the site's root: what a front page links to there is its sections. */
  private readonly under = new Map<string, Set<string>>();

  /** The links in an HTML answer's content, resolved against its URL; `inScope` keeps the site's own. */
  addPage(html: string, url: string, inScope: (url: string) => boolean): void {
    let base = url;
    // A stack, not recursion: a page may be nested thousands deep.
    const stack = elements(parseHtml(html).children, false);
    for (let at = stack.pop(); at; at = stack.pop()) {
      const { el, inContent } = at;
      const classes = (el.attribs.class ?? "").split(/\s+/);
      if (inContent ? isMenuElement(el.name, classes) : isChromeElement(el.name, classes)) continue;
      const to = el.attribs.href ? URL.parse(el.attribs.href, base) : null;
      if (el.name === "base" && to) base = to.href;
      if (el.name === "a" && to && inScope(to.href)) this.addLink(to.pathname);
      stack.push(...elements(el.children, inContent || CONTENT.has(el.name)));
    }
  }

  private addLink(pathname: string): void {
    const [first, ...rest] = pathname.split("/").filter(Boolean);
    let parent = first;
    for (const raw of rest) {
      const slug = safeDecode(raw);
      if (isSlug(slug)) this.under.set(parent!, (this.under.get(parent!) ?? new Set()).add(slug));
      parent += `/${raw}`;
    }
  }

  /** Whether a segment (decoded) is the slug of a listed page. */
  has(segment: string): boolean {
    return [...this.under.values()].some((slugs) => slugs.size >= LIST && slugs.has(segment));
  }
}

/** A `<script>` element's attributes and text: inline JSON never holds `</script>`. */
const SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const JSON_TYPE = /\btype\s*=\s*["']?[^"'\s>]*json/i;
/** A dynamic segment of a Next.js page's route, whether it is a catch-all, and its name: `[urlname]`, `[...slug]`, `[[...slug]]`. */
const DYNAMIC = /^\[(\[)?(\.{3})?([^\]]+)\]{1,2}$/;

/**
 * Path segments the site's data names (#251), from the inline JSON of its HTML answers (`<script type="application/json">`,
 * `application/ld+json`, Next.js's `__NEXT_DATA__`). Strings in memory only.
 * - A Next.js page names its route (`__NEXT_DATA__.page`, `/[urlname]/events`): each dynamic segment's value
 *   (`query.urlname`, or the page's own path matched against the route when `query` is empty, as for a page Next.js
 *   built statically) is a value in every path, and each word of the route (`events`), like a locale, never is. A
 *   catch-all that is the whole route (a headless CMS's `/[[...slug]]`) holds the site's routes as much as its
 *   records: its values are words.
 * - A segment of the start URL (--url) is a value in a page's path (a page load, `pages`, startPath, a Next.js data path)
 *   when inline JSON holds it as a whole string, unless a route names it as a word: the user typed it, and the site's
 *   data holds it. Not in an API call's path, where the same word is as often the API's fixed route (`/events/today`
 *   with `{"section":"events"}` and `/api/events`). Any other string redacts nothing, so a route's word the page's
 *   state holds (a tab, a namespace) stays unless it is in the start URL.
 */
export class PageData {
  private readonly strings = new Set<string>();
  private readonly routeValues = new Set<string>();
  private readonly routeWords = new Set<string>();

  /** `start`: the start URL's path segments, decoded. */
  constructor(private readonly start: ReadonlySet<string>) {}

  /** `url`: the HTML answer's own URL. */
  addPage(html: string, url: string): void {
    for (const [, attrs, text] of html.matchAll(SCRIPT)) {
      if (!JSON_TYPE.test(attrs!)) continue;
      let data: unknown;
      try {
        data = parseInlineJson(text!);
      } catch {
        continue;
      }
      collectStrings(data, (s) => this.strings.add(s));
      this.addRoute(data, new URL(url).pathname);
    }
  }

  /** `__NEXT_DATA__`'s route: its values and its words. `pathname`: the page's own path. */
  private addRoute(data: unknown, pathname: string): void {
    const { page, query, locale, locales, defaultLocale } = (data ?? {}) as Record<string, unknown>;
    if (typeof page !== "string" || typeof query !== "object" || query === null) return;
    const localeWords = [locale, defaultLocale, locales].flat().filter((w): w is string => typeof w === "string");
    for (const word of localeWords) this.routeWords.add(word);
    const route = page.split("/").filter(Boolean);
    const path = pathname.split("/").filter(Boolean).map(safeDecode);
    if (localeWords.includes(path[0]!)) path.shift();
    const matched = matchRoute(route, path);
    const wholeCatchAll = route.length === 1 && !!DYNAMIC.exec(route[0]!)?.[2];
    for (const segment of route) {
      const name = DYNAMIC.exec(segment)?.[3];
      if (!name) this.routeWords.add(segment);
      else for (const v of [(query as Record<string, unknown>)[name], matched?.[name]].flat()) if (typeof v === "string") (wholeCatchAll ? this.routeWords : this.routeValues).add(v);
    }
  }

  /** Whether a path segment (decoded) is one the site's data names; `page`: in a page's path, where the start URL's count too. */
  has(segment: string, page: boolean): boolean {
    return this.routeValues.has(segment) || (page && this.start.has(segment) && this.strings.has(segment) && !this.routeWords.has(segment));
  }
}

/** A path's segments by the name of the route's dynamic segment they fill, or undefined when the path is not the route's. */
function matchRoute(route: string[], path: string[]): Record<string, string | string[]> | undefined {
  const values: Record<string, string | string[]> = {};
  for (const [i, segment] of route.entries()) {
    const [, optional, catchAll, name] = DYNAMIC.exec(segment) ?? [];
    if (catchAll) {
      if (!optional && i >= path.length) return undefined;
      values[name!] = path.slice(i);
      return values;
    }
    if (i >= path.length || (!name && path[i] !== segment)) return undefined;
    if (name) values[name] = path[i]!;
  }
  return route.length === path.length ? values : undefined;
}

/** Child elements as the walk takes them off its stack: the first one last. */
function elements(nodes: AnyNode[], inContent: boolean): { el: Element; inContent: boolean }[] {
  return nodes.flatMap((n) => (n.type === "tag" ? [{ el: n as Element, inContent }] : [])).reverse();
}

/**
 * A hint about the Operations whose path may still hold a title's slug, with every place that names it: page loads
 * and HTML answers with a segment of three words, and any call that carries a listed page's slug. A call's path is
 * never redacted by it: `POST /api/opsig-dit-abonnement` may be a method named like a linked help page.
 */
export function slugHint(operations: OperationShape[], files: string[], listed: (segment: string) => boolean): string | undefined {
  const suspect = operations.flatMap((op, i) => {
    // A Next.js data path is its page's: judged as a page, its last segment without `.json` (mapSegments).
    const page = op.navigation || op.html || isNextData(op.path);
    const holds = op.kind === "rest" && mapSegments(op.path, (s) => (listed(safeDecode(s)) || (page && isSlug(safeDecode(s))) ? ":" : s)) !== op.path;
    return holds ? [`${op.operation} (${files[i]})`] : [];
  });
  if (suspect.length === 0) return undefined;
  return `A path segment may be a title's slug, which is a value: ${suspect.join(", ")}. If it is (a route or an API method named in words is not), rename it to :id before committing: the shape file's operation and path, the shape file's name (id there), and in index.json the entry's operation, path and file, every pages that holds it, startPath, wrote and allowRead. grep -r for the segment in captures/ must then find nothing.`;
}
