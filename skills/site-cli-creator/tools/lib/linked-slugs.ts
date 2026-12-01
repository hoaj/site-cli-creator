// Path segments that are the site's data, told by the links a page's content holds (#120): a list of pages under
// one path (`/kalender/koncert-i-parken`, `/kalender/jazz-i-haven`, …) is a list of records, and each record's
// slug a value. Links in memory only. A menu's links are the site's routes, and so are short names (`/nyheder/indland`)
// and what a front page links to at the root, so they never count; what stays in doubt is a hint (slugHint).
import type { AnyNode, Element } from "domhandler";
import { parseHtml } from "../../starter/skill/cli/src/runtime/html";
import { isChromeElement, isMenuElement } from "./html-outline";
import type { OperationShape } from "./operation-shape";
import { safeDecode } from "./shape";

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
    const page = op.navigation || op.html;
    const holds = op.kind === "rest" && op.path.split("/").map(safeDecode).some((s) => listed(s) || (page && isSlug(s)));
    return holds ? [`${op.operation} (${files[i]})`] : [];
  });
  if (suspect.length === 0) return undefined;
  return `A path segment may be a title's slug, which is a value: ${suspect.join(", ")}. If it is (a route or an API method named in words is not), rename it to :id before committing: the shape file's operation and path, the shape file's name (id there), and in index.json the entry's operation, path and file, every pages that holds it, startPath and wrote. grep -r for the segment in captures/ must then find nothing.`;
}
