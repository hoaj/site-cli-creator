// HTML Operations (#102): a page (or an HTML fragment, or HTML inside JSON) whose values the Contract
// picks with CSS selectors, then parses with Zod like any other response.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as DomUtils from "domutils";
import * as parse5 from "parse5";
import { z } from "zod";
import { buildRequest, decodeBody } from "../src/runtime/call";
import { extractHtml, fastScriptJson, htmlMatches, HtmlPage, type HtmlFields } from "../src/runtime/html";
import { ContractError } from "../src/runtime/envelope";
import { defineOperation } from "../src/runtime/operation";
import { client, failure, fakeFetch, html as htmlResponse, makeDeps, makeSite, tempHome } from "./helpers";

let home: ReturnType<typeof tempHome>;
beforeEach(() => (home = tempHome()));
afterEach(() => home.cleanup());

// Sloppy server-rendered HTML, as a CGI script writes it: no </li>, no </p>, a <br> between words.
const PAGE = `<!doctype html><html><head><title>Planted Title Value</title>
<script type="application/ld+json">{"@type":"Event","name":"Planted Json Name"}</script></head>
<body><h1 class="heading">Kalender</h1>
<ul class="events">
  <li class="event" data-id="ev-101"><h2 class="title">Koncert <i>i</i> parken</h2><time datetime="2026-12-01">1. dec</time><a href="/event/101">Læs</a><span class="tag">musik</span><span class="tag">gratis</span>
  <li class="event" data-id="ev-102"><h2 class="title">Foredrag</h2><p class="where">Biblioteket<br>Sal 2<p class="extra">x
</ul>
<ul class="empty-list"></ul>
</body></html>`;

describe("extractHtml", () => {
  test("text, attributes, all matches, lists in a container, the item itself, and implicit closes", () => {
    const result = extractHtml(PAGE, {
      heading: "h1.heading",
      missing: ".nowhere",
      events: {
        each: "li.event",
        in: "ul.events",
        fields: {
          id: { css: ":scope", attr: "data-id" },
          title: "h2.title",
          date: { css: "time", attr: "datetime" },
          url: { css: "a", attr: "href" },
          noAttr: { css: "a", attr: "title" },
          tags: { css: ".tag", all: true },
          where: "p.where",
        },
      },
      ld: { css: 'script[type="application/ld+json"]', json: true },
    });
    expect(result).toEqual({
      ok: true,
      value: {
        heading: "Kalender",
        missing: null,
        events: [
          { id: "ev-101", title: "Koncert i parken", date: "2026-12-01", url: "/event/101", noAttr: null, tags: ["musik", "gratis"], where: null },
          // The second <li> is not inside the first, and <p class="where"> ends at the next <p>.
          { id: "ev-102", title: "Foredrag", date: null, url: null, noAttr: null, tags: [], where: "Biblioteket Sal 2" },
        ],
        ld: { "@type": "Event", name: "Planted Json Name" },
      },
    });
  });

  test("the page is parsed as a browser builds it: an open <p> ends at the next <li>, a fragment's <tr> stays a row", () => {
    const page = `<ul class="n"><li class="i"><h3>A</h3><p class="when">x<li class="i"><h3>B</h3><p class="when">y</ul>`;
    expect(extractHtml(page, { items: { each: "li.i", in: "ul.n", fields: { t: "h3", when: "p.when" } } })).toEqual({
      ok: true,
      value: { items: [{ t: "A", when: "x" }, { t: "B", when: "y" }] },
    });
    // An HTML fragment (the HTML inside a JSON answer) is parsed as a fragment, so table rows survive.
    expect(extractHtml(`<tr class="r"><td>1<td>2<tr class="r"><td>3`, { rows: { each: "tr.r", fields: { cells: { css: "td", all: true } } } })).toEqual({
      ok: true,
      value: { rows: [{ cells: ["1", "2"] }, { cells: ["3"] }] },
    });
  });

  test("text leaves out <noscript> markup, and <template> content is never matched, as in a browser (review)", () => {
    const page = `<!doctype html><html><body><template><ul class="events"><li class="event"><h3 class="title"></h3></ul></template>
<ul class="events"><li class="event"><div class="media"><noscript><img src="/a.jpg" alt="x"></noscript><h3 class="title">Real</h3></div></ul></body></html>`;
    expect(extractHtml(page, { events: { each: "li.event", in: "ul.events", fields: { title: "h3.title", media: "div.media" } } })).toEqual({
      ok: true,
      value: { events: [{ title: "Real", media: "Real" }] },
    });
  });

  test("block elements are a space between texts, as a browser shows them (review 2)", () => {
    const page = "<div class='card'><article><span>A</span></article><section>B</section><ul><li>C</li></ul><table><tr><td>D</td></tr></table></div>";
    expect(extractHtml(page, { t: "div.card" })).toEqual({ ok: true, value: { t: "A B C D" } });
  });

  test("lines: true reads the first match's visual lines, split at <br> and block boundaries (#124)", () => {
    // A source newline inside a line is a space, nested inline elements stay on their line, empty lines are left out.
    const page = `<div class="block"><h3>Group</h3><p><strong>Heading</strong><br>Name   one<br><br><a href="/a">Name
two</a> and <a href="/b"><em>Name</em> three</a><br>Name four<br></p></div><div class="block"><p>Other</p></div>`;
    expect(
      extractHtml(page, {
        p: { css: "div.block p", lines: true },
        block: { css: "div.block", lines: true },
        missing: { css: ".nowhere", lines: true },
        items: { each: "div.block", fields: { lines: { css: ":scope", lines: true } } },
      }),
    ).toEqual({
      ok: true,
      value: {
        p: ["Heading", "Name one", "Name two and Name three", "Name four"],
        block: ["Group", "Heading", "Name one", "Name two and Name three", "Name four"],
        missing: null,
        items: [{ lines: ["Group", "Heading", "Name one", "Name two and Name three", "Name four"] }, { lines: ["Other"] }],
      },
    });
    // lines reads the first match's text: with attr, all or json it is a type error, not a silent choice.
    // @ts-expect-error
    extractHtml(page, { x: { css: "p", lines: true, all: true } });
    // @ts-expect-error
    extractHtml(page, { x: { css: "a", lines: true, attr: "href" } });
  });

  test("lines: true is null when nothing matches, as text is, and [] when the element is there with no lines (#165)", () => {
    const page = `<p class="streets"></p><p class="breaks"><br> <br></p>`;
    expect(
      extractHtml(page, {
        gone: { css: "p.moved", lines: true },
        empty: { css: "p.streets", lines: true },
        breaks: { css: "p.breaks", lines: true },
        inItem: { each: "p", fields: { gone: { css: "span", lines: true } } },
      }),
    ).toEqual({ ok: true, value: { gone: null, empty: [], breaks: [], inItem: [{ gone: null }, { gone: null }] } });
  });

  test("an empty list in a container that is there is an empty list, not Drift", () => {
    expect(extractHtml(PAGE, { items: { each: "li", in: "ul.empty-list", fields: { t: "a" } } })).toEqual({ ok: true, value: { items: [] } });
  });

  test("a container that is gone is Drift at the list's path, not an empty list", () => {
    expect(extractHtml(PAGE, { events: { each: "li", in: "ol.events", fields: { t: "h2" } } })).toEqual({ ok: false, path: "events", code: "no_match" });
    const nested = extractHtml(PAGE, { events: { each: "li.event", fields: { parts: { each: "b", in: "div.parts", fields: { t: ":scope" } } } } });
    expect(nested).toEqual({ ok: false, path: "events[].parts", code: "no_match" });
  });

  test("inline JSON that no longer parses is Drift; a selector the parser refuses is a Contract bug", () => {
    expect(extractHtml("<script id='s'>{not json</script>", { s: { css: "#s", json: true } })).toEqual({ ok: false, path: "s", code: "invalid_json" });
    expect(() => extractHtml(PAGE, { bad: "li[" })).toThrow(/selector/);
  });

  test("a list with `empty` is [] only when the site's no-results element is there; items that left the container are Drift (#268)", () => {
    const items = { each: "div.item", in: "div.product-list", empty: "div.no-results", fields: { t: ":scope" } };
    const page = (body: string) => `<!doctype html><html><body>${body}</body></html>`;
    // Found items read as always, whether or not a no-results element is there too.
    expect(extractHtml(page(`<div class="product-list"><div class="item">a</div><div class="item">b</div></div>`), { items })).toEqual({ ok: true, value: { items: [{ t: "a" }, { t: "b" }] } });
    // The site swaps the list for a no-results box: an empty result, though the container is gone.
    expect(extractHtml(page(`<div class="no-results">Ingen resultater</div>`), { items })).toEqual({ ok: true, value: { items: [] } });
    // A stray </div> closes the container early, so the items are its siblings: Drift, not a silently empty list.
    const stray = page(`<div class="product-list"><div class="filters"></div></div><div class="item">a</div><div class="item">b</div>`);
    expect(extractHtml(stray, { items })).toEqual({ ok: false, path: "items", code: "no_match" });
    // An `empty` element beside found items is no no-results element (one the page always has, shown or hidden): Drift,
    // so `check` on a page with results catches it, and a gone container never reads as an empty list through it (review).
    const always = page(`<div class="product-list"><div class="item">a</div></div><div class="no-results" hidden>Ingen</div>`);
    expect(extractHtml(always, { items })).toEqual({ ok: false, path: "items", code: "no_match" });
    // Neither items nor the no-results element: Drift, in a nested list too (looked for inside the item).
    expect(extractHtml(page(`<div class="product-list"></div>`), { items })).toEqual({ ok: false, path: "items", code: "no_match" });
    const nested = { cards: { each: "li", fields: { tags: { each: "b", in: "p.tags", empty: "p.no-tags", fields: { t: ":scope" } } } } };
    expect(extractHtml(`<ul><li><p class="tags"><b>x</b></p></li><li><p class="no-tags">-</p></li></ul>`, nested)).toEqual({
      ok: true,
      value: { cards: [{ tags: [{ t: "x" }] }, { tags: [] }] },
    });
    expect(extractHtml(`<ul><li><p class="tags"></p></li></ul>`, nested)).toEqual({ ok: false, path: "cards[].tags", code: "no_match" });
  });

  test("a declarative shadow root's content is read in place, as a browser renders it; a plain <template> stays inert (#255)", () => {
    const page = `<!doctype html><html><body><div id="app"><template shadowrootmode="open"><h1 class="title">Planted Title</h1>
<div class="inner"><template shadowrootmode="closed"><p class="price">Planted Price</p></template></div></template><span class="light">Light</span></div>
<template><h1 class="title">Inert</h1></template><div><template shadowrootmode="nope"><p class="price">Inert</p></template></div></body></html>`;
    expect(extractHtml(page, { title: "h1.title", price: { css: "p.price", all: true }, light: "#app span.light", app: "#app" })).toEqual({
      ok: true,
      value: { title: "Planted Title", price: ["Planted Price"], light: "Light", app: "Planted Title Planted Price Light" },
    });
  });

  test("JSON-LD with a raw line break or tab inside a string reads as a browser's structured-data parser reads it (#267)", () => {
    const page = `<!doctype html><html><body><script type="application/ld+json">{"@type":"Product","description":"line one
line two\tand\r\nthree","name":"a \\"quoted\\" word"}</script></body></html>`;
    expect(extractHtml(page, { ld: { css: 'script[type="application/ld+json"]', json: true } })).toEqual({
      ok: true,
      // The HTML parser makes \r\n a \n first, as a browser does.
      value: { ld: { "@type": "Product", description: "line one\nline two\tand\nthree", name: 'a "quoted" word' } },
    });
    // The fast path for script#<id> reads it too; JSON broken in any other way is still Drift.
    expect(extractHtml(`<script id="__NEXT_DATA__" type="application/json">{"a":"x\ny"}</script>`, { d: { css: "script#__NEXT_DATA__", json: true } })).toEqual({ ok: true, value: { d: { a: "x\ny" } } });
    expect(extractHtml(`<script id="s">{"a":"x\ny",}</script>`, { s: { css: "#s", json: true } })).toEqual({ ok: false, path: "s", code: "invalid_json" });
    // A CR in the page is a \n to parse5, as to a browser: the fast path reads it the same, CRLF or a lone CR (review).
    for (const nl of ["\r\n", "\r"]) {
      const crPage = `<script id="__NEXT_DATA__" type="application/json">{"a":"x${nl}y"}</script>`;
      expect(extractHtml(crPage, { d: { css: "script#__NEXT_DATA__", json: true } })).toEqual({ ok: true, value: { d: { a: "x\ny" } } });
      expect(fastScriptJson(crPage, { d: { css: "script#__NEXT_DATA__", json: true } })).toEqual({ d: { a: "x\ny" } });
    }
    // A line break between tokens was always valid JSON; it stays as it was.
    expect(extractHtml(`<script id="s">{\n"a":\n1}</script>`, { s: { css: "#s", json: true } })).toEqual({ ok: true, value: { s: { a: 1 } } });
  });
});

