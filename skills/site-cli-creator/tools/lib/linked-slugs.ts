// Path segments that are the site's data, told by the links a page's content holds (#120): a list of pages under
// one path (`/kalender/koncert-i-parken`, `/kalender/jazz-i-haven`, …) is a list of records, and each record's
// slug a value. Links in memory only. A menu's links are the site's routes, and so are short names (`/nyheder/indland`)
// and what a front page links to at the root, so they never count; what stays in doubt is a hint (slugHint).
import type { Element } from "domhandler";
import { parseHtml } from "../../starter/skill/cli/src/runtime/html";
import { isChromeElement } from "./html-outline";
import type { OperationShape } from "./operation-shape";
import { safeDecode } from "./shape";

/** Pages linked under one path that make a list. */
const LIST = 3;

/** A title written into a path: three words or more. A route's name seldom has that many. */
const isSlug = (segment: string) => segment.split(/[-_]/).filter(Boolean).length >= 3;

export class LinkedSlugs {
  /** The slugs linked under each path, decoded. Never the site's root: what a front page links to there is its sections. */
  private readonly under = new Map<string, Set<string>>();

  /** The links in an HTML answer's content, resolved against its URL; `inScope` keeps the site's own. */
  addPage(html: string, url: string, inScope: (url: string) => boolean): void {
    let base = url;
    const walk = (el: Element): void => {
      if (el.name === "base" && el.attribs.href) base = URL.parse(el.attribs.href, url)?.href ?? url;
      if (el.name === "a" && el.attribs.href) {
        const to = URL.parse(el.attribs.href, base);
        if (to && inScope(to.href)) this.addLink(to.pathname);
      }
      if (isChromeElement(el.name, (el.attribs.class ?? "").split(/\s+/))) return;
      for (const child of el.children) if (child.type === "tag") walk(child as Element);
    };
    for (const node of parseHtml(html).children) if (node.type === "tag") walk(node as Element);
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

  /** Whether a segment (decoded) is a listed page's, wherever it stands: an API call for that page carries it too. */
  has(segment: string): boolean {
    return [...this.under.values()].some((slugs) => slugs.size >= LIST && slugs.has(segment));
  }
}

/** A hint about page loads and HTML answers whose path may still hold a title's slug, with every place that names it. */
export function slugHint(operations: OperationShape[], files: string[]): string | undefined {
  const suspect = operations.flatMap((op, i) =>
    op.kind === "rest" && (op.navigation || op.html) && op.path.split("/").some((s) => isSlug(safeDecode(s))) ? [`${op.operation} (${files[i]})`] : [],
  );
  if (suspect.length === 0) return undefined;
  return `A path segment may be a title's slug, which is a value: ${suspect.join(", ")}. If it is, rename it to :id before committing, in four places: the shape file's operation and path, the shape file's name (id), and in index.json the entry's operation, path and file and every pages list that holds it.`;
}