describe("{ css: \"script#<id>\", json: true } without parse5 (#238)", () => {
  const FIELDS = { data: { css: "script#__NEXT_DATA__", json: true } };
  const DATA = `{"props":{"pageProps":{"title":"Planted Title","items":[1,2]}},"page":"/x"}`;
  const ICON = `<svg viewBox="0 0 8 8"><g><path d="M0 0h8"/><circle r="1"></circle></g><style>.a{fill:red}</style></svg>`;
  /** parse5's answer: a text field in the Operation keeps it off the fast path. */
  const viaParse5 = (page: string) => {
    const out = extractHtml(page, { ...FIELDS, off: "p" });
    if (out.ok) delete out.value.off;
    return out;
  };
  const page = (body: string) =>
    `<!DOCTYPE html><html lang="da"><head><meta charset="utf-8"><title>Planted &amp; Title</title><style>a>b{}</style>` +
    `<script src="/a.js" defer=""></script><script>window.x = "</div>";</script></head><body><div id="__next">${ICON}<p>x</div>${body}</body></html>`;

  // Pages the fast path reads: the same value as parse5, without it.
  const handled: Record<string, string> = {
    "id then type": page(`<script id="__NEXT_DATA__" type="application/json">${DATA}</script>`),
    "type first, more attributes": page(`<script type="application/json" crossorigin nonce=abc id="__NEXT_DATA__">${DATA}</script>`),
    "unquoted id": page(`<script id=__NEXT_DATA__ type=application/json>${DATA}</script>`),
    "single quotes, upper-case tag and end tag": page(`<SCRIPT Type='application/json' ID='__NEXT_DATA__'>${DATA}</SCRIPT >`),
    "> inside a quoted attribute": page(`<script data-x="a>b" id="__NEXT_DATA__" data-y='<script id="__NEXT_DATA__">'>${DATA}</script>`),
    "CRLF and tabs in the JSON": page(`<script id="__NEXT_DATA__">\r\n\t${DATA.replace(",", ",\r\n")}\r\n</script>`),
    "a fragment, no document": `<div><script id="__NEXT_DATA__" type="application/json">${DATA}</script></div>`,
    "look-alikes in a comment, a script, a textarea, a title, an attribute and a noscript": page(
      `<!-- <script id="__NEXT_DATA__">{"decoy":1}</script> --><!----><!--->` +
        `<script>var s = '<script id="__NEXT_DATA__">{"decoy":2}<\\/script>';</script>` +
        `<textarea><script id="__NEXT_DATA__">{"decoy":3}</script></textarea><title><script id="__NEXT_DATA__">{"decoy":4}</script></title>` +
        `<div title='<script id="__NEXT_DATA__">{"decoy":5}</script>'></div><noscript><script id="__NEXT_DATA__">{"decoy":6}</script></noscript>` +
        `<script id="__NEXT_DATA__">${DATA}</script>`,
    ),
    "another element with the id first": page(`<div id="__NEXT_DATA__">{"decoy":1}</div><script id="__NEXT_DATA__">${DATA}</script>`),
    "inside a table": page(`<table><tr><td>a</td></tr><script id="__NEXT_DATA__">${DATA}</script></table>`),
  };
  for (const [name, html] of Object.entries(handled)) {
    test(`read without parse5, as parse5 reads it: ${name}`, () => {
      const expected = viaParse5(html);
      expect(expected).toEqual({ ok: true, value: { data: JSON.parse(DATA) } });
      expect(fastScriptJson(html, FIELDS)).toEqual(expected.ok ? expected.value : {});
      expect(extractHtml(html, FIELDS)).toEqual(expected);
    });
  }

  // Pages it is not sure of: parse5 reads them, so the answer stays parse5's.
  const unsure: Record<string, string> = {
    "no such script": page(`<script id="other">${DATA}</script>`),
    "another case of the id": page(`<script id="__next_data__">${DATA}</script>`),
    "invalid JSON": page(`<script id="__NEXT_DATA__">{"a":</script>`),
    "empty": page(`<script id="__NEXT_DATA__"></script>`),
    "two of them": page(`<script id="__NEXT_DATA__">{"first":1}</script><script id="__NEXT_DATA__">${DATA}</script>`),
    "an id written with a character reference": page(`<script id="&#95;_NEXT_DATA__">{"first":1}</script><script id="__NEXT_DATA__">${DATA}</script>`),
    "in a template": page(`<template><script id="__NEXT_DATA__">{"t":1}</script></template><script id="__NEXT_DATA__">${DATA}</script>`),
    "in an svg": page(`<svg><script id="__NEXT_DATA__">{"svg":1}</script></svg>`),
    "after an svg that HTML breaks out of": page(`<svg><div></div><script id="__NEXT_DATA__">${DATA}</script>`),
    "after a select": page(`<select><style><script id="__NEXT_DATA__">{"s":1}</script></style></select><script id="__NEXT_DATA__">${DATA}</script>`),
    "a script holding <!--": page(`<script><!-- <script></script> --></script><script id="__NEXT_DATA__">${DATA}</script>`),
    "no end tag": page(`<script id="__NEXT_DATA__">${DATA}`),
    "an unclosed comment": `<!-- <script id="__NEXT_DATA__">${DATA}</script>`,
    "a NUL in a string": page(`<script id="__NEXT_DATA__">{"a":"x\u0000y"}</script>`),
    // parse5 reads a fragment in a <template>'s context: a top-level <col> leaves it in "in column group", which drops the script.
    "a fragment that starts with a <col>": `<col><script id="__NEXT_DATA__">${DATA}</script>`,
  };
  for (const [name, html] of Object.entries(unsure)) {
    test(`left to parse5: ${name}`, () => {
      expect(fastScriptJson(html, FIELDS)).toBeUndefined();
      expect(extractHtml(html, FIELDS)).toEqual(viaParse5(html));
    });
  }

  test("only an Operation whose every field is exactly { css: \"script#<id>\", json: true }", () => {
    const html = handled["id then type"]!;
    expect(fastScriptJson(html, { a: FIELDS.data, b: { css: "script#__NEXT_DATA__", json: true } })).toEqual({ a: JSON.parse(DATA), b: JSON.parse(DATA) });
    for (const fields of [
      { data: { css: "script#__NEXT_DATA__", json: true, all: true } },
      { data: { css: "script#__NEXT_DATA__", json: true, attr: "id" } },
      { data: { css: "#__NEXT_DATA__", json: true } },
      { data: { css: "body script#__NEXT_DATA__", json: true } },
      { data: { css: "script#a\\.b", json: true } },
      { data: FIELDS.data, title: "title" },
      {},
    ] as HtmlFields[]) {
      expect(fastScriptJson(html, fields), JSON.stringify(fields)).toBeUndefined();
    }
  });

  test("a jsVar in script#<id> is read without parse5, as parse5 reads it (#295)", () => {
    const html = page(`<script>window.total = 1</script><script id="cfg">var other = 1; window.total = 83; let items = [{"a":1}];</script><script id="__NEXT_DATA__" type="application/json">${DATA}</script>`);
    const fields: HtmlFields = {
      total: { css: "script#cfg", jsVar: "total" },
      items: { css: "script#cfg", jsVar: "items" },
      gone: { css: "script#cfg", jsVar: "missing" },
      data: FIELDS.data,
    };
    const viaTree = extractHtml(html, { ...fields, off: "p" });
    if (viaTree.ok) delete viaTree.value.off;
    const fast = fastScriptJson(html, fields);
    expect(fast).toBeDefined();
    expect(viaTree).toEqual({ ok: true, value: fast! });
    const spies = [spyOn(parse5, "parse"), spyOn(parse5, "parseFragment")];
    try {
      expect(extractHtml(html, fields)).toEqual(viaTree);
      for (const spy of spies) expect(spy).toHaveBeenCalledTimes(0);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("a jsVar left to parse5: a literal that is no JSON, a name that is no identifier, a field with another option (#295)", () => {
    const notJson = page(`<script id="cfg">let items = [{a: 1}]</script>`);
    const fields: HtmlFields = { items: { css: "script#cfg", jsVar: "items" } };
    expect(fastScriptJson(notJson, fields)).toBeUndefined();
    expect(extractHtml(notJson, fields)).toEqual({ ok: false, path: "items", code: "invalid_json" });
    const bad: HtmlFields = { v: { css: "script#cfg", jsVar: "not-a-name" } };
    expect(fastScriptJson(notJson, bad)).toBeUndefined();
    expect(() => extractHtml(notJson, bad)).toThrow(/jsVar/);
  });
});

describe("an HTML answer is parsed at most once (#295)", () => {
  const doc = (body: string) => `<!doctype html><html><body>${body}</body></html>`;
  const parses = (run: () => void) => {
    const spies = [spyOn(parse5, "parse"), spyOn(parse5, "parseFragment")];
    try {
      run();
      return spies[0]!.mock.calls.length + spies[1]!.mock.calls.length;
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  };

  test("htmlMatches and extractHtml share one HtmlPage's tree", () => {
    const page = new HtmlPage(doc('<h1>Planted</h1>'));
    expect(
      parses(() => {
        expect(htmlMatches(page, 'form[action="/login"]')).toBe(false);
        expect(extractHtml(page, { t: "h1" })).toEqual({ ok: true, value: { t: "Planted" } });
      }),
    ).toBe(1);
    DomUtils.removeElement(DomUtils.findOne((el) => el.name === "h1", page.doc.children, true)!);
    expect(extractHtml(page, { t: "h1" })).toEqual({ ok: true, value: { t: null } });
  });

  test("htmlMatches skips the parse when a plain selector names an id or class the page's text lacks, however it is written", () => {
    const plain = doc("<p>x</p><div>y</div>");
    expect(
      parses(() => {
        expect(htmlMatches(plain, "div.sign-in-wall")).toBe(false);
        expect(htmlMatches(plain, "div.no-a, #no-b")).toBe(false);
      }),
    ).toBe(0);
    for (const [body, css] of [
      ['<div class="sign&#45;in&#x2D;wall">', "div.sign-in-wall"],
      ['<div class="a&lowbar;b">', ".a_b"],
      ['<div class="&fjlig;x">', ".fjx"],
      ['<div id="&#102;oo">', "#foo"],
    ] as const) {
      expect(htmlMatches(doc(body), css), css).toBe(true);
    }
    expect(htmlMatches(plain, "div.absent, p")).toBe(true);
    for (const css of ["div[data-wall]", "form:has(.x)"]) expect(parses(() => htmlMatches(plain, css)), css).toBe(1);
    expect(() => htmlMatches(plain, ".zz-absent,")).toThrow(ContractError);
  });
});

describe("jsVar: the JSON literal an inline script assigns to a variable (#112)", () => {
  const wrap = (...scripts: string[]) => `<!doctype html><html><body>${scripts.map((s) => `<script>${s}</script>`).join("")}</body></html>`;
  const events = { css: "script", jsVar: "recurringEvents" } as const;
  const read = (page: string, field: { css: string; jsVar: string } = events) => extractHtml(page, { v: field });

  test("reads the literal among other code, string-aware, from let/const/var and window.<name>", () => {
    const page = `<!doctype html><html><body><script src="/x.js"></script><script>const locale = "da"; var recurringEventsOld = 1; let recurringEvents = [{"title":"Koncert [udsolgt]","note":"a \\"quoted\\" }","start":"2026-12-01"}]; function f(){ return "]"; }</script><script>window.state = {"page":{"n":2}};</script></body></html>`;
    expect(extractHtml(page, { events, state: { css: "script", jsVar: "state" } })).toEqual({
      ok: true,
      value: { events: [{ title: "Koncert [udsolgt]", note: 'a "quoted" }', start: "2026-12-01" }], state: { page: { n: 2 } } },
    });
    expect(read(wrap("var recurringEvents=[1]"))).toEqual({ ok: true, value: { v: [1] } });
    expect(read(wrap('const recurringEvents = {\n  "a": [1, {"b": null}]\n};'))).toEqual({ ok: true, value: { v: { a: [1, { b: null }] } } });
  });

  test("an assignment in a comment or a string is never read, and a literal that is not JSON hides no later one", () => {
    for (const before of [
      "// let recurringEvents = [];\n",
      "/* window.recurringEvents = {} */",
      "const s = 'var recurringEvents = [2]';",
      'const s = "let recurringEvents = [2]";',
      "const s = `var recurringEvents = [2]`;",
      "var a = {q: 'x\"y'};",
    ]) {
      expect(read(wrap(`${before} let recurringEvents = [1];`)), before).toEqual({ ok: true, value: { v: [1] } });
    }
  });

  test("the first script that assigns it wins; css narrows which scripts are read", () => {
    const page = `<!doctype html><html><body><script id="first">var x = [1]</script><script id="second">var x = [2]</script></body></html>`;
    expect(read(page, { css: "script", jsVar: "x" })).toEqual({ ok: true, value: { v: [1] } });
    expect(read(page, { css: "script#second", jsVar: "x" })).toEqual({ ok: true, value: { v: [2] } });
    // Two functions in one script: the first assignment, which the Capture marks (jsVarsRepeated) so a draft narrows it.
    expect(read(wrap('function a(){ const data = {"a":1} } function b(){ const data = {"b":2} }'), { css: "script", jsVar: "data" })).toEqual({ ok: true, value: { v: { a: 1 } } });
  });

  test("a variable no script assigns a literal to is null, never a throw", () => {
    for (const script of [
      "var other = [1]",
      "if (recurringEvents == [1]) {}",
      "myrecurringEvents = [1]",
      "var myrecurringEvents = [1]",
      "obj.recurringEvents = [1]",
      "recurringEvents = [1]",
      "var recurringEvents = load();",
    ]) {
      expect(read(wrap(script)), script).toEqual({ ok: true, value: { v: null } });
    }
    expect(read("<p>no script</p>")).toEqual({ ok: true, value: { v: null } });
    // The later assignment is itself a supported form, so it is read.
    expect(read(wrap("var recurringEvents = load(); window.recurringEvents = [1]"))).toEqual({ ok: true, value: { v: [1] } });
  });

  test("a literal that is not JSON is Drift (invalid_json) at the field's path, in a list too", () => {
    expect(read(wrap('let recurringEvents = [{title: "a"}];'))).toEqual({ ok: false, path: "v", code: "invalid_json" });
    expect(read(wrap('let recurringEvents = [{"a":1}'))).toEqual({ ok: false, path: "v", code: "invalid_json" });
    const list = `<ul><li><script>var d = {x: 1}</script></li></ul>`;
    expect(extractHtml(list, { items: { each: "li", fields: { d: { css: "script", jsVar: "d" } } } })).toEqual({ ok: false, path: "items[].d", code: "invalid_json" });
  });

  test("a jsVar that is not a JavaScript variable name is a Contract bug; jsVar combines with no other option", () => {
    expect(() => read(wrap("var x = [1]"), { css: "script", jsVar: "not-a-name" })).toThrow(/jsVar/);
    // @ts-expect-error
    extractHtml("", { v: { css: "script", jsVar: "x", all: true } });
    // @ts-expect-error
    extractHtml("", { v: { css: "script", jsVar: "x", attr: "src" } });
    // @ts-expect-error
    extractHtml("", { v: { css: "script", jsVar: "x", json: true } });
    // @ts-expect-error
    extractHtml("", { v: { css: "script", jsVar: "x", lines: true } });
  });

  const v = (name: string) => ({ css: "script", jsVar: name });
  const value = (x: unknown) => ({ ok: true as const, value: { v: x } });
  const notJson = { ok: false as const, path: "v", code: "invalid_json" as const };

  test("reads a JSON.parse payload, single- or double-quoted, unescaped as JavaScript (#256)", () => {
    expect(read(wrap(String.raw`window.__staticRouterHydrationData = JSON.parse("{\"loaderData\":{\"a\":[1]}}");`), v("__staticRouterHydrationData"))).toEqual(value({ loaderData: { a: [1] } }));
    expect(read(wrap(String.raw`var d = JSON.parse('{"t":"it\'s \x41\u00e6 \u{1F600}","p":"a\\\\b","n":"x\\ny"}');`), v("d"))).toEqual(value({ t: "it's Aæ 😀", p: "a\\b", n: "x\ny" }));
    expect(read(wrap('var d = JSON.parse("[1,\\\n2]");'), v("d"))).toEqual(value([1, 2]));
    expect(read(wrap('var d = JSON.parse( "[1]" ) ;'), v("d"))).toEqual(value([1]));
  });

  test("a JSON.parse payload that does not unescape or is no JSON is Drift (invalid_json) (#256)", () => {
    for (const script of [
      String.raw`var d = JSON.parse("{bad}");`,
      String.raw`var d = JSON.parse('\1');`,
      'var d = JSON.parse("[\n1]");',
      String.raw`var d = JSON.parse("{\"a\":\"x\ny\"}");`,
    ]) {
      expect(read(wrap(script), v("d")), script).toEqual(notJson);
    }
  });

  test("a JSON.parse of anything but one quoted string is not read (#256)", () => {
    for (const script of ["var v = JSON.parse(text);", 'var v = JSON.parse("[" + x + "]");', "var v = JSON.parse(`[1]`);", 'var v = JSON.parse("[1]").items;']) {
      expect(read(wrap(script), v("v")), script).toEqual(value(null));
    }
    expect(read(wrap("var v = JSON.parse(x); window.v = [1]"), v("v"))).toEqual(value([1]));
  });

  test("reads a single value: a number, a JSON string, true, false or null (#256)", () => {
    for (const [script, name, want] of [
      ["window.objectsInList = 83;", "objectsInList", 83],
      ["var n = -1.5e3, m = 2", "n", -1500],
      [String.raw`const s = "a\"b"`, "s", 'a"b'],
      ["{ let f = false }", "f", false],
      ["var z = null\n", "z", null],
    ] as const) {
      expect(read(wrap(script), v(name)), script).toEqual(value(want));
    }
    for (const [script, name] of [
      ["var x = 83 + y;", "x"],
      ["var x = 0x1F;", "x"],
      ["var s = 'single';", "s"],
      ["var x = 1.;", "x"],
      ["var t = trueish;", "t"],
    ] as const) {
      expect(read(wrap(script), v(name)), script).toEqual(value(null));
    }
  });

  test("a value whose expression goes on at the next line is not read, never cut short (#256)", () => {
    for (const next of ["+ extra", "- extra", "* 2", "/ 2", "% 2", ".toFixed()", "?.toFixed()", "? a : b", ": 0", "[0]", "(1)", "= 2", "< 2", "> 2", "& 1", "| 1", "^ 1", "!= 1", "`x`", "in seen", "instanceof Number", "// sum\n  + extra", "/* sum */ + extra"]) {
      expect(read(wrap(`var total = 5\n  ${next};`), v("total")), next).toEqual(value(null));
      expect(read(wrap(`var d = JSON.parse("[1]")\r\n  ${next};`), v("d")), next).toEqual(value(null));
    }
    expect(read(wrap(String.raw`window.__data = JSON.parse("{\"loaderData\":{}}")` + "\n  .loaderData;"), v("__data"))).toEqual(value(null));
  });

  test("a line break ends a value when the next line starts a new statement (#256)", () => {
    for (const next of ["var b = 6", "index = 1", "instances.push(a)", "}", "!function () {}()", "// + extra", "// + extra\nvar b = 6", "/* + extra */\nvar b = 6", "/* a */ init(); /* b */", ""]) {
      expect(read(wrap(`var a = 5\n${next}`), v("a")), next).toEqual(value(5));
      expect(read(wrap(`var d = JSON.parse("[1]")\n${next}`), v("d")), next).toEqual(value([1]));
    }
  });

  test("a literal the expression goes on after, on its line or the next, is not read, never cut short (#313)", () => {
    for (const after of [".concat(more)", "[0]", ".x", " + 1", " || {}", "\n  .concat(more)", "\n  [0]", "\n  (f)", "\n  + 1", "\n  // why\n  .x"]) {
      expect(read(wrap(`var l = [1]${after};`), v("l")), after).toEqual(value(null));
      expect(read(wrap(`window.o = {"a":1}${after};`), v("o")), after).toEqual(value(null));
    }
    // A literal that is no JSON and that the statement goes on after is a computed value too: null, not invalid_json.
    expect(read(wrap("var o = {a: 1}.a;"), v("o"))).toEqual(value(null));
    // A literal that is not read hides no later assignment of the name.
    expect(read(wrap("var l = [1].concat(more); window.l = [2]"), v("l"))).toEqual(value([2]));
  });

  test("a next line that starts with `,`, `++` or `--` ends the value: a leading-comma declaration list, an increment (#313)", () => {
    for (const next of [", b = 2", "  , b = [2]", ",b=2", "++x", "--x;", "\t++i"]) {
      expect(read(wrap(`var a = 5\n${next}`), v("a")), next).toEqual(value(5));
      expect(read(wrap(`var d = JSON.parse("[1]")\n${next}`), v("d")), next).toEqual(value([1]));
      expect(read(wrap(`var l = [1]\n${next}`), v("l")), next).toEqual(value([1]));
      expect(read(wrap(`window.o = {"a":1}\n${next}`), v("o")), next).toEqual(value({ a: 1 }));
    }
    // A sign that is no increment still goes on with the expression.
    for (const next of ["+x", "-x", "+ +x", "- -x"]) {
      expect(read(wrap(`var a = 5\n${next}`), v("a")), next).toEqual(value(null));
      expect(read(wrap(`var l = [1]\n${next}`), v("l")), next).toEqual(value(null));
    }
  });

  test("a comment on the value's line does not hide where the statement ends (#313)", () => {
    for (const [script, want] of [
      ["var a = 5 // note", 5],
      ["var a = 5 /* note */;", 5],
      ["var a = [1] // note\nvar b = 2", [1]],
      ['var a = JSON.parse("[1]") /* x */ // y', [1]],
      // A closing bracket ends the value.
      ['(window.a = {"k":1})', { k: 1 }],
      ["f(window.a = 5)", 5],
      ["x[window.a = [1]]", [1]],
      ['f(window.a = JSON.parse("[1]"))', [1]],
      // A block comment with a line break in it is a line break.
      ["var a = [1] /* multi\nline */;", [1]],
      ["var a = 5 /* multi\nline */\nvar b = 2", 5],
      ['var a = JSON.parse("[1]") /* multi\r\nline */ var b = 2', [1]],
      ['var a = {"k":1} /* multi\nline */', { k: 1 }],
      ["var a = 5 /* multi\nline */ ++b", 5],
    ] as const) {
      expect(read(wrap(script), v("a")), script).toEqual(value(want));
    }
    for (const script of ["var a = 5 /* note */ + 1", "var a = [1] // note\n  .concat(more)", "var a = 5 /2", "var a = [1] /* multi\nline */ .concat(more)", "var a = 5 /* multi\nline */\n  + 1", "var a = 5 /* multi\nline */ /* x */ // y\n  + 1"]) {
      expect(read(wrap(script), v("a")), script).toEqual(value(null));
    }
  });

  test("JavaScript's white space after a value is space, and U+2028 and U+2029 are line breaks (#313, review)", () => {
    for (const ws of ["\u00a0", "\f", "\v", "\ufeff", "\u3000"]) {
      const at = JSON.stringify(ws);
      expect(read(wrap(`var a = [1]${ws};`), v("a")), at).toEqual(value([1]));
      expect(read(wrap(`window.a = {"k":1}${ws}`), v("a")), at).toEqual(value({ k: 1 }));
      expect(read(wrap(`var a = 5${ws};`), v("a")), at).toEqual(value(5));
      expect(read(wrap(`var a = JSON.parse("[1]")${ws};`), v("a")), at).toEqual(value([1]));
      expect(read(wrap(`var a = [1]${ws}.concat(more)`), v("a")), at).toEqual(value(null));
    }
    for (const lt of ["\u2028", "\u2029"]) {
      for (const [after, ends] of [
        [`${lt}foo()`, true],
        [` // note${lt}foo()`, true],
        [` /* multi${lt}line */ foo()`, true],
        [`${lt}  .concat(more)`, false],
        [` // note${lt}  .concat(more)`, false],
        [`${lt}// note${lt}  .concat(more)`, false],
      ] as const) {
        const at = JSON.stringify(after);
        expect(read(wrap(`var a = [1]${after}`), v("a")), at).toEqual(value(ends ? [1] : null));
        expect(read(wrap(`var a = 5${after}`), v("a")), at).toEqual(value(ends ? 5 : null));
      }
    }
  });

  test("an HTML-like `<!--` comment after a value is a comment, on its line or the next (#313, review)", () => {
    for (const [script, want] of [
      ['var a = {"k":1}\n<!-- note', { k: 1 }],
      ['var a = {"k":1} <!-- note', { k: 1 }],
      ['var a = [1] <!-- note\nvar b = 2', [1]],
      ["var a = 5\n<!-- note", 5],
      ['var a = JSON.parse("[1]")\n  <!-- note', [1]],
      // The comment hides nothing: the expression still goes on at the line after it.
      ['var a = {"k":1}\n<!-- note\n  .k', null],
      ['var a = {"k":1} <!-- note\n  .k', null],
      // A `<` that opens no comment still goes on with the expression.
      ["var a = 5\n< 2", null],
      ["var a = [1]\n<!- 2", null],
    ] as const) {
      expect(read(wrap(script), v("a")), script).toEqual(value(want));
    }
  });

  test("a `-->` comment at a line's start is a comment: the line after it still goes on with the value (#313, review)", () => {
    for (const [script, want] of [
      ["var a = 5\n-->c\n- 1", null],
      ['var a = JSON.parse("[1]")\n-->c\n.concat(more)', null],
      ["var a = [1]\n-->c\n.concat(more)", null],
      ["var a = 5\n  /* x */ --> c\n* 2", null],
      // A comment with a line break in it starts a line too.
      ["var a = 5/*c\nd*/-->c\n? 1 : 2", null],
      // The comment alone, or a `--` that opens none, ends the value.
      ["var a = 5\n-->c", 5],
      ["var a = 5\n--x", 5],
    ] as const) {
      expect(read(wrap(script), v("a")), script).toEqual(value(want));
    }
  });

  test("a literal or JSON.parse payload wins over a single value of the same name, in any script (#256)", () => {
    expect(read(wrap("var state = null;", 'window.state = {"a":1}'), v("state"))).toEqual(value({ a: 1 }));
    expect(read(wrap("var data = 0; window.data = [1]"), v("data"))).toEqual(value([1]));
    expect(read(wrap("var n = 1", "var n = 2"), v("n"))).toEqual(value(1));
    expect(read(wrap("var d = 1; window.d = {a: 1}"), v("d"))).toEqual(notJson);
  });
});

describe("find and where: an object found by key or by its values in a page's inline JSON (#277)", () => {
  const scripts = (type: string, ...json: string[]) => `<!doctype html><html><body>${json.map((j) => `<script type="${type}">${j}</script>`).join("")}</body></html>`;
  const relay = scripts(
    "application/json",
    '{"a":',
    '{"require":[["x",{"other":1}]]}',
    '{"require":[["y",{"__bbox":{"result":{"data":{"viewer":{"items":[1,2]}}}}}]]}',
    '{"viewer":{"items":[3],"viewer":{"items":[4]}}}',
  );
  const ld = (...json: string[]) => scripts("application/ld+json", ...json);
  const LD = 'script[type="application/ld+json"]';
  const noMatch = { ok: false as const, path: "v", code: "no_match" as const };

  test("find returns the value under a key, depth-first, script by script; all: true lists every hit", () => {
    const css = 'script[type="application/json"]';
    expect(extractHtml(relay, { v: { css, json: true, find: "viewer" } })).toEqual({ ok: true, value: { v: { items: [1, 2] } } });
    expect(extractHtml(relay, { v: { css, json: true, find: "viewer", all: true } })).toEqual({
      ok: true,
      value: { v: [{ items: [1, 2] }, { items: [3], viewer: { items: [4] } }, { items: [4] }] },
    });
  });

  test("where picks the JSON-LD block of a @type among several, or an object inside one; find reads a key of it", () => {
    const two = ld('{"@type":"BreadcrumbList","itemListElement":[]}', '{"@type":"Product","name":"Planted Product","offers":{"price":1}}');
    expect(extractHtml(two, { v: { css: LD, json: true, where: { "@type": "Product" } } })).toEqual({ ok: true, value: { v: { "@type": "Product", name: "Planted Product", offers: { price: 1 } } } });
    expect(extractHtml(two, { v: { css: LD, json: true, where: { "@type": "Product" }, find: "offers" } })).toEqual({ ok: true, value: { v: { price: 1 } } });
    const graph = ld('{"@context":"x","@graph":[{"@type":"Organization"},{"@type":"Product","sku":"a"}]}');
    expect(extractHtml(graph, { v: { css: LD, json: true, where: { "@type": "Product" } } })).toEqual({ ok: true, value: { v: { "@type": "Product", sku: "a" } } });
    expect(extractHtml(ld('{"@type":["Product"]}'), { v: { css: LD, json: true, where: { "@type": "Product" } } })).toEqual(noMatch);
  });

  test("no hit is Drift (no_match) at the field's path, with all: true and inside a list too", () => {
    const page = ld('{"other":1}');
    expect(extractHtml(page, { v: { css: "script", json: true, find: "k" } })).toEqual(noMatch);
    expect(extractHtml(page, { v: { css: "script", json: true, find: "k", all: true } })).toEqual(noMatch);
    expect(extractHtml(`<ul><li><script>{"other":1}</script></li></ul>`, { items: { each: "li", fields: { v: { css: "script", json: true, find: "k" } } } })).toEqual({ ok: false, path: "items[].v", code: "no_match" });
  });

  test("find and where need json: true and a key or scalar values; a Contract bug otherwise", () => {
    const page = ld('{"k":1}');
    for (const field of [
      { css: "script", find: "k" },
      { css: "script", json: true, where: { a: { b: 1 } } },
      { css: "script", json: true, where: {} },
      { css: "script", json: true, find: "" },
      { css: "script", json: true, find: "k", attr: "x" },
    ]) {
      expect(() => extractHtml(page, { v: field as any }), JSON.stringify(field)).toThrow(ContractError);
    }
    const types = () => {
      // @ts-expect-error
      extractHtml("", { v: { css: "script", find: "k" } });
      // @ts-expect-error
      extractHtml("", { v: { css: "script", json: true, find: "k", attr: "src" } });
      extractHtml("", { v: { css: "script", json: true, find: "k", all: true } });
      extractHtml("", { v: { css: "script", json: true, where: { "@type": "Product", n: 1, b: true, z: null } } });
    };
    expect(types).toBeDefined();
  });
});

const listEvents = defineOperation({
  name: "GET /events",
  effect: "read",
  rest: { method: "GET", path: "/events", query: (v) => ({ "categories[]": v.categories, "dates[min]": v.from }) },
  html: { fields: { events: { each: "li.event", in: "ul.events", fields: { title: "h2.title", date: { css: "time", attr: "datetime" } } } } },
  variables: z.object({ categories: z.array(z.string()), from: z.string().optional() }),
  response: z.object({ events: z.array(z.object({ title: z.string().min(1), date: z.string().nullable() })) }),
});

describe("an HTML Operation through the Client", () => {
  test("asks for HTML, repeats an array query key, and returns the extracted values parsed by Zod", async () => {
    const { fetch, calls } = fakeFetch(() => htmlResponse(PAGE));
    const out = await client(makeSite(), makeDeps(fetch, home.dir).deps).call(listEvents, { categories: ["a", "b c"] });
    expect(out).toEqual({ events: [{ title: "Koncert i parken", date: "2026-12-01" }, { title: "Foredrag", date: null }] });
    expect(calls[0].headers.accept).toMatch(/^text\/html/);
    // Arrays repeat their key, undefined is left out, as in a form body.
    expect(calls[0].url).toBe("https://shop.example.test/events?categories%5B%5D=a&categories%5B%5D=b+c");
  });

  test("a changed layout is Drift with a Fingerprint that names the field, and no page value reaches the envelope", async () => {
    const renamed = PAGE.replace('class="events"', 'class="calendar"');
    const { fetch } = fakeFetch(() => htmlResponse(renamed));
    const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(listEvents, { categories: [] }));
    expect(f.kind).toBe("drift");
    expect(f.fingerprint).toBe("acme:shop:GET /events:html:events:no_match");
    const gone = PAGE.replaceAll('class="title"', 'class="name"');
    const { fetch: fetch2 } = fakeFetch(() => htmlResponse(gone));
    const g = await failure(client(makeSite(), makeDeps(fetch2, home.dir).deps).call(listEvents, { categories: [] }));
    expect(g.fingerprint).toBe("acme:shop:GET /events:zod:events[].title:invalid_type");
    for (const e of [f, g]) {
      const text = JSON.stringify({ message: e.message, diff: e.diff, fingerprint: e.fingerprint });
      for (const planted of ["Koncert", "Foredrag", "Biblioteket", "Planted", "2026-12-01"]) expect(text).not.toContain(planted);
    }
  });

  test("a jsVar literal that is no longer JSON, or a variable that is gone, is Drift naming the field, with no page value (#112)", async () => {
    const calendar = defineOperation({
      name: "GET /calendar",
      effect: "read",
      rest: { method: "GET", path: "/calendar" },
      html: { fields: { events: { css: "script", jsVar: "recurringEvents" } } },
      variables: z.object({}),
      response: z.object({ events: z.array(z.object({ title: z.string() })) }),
    });
    const page = (script: string) => `<!doctype html><html><body><h1>Kalender</h1><script>${script}</script></body></html>`;
    const run = async (body: string) => {
      const { fetch } = fakeFetch(() => htmlResponse(body));
      return client(makeSite(), makeDeps(fetch, home.dir).deps).call(calendar, {});
    };
    expect(await run(page('let recurringEvents = [{"title":"Planted Koncert"}];'))).toEqual({ events: [{ title: "Planted Koncert" }] });
    const notJson = await failure(run(page('let recurringEvents = [{title: "Planted Koncert"}];')));
    expect(notJson.kind).toBe("drift");
    expect(notJson.fingerprint).toBe("acme:shop:GET /calendar:html:events:invalid_json");
    expect(notJson.diff).toEqual([{ path: "events", code: "invalid_json" }]);
    const gone = await failure(run(page('let events = [{"title":"Planted Koncert"}];')));
    expect(gone.kind).toBe("drift");
    expect(gone.fingerprint).toBe("acme:shop:GET /calendar:zod:events:invalid_type");
    for (const e of [notJson, gone]) expect(JSON.stringify({ message: e.message, diff: e.diff, fingerprint: e.fingerprint })).not.toContain("Planted");
  });

  test("a find or where that finds nothing is Drift naming the field, with no page value (#277)", async () => {
    const product = defineOperation({
      name: "GET /<path>",
      effect: "read",
      rest: { method: "GET", path: "/<path>" },
      html: { fields: { product: { css: 'script[type="application/ld+json"]', json: true, where: { "@type": "Product" } } } },
      variables: z.object({}),
      response: z.object({ product: z.unknown() }),
    });
    const page = `<!doctype html><html><body><script type="application/ld+json">{"@type":"BreadcrumbList","name":"Planted"}</script></body></html>`;
    const { fetch } = fakeFetch(() => htmlResponse(page));
    const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(product, {}));
    expect(f.fingerprint).toBe("acme:shop:GET /<path>:html:product:no_match");
    expect(JSON.stringify({ message: f.message, diff: f.diff, fingerprint: f.fingerprint })).not.toContain("Planted");
  });

  test("one parse per answer: signInWall.selector and html.fields share the page; a fast-path Operation with a plain sign-in selector parses none (#295)", async () => {
    const data = defineOperation({
      name: "GET /data",
      effect: "read",
      rest: { method: "GET", path: "/data" },
      html: { fields: { data: { css: "script#__NEXT_DATA__", json: true } } },
      variables: z.object({}),
      response: z.object({ data: z.object({ a: z.number() }) }),
    });
    const parses = async (selector: string, op: typeof data | typeof listEvents, body: string) => {
      const spies = [spyOn(parse5, "parse"), spyOn(parse5, "parseFragment")];
      try {
        const { fetch } = fakeFetch(() => htmlResponse(body));
        const site = makeSite({ signInWall: { paths: ["/login"], selector } });
        await client(site, makeDeps(fetch, home.dir).deps).call(op as typeof listEvents, { categories: [] });
        return spies[0]!.mock.calls.length + spies[1]!.mock.calls.length;
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    };
    expect(await parses('form[action="/login"]', listEvents, PAGE)).toBe(1);
    expect(await parses("div.sign-in-wall", data, `<!doctype html><html><body><script id="__NEXT_DATA__">{"a":1}</script></body></html>`)).toBe(0);
  });

  const search = (html: Record<string, unknown>) =>
    defineOperation({
      name: "GET /search",
      effect: "read",
      rest: { method: "GET", path: "/search" },
      html: html as never,
      variables: z.object({}),
      response: z.object({ titles: z.array(z.string()).min(1), total: z.number(), totalPages: z.number() }),
    });
  const titles = { titles: { css: "h2.title", all: true } };
  const from = (b: any) => b?.data;
  const sums = (b: any) => ({ total: b?.total, totalPages: b?.total_pages });
  const found = (op: ReturnType<typeof search>, body: unknown) => {
    const { fetch } = fakeFetch(() => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }));
    return client(makeSite(), makeDeps(fetch, home.dir).deps).call(op, {});
  };
  const searched = { data: PAGE, total: 987654, total_pages: 3 };

  test("html.extra adds the JSON values beside the HTML to the picked object; a changed one is zod Drift naming it (#266)", async () => {
    const op = search({ from, extra: sums, fields: titles });
    expect(await found(op, searched)).toEqual({ titles: ["Koncert i parken", "Foredrag"], total: 987654, totalPages: 3 });
    const text = await failure(found(op, { ...searched, total: "987654" }));
    expect(text.fingerprint).toBe("acme:shop:GET /search:zod:total:invalid_type");
    const gone = await failure(found(op, { data: PAGE, total: 987654 }));
    expect(gone.fingerprint).toBe("acme:shop:GET /search:zod:totalPages:invalid_type");
    for (const e of [text, gone]) {
      const envelope = JSON.stringify({ message: e.message, diff: e.diff, fingerprint: e.fingerprint });
      for (const planted of ["987654", "Planted"]) expect(envelope).not.toContain(planted);
    }
  });

  test("html.extra that throws or returns no object is Drift at extra (#266)", async () => {
    for (const extra of [
      () => {
        throw new Error("Planted");
      },
      () => null,
      () => [1],
      () => "x",
    ]) {
      const f = await failure(found(search({ from, extra, fields: titles }), searched));
      expect(f.fingerprint).toBe("acme:shop:GET /search:html:extra:no_match");
      expect(JSON.stringify({ message: f.message, diff: f.diff })).not.toContain("Planted");
    }
  });

  test("html.extra naming a field html.fields picks, or without html.from, is a Contract bug (#266)", async () => {
    const clash = found(search({ from, extra: () => ({ titles: 1 }), fields: titles }), searched);
    await expect(clash).rejects.toThrow(/html.extra/);
    await expect(clash).rejects.toBeInstanceOf(ContractError);
    const { fetch } = fakeFetch(() => htmlResponse(PAGE));
    const noFrom = client(makeSite(), makeDeps(fetch, home.dir).deps).call(search({ extra: sums, fields: titles }), {});
    await expect(noFrom).rejects.toBeInstanceOf(ContractError);
  });

  test("an empty answer from a fragment endpoint is an empty fragment: no results, not Drift (review)", async () => {
    const fragment = defineOperation({
      name: "GET /search",
      effect: "read",
      rest: { method: "GET", path: "/search" },
      html: { fields: { hits: { each: "li.hit", fields: { t: "a" } } } },
      variables: z.object({}),
      response: z.object({ hits: z.array(z.object({ t: z.string().nullable() })) }),
    });
    for (const res of [() => htmlResponse(""), () => new Response(null, { status: 204 })]) {
      const { fetch } = fakeFetch(res);
      expect(await client(makeSite(), makeDeps(fetch, home.dir).deps).call(fragment, {})).toEqual({ hits: [] });
    }
  });

  test("an HTML answer whose text is also valid JSON (a bare count) is still HTML (review 3)", async () => {
    const count = defineOperation({
      name: "GET /cart/count",
      effect: "read",
      rest: { method: "GET", path: "/cart/count" },
      html: { fields: { n: { css: "b", all: true } } },
      variables: z.object({}),
      response: z.object({ n: z.array(z.string()) }),
    });
    for (const text of ["3", "null", "[]"]) {
      const { fetch } = fakeFetch(() => htmlResponse(text));
      expect(await client(makeSite(), makeDeps(fetch, home.dir).deps).call(count, {})).toEqual({ n: [] });
    }
  });

  test("a whole page with output before its doctype (a PHP notice) is still parsed as a page (review 3)", () => {
    const page = `Notice: Undefined index x in /var/www/a.php on line 3\n<!DOCTYPE html><html><body class="home"><ul class="x"><li>A</li></ul></body></html>`;
    expect(extractHtml(page, { items: { each: "li", in: "body.home ul.x", fields: { t: ":scope" } } })).toEqual({ ok: true, value: { items: [{ t: "A" }] } });
  });

  // An HTML Operation's page in a legacy encoding is decoded as a browser decodes it (#108): a BOM, the content-type's
  // charset, else a <meta charset> or <meta http-equiv="Content-Type"> in the page, else UTF-8 or windows-1252.
  const city = defineOperation({
    name: "GET /by",
    effect: "read",
    rest: { method: "GET", path: "/by" },
    html: { fields: { names: { css: "li", all: true } } },
    variables: z.object({}),
    response: z.object({ names: z.array(z.string()) }),
  });
  const latin1 = (text: string) => Uint8Array.from([...text].map((c) => c.charCodeAt(0)));
  const answer = (bytes: Uint8Array<ArrayBuffer>, type: string) => () => new Response(bytes, { headers: { "content-type": type } });
  const names = async (handler: () => Response) => {
    const { fetch } = fakeFetch(handler);
    return ((await client(makeSite(), makeDeps(fetch, home.dir).deps).call(city, {})) as { names: string[] }).names;
  };

  test("an ISO-8859-1 page whose only charset is a <meta http-equiv> keeps æ, ø and å (#108)", async () => {
    const page = '<html><head><meta http-equiv="Content-Type" content="text/html;charset=iso-8859-1"/></head><body><ul><li>København</li><li>Århus</li></ul></body></html>';
    expect(await names(answer(latin1(page), "text/html"))).toEqual(["København", "Århus"]);
  });

  test("the content-type's charset decides, then <meta charset>; an unknown label leaves it to the page (#108)", async () => {
    expect(await names(answer(latin1("<ul><li>Ærø</li></ul>"), "text/html; charset=windows-1252"))).toEqual(["Ærø"]);
    expect(await names(answer(latin1('<meta charset="ISO-8859-1"><ul><li>Ærø</li></ul>'), "text/html"))).toEqual(["Ærø"]);
    // The header wins over a page that says something else, as in a browser.
    const utf8 = new TextEncoder().encode('<meta charset="iso-8859-1"><ul><li>Ærø</li></ul>');
    expect(await names(answer(utf8, "text/html; charset=utf-8"))).toEqual(["Ærø"]);
    expect(await names(answer(new TextEncoder().encode("<ul><li>Ærø</li></ul>"), "text/html; charset=not-a-charset"))).toEqual(["Ærø"]);
    expect(await names(answer(new TextEncoder().encode("<ul><li>Ærø</li></ul>"), "text/html"))).toEqual(["Ærø"]);
  });

  test("decoding follows the browser's order: BOM, the content-type, the page's meta, else UTF-8 or windows-1252 (#108, review 1)", () => {
    const utf8 = (t: string) => new TextEncoder().encode(t);
    // A label the decoder does not know is ignored, and the page's meta decides.
    expect(decodeBody(latin1('<meta charset="iso-8859-1">Ærø'), "text/html; charset=bogus")).toBe('<meta charset="iso-8859-1">Ærø');
    // A byte-order mark outranks the header and the meta, and is not part of the text.
    expect(decodeBody(Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8("Ærø")]), "text/html; charset=iso-8859-1")).toBe("Ærø");
    expect(decodeBody(Uint8Array.from([0xff, 0xfe, ...[..."Ærø"].flatMap((c) => [c.charCodeAt(0), 0])]), "text/html")).toBe("Ærø");
    // No declaration at all: UTF-8 when the bytes are UTF-8, else windows-1252, as Chrome settles on for a Western page.
    expect(decodeBody(latin1("<p>Ærø</p>"), "text/html")).toBe("<p>Ærø</p>");
    expect(decodeBody(utf8("<p>Ærø</p>"), "text/html")).toBe("<p>Ærø</p>");
    // A meta that names UTF-16 means UTF-8 (the page could not be read to find it otherwise); x-user-defined is windows-1252.
    expect(decodeBody(utf8('<meta charset="utf-16"><p>Ærø</p>'), "text/html")).toBe('<meta charset="utf-16"><p>Ærø</p>');
    // A charset inside a script or a comment is not the page's.
    const page = '<!-- <meta charset=iso-8859-1> --><script>x="<meta charset=iso-8859-1>"</script><meta charset="utf-8">Ærø';
    expect(decodeBody(utf8(page), "text/html")).toBe(page);
    // A single-quoted charset in the header counts.
    expect(decodeBody(latin1("Ærø"), "text/html; charset='iso-8859-1'")).toBe("Ærø");
  });

  test("a JSON Operation is read as UTF-8 whatever its label says, as the frontend's fetch().json() reads it (#108, review 2)", async () => {
    const getBy = defineOperation({ name: "GET /api/by", effect: "read", rest: { method: "GET", path: "/api/by" }, variables: z.object({}), response: z.object({ by: z.string() }) });
    for (const type of ["text/html; charset=ISO-8859-1", "text/plain;charset=ISO-8859-1", "application/json; charset=iso-8859-1"]) {
      const { fetch } = fakeFetch(() => new Response(new TextEncoder().encode('{"by":"Ærø"}'), { headers: { "content-type": type } }));
      expect(await client(makeSite(), makeDeps(fetch, home.dir).deps).call(getBy, {})).toEqual({ by: "Ærø" });
    }
  });

  test("a UTF-8 page with one stray byte stays UTF-8; only a page whose non-ASCII bytes are mostly invalid UTF-8 is windows-1252 (#108, review 2)", () => {
    const utf8 = new TextEncoder().encode("<p>København, Århus, Ærø og Ølstykke</p>");
    const stray = Uint8Array.from([...utf8.subarray(0, 3), 0xff, ...utf8.subarray(3)]);
    expect(decodeBody(stray, "text/html")).toContain("København, Århus, Ærø og Ølstykke");
  });

  test("only a meta's charset attribute, or an http-equiv Content-Type's content, names the page's charset (#108, review 2)", () => {
    const page = '<meta name="description" content="Notes on charset=iso-8859-1 pages"><meta charset="utf-8"><p>Ærø</p>';
    expect(decodeBody(new TextEncoder().encode(page), "text/html")).toBe(page);
    const latin = '<meta content="text/html; charset=iso-8859-1" http-equiv="Content-Type"><p>Ærø</p>';
    expect(decodeBody(latin1(latin), "text/html")).toBe(latin);
  });

  test("an HTML Operation whose answer is a JSON string of HTML gets the string, unescaped (#108, review 3)", async () => {
    const { fetch } = fakeFetch(() => new Response(JSON.stringify("<ul><li>København</li><li>B \"x\"</li></ul>"), { headers: { "content-type": "application/json" } }));
    expect(await client(makeSite(), makeDeps(fetch, home.dir).deps).call(city, {})).toEqual({ names: ["København", 'B "x"'] });
  });

  test("a meta with an unknown label is skipped, an XML declaration names an XML page's charset, a <!-- in a script hides no meta, and a tie is windows-1252 (#108, review 3)", () => {
    const l2 = Uint8Array.from([..."<meta charset=\"latin-2x\"><meta charset=\"iso-8859-2\"><p>"].map((c) => c.charCodeAt(0)).concat([0xb3, 0xb6]));
    expect(decodeBody(l2, "text/html")).toContain("łś");
    expect(decodeBody(latin1('<?xml version="1.0" encoding="ISO-8859-1"?><r>Ærø</r>'), "application/xml")).toBe('<?xml version="1.0" encoding="ISO-8859-1"?><r>Ærø</r>');
    expect(decodeBody(latin1('<?xml version="1.0" encoding="ISO-8859-1"?><html><p>Ærø</p></html>'), "application/xhtml+xml")).toContain("Ærø");
    const head = '<script>if(a<!--b){}</script><meta charset="iso-8859-1"><p>Ærø</p>';
    expect(decodeBody(latin1(head), "text/html")).toBe(head);
    expect(decodeBody(Uint8Array.from([0x3c, 0x70, 0x3e, 0xc3, 0xa6, 0x20, 0xf8, 0x3c, 0x2f, 0x70, 0x3e]), "text/html")).toBe("<p>Ã¦ ø</p>");
  });

  test("a page that now answers JSON is Drift (not_html), never a bug", async () => {
    const { fetch } = fakeFetch(() => new Response(JSON.stringify({ events: [] }), { headers: { "content-type": "application/json" } }));
    const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(listEvents, { categories: [] }));
    expect(f.fingerprint).toBe("acme:shop:GET /events:html::not_html");
  });

  test("html.from picks the HTML out of a JSON answer (Drupal's /views/ajax) and keeps asking for JSON", async () => {
    const viewsAjax = defineOperation({
      name: "GET /views/ajax",
      effect: "read",
      rest: { method: "GET", path: "/views/ajax" },
      html: {
        from: (body) => z.array(z.object({ command: z.string(), data: z.unknown().optional() })).parse(body).find((c) => c.command === "insert")?.data,
        fields: { titles: { css: "h2.title", all: true } },
      },
      variables: z.object({}),
      response: z.object({ titles: z.array(z.string()).min(1) }),
    });
    const commands = [{ command: "settings", settings: {} }, { command: "insert", data: PAGE }];
    const { fetch, calls } = fakeFetch(() => new Response(JSON.stringify(commands), { headers: { "content-type": "application/json" } }));
    expect(await client(makeSite(), makeDeps(fetch, home.dir).deps).call(viewsAjax, {})).toEqual({ titles: ["Koncert i parken", "Foredrag"] });
    expect(calls[0].headers.accept).toBe("application/json");
    // The JSON no longer carries the HTML where `from` looks: Drift at `from`, whether from throws or finds nothing.
    for (const body of [[{ command: "settings" }], { unexpected: true }]) {
      const { fetch: f2 } = fakeFetch(() => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }));
      const f = await failure(client(makeSite(), makeDeps(f2, home.dir).deps).call(viewsAjax, {}));
      expect(f.fingerprint).toBe("acme:shop:GET /views/ajax:html:from:not_html");
    }
  });

  test("an HTML Operation asks for HTML even when the session carries an accept header", () => {
    const r = buildRequest(listEvents, { categories: [] }, { origin: "https://x.test", headers: { Accept: "application/json" } });
    expect(r.headers.accept).toMatch(/^text\/html/);
  });
});
