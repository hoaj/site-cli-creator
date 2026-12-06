// A signed-out site's sign-in wall (site.signInWall, SPEC §10): the site shows its sign-in page instead of the content when
// it has had enough of the visitor's address. A block that passes with time, never Drift and never the user's input.
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { errorEnvelope } from "../src/runtime/envelope";
import { defineOperation } from "../src/runtime/operation";
import { siteProblems, SIGN_IN_WALL } from "../src/runtime/site";
import { client, failure, fakeFetch, getOrder, html, json, loginSite, makeDeps, makeSite, ORIGIN, renameOrder, tempHome } from "./helpers";

const home = tempHome();
const wallSite = (signInWall = { paths: ["/login"], selector: "form#login_form" }) => makeSite({ signInWall });

const listEvents = defineOperation({
  name: "GET /:page/events",
  effect: "read",
  rest: { method: "GET", path: "/:page/events" },
  variables: z.object({ page: z.string() }),
  html: { fields: { title: "title" } },
  response: z.object({ title: z.string().nullable() }),
});

const run = async (answer: () => Response, site = wallSite(), op: any = getOrder, vars: any = { orderId: "O-1" }) => {
  const { fetch, calls } = fakeFetch(answer);
  const { deps } = makeDeps(fetch, home.dir);
  const e = await failure(client(site, deps, op.effect !== "read").call(op, vars));
  return { e, calls };
};

describe("sign-in wall of a signed-out site: network with blocked sign-in-wall, sent once", () => {
  test("a redirect to one of its paths, relative or not, with a query or a trailing slash", async () => {
    for (const location of ["/login/?next=%2Fapi%2Forders%2FO-1", `${ORIGIN}/login`]) {
      const { e, calls } = await run(() => new Response(null, { status: 302, headers: { location } }));
      expect([location, e.kind, e.details.blocked]).toEqual([location, "network", SIGN_IN_WALL]);
      expect(e.fingerprint).toBeUndefined();
      expect(calls).toHaveLength(1);
    }
  });

  test("a 200 page showing its selector, read by an HTML Operation", async () => {
    const page = `<!doctype html><title>Log in</title><form id="login_form" action="/login/"><input type="password"></form>`;
    const { e, calls } = await run(() => html(page), wallSite(), listEvents, { page: "venue" });
    expect([e.kind, e.details.blocked]).toEqual(["network", SIGN_IN_WALL]);
    expect(e.message).toMatch(/sign-in page/);
    expect(calls).toHaveLength(1);
  });

  test("a write is never a sign-in wall: it may have run, so it is not told to try again later", async () => {
    const { e } = await run(() => new Response(null, { status: 302, headers: { location: "/login" } }), wallSite(), renameOrder, { orderId: "O-1", name: "n" });
    expect(e.details.blocked).toBeUndefined();
    expect(errorEnvelope(e, wallSite()).error.next).not.toMatch(/in a few hours/);
  });

  test("its next says the wall passes with time: no retry now, a report only when it lasts", async () => {
    const { e } = await run(() => new Response(null, { status: 302, headers: { location: "/login" } }));
    const next = errorEnvelope(e, wallSite()).error.next;
    expect(next).toMatch(/sign-in page/);
    expect(next).toMatch(/in a few hours/);
    expect(next).toMatch(/Do not retry now/);
    expect(next).not.toMatch(/every time/);
  });

  test("without signInWall, or on a page without the selector, nothing changes", async () => {
    const redirect = () => new Response(null, { status: 302, headers: { location: "/login" } });
    const plain = await run(redirect, makeSite());
    expect(plain.e.details.blocked).toBeUndefined();
    const other = await run(redirect, wallSite({ paths: ["/signin"], selector: "form#login_form" }));
    expect(other.e.details.blocked).toBeUndefined();
    const { fetch } = fakeFetch(() => html("<!doctype html><title>Venue | Site</title><p>events</p>"));
    const { deps } = makeDeps(fetch, home.dir);
    expect(await client(wallSite(), deps).call(listEvents, { page: "venue" })).toEqual({ title: "Venue | Site" });
    // a JSON answer is never the sign-in page
    const api = fakeFetch(() => json({ id: "O-1", total: 1 }));
    expect(await client(wallSite(), makeDeps(api.fetch, home.dir).deps).call(getOrder, { orderId: "O-1" })).toEqual({ id: "O-1", total: 1 });
  });

  test("it is for auth none: a site that signs in has login.paths", () => {
    expect(siteProblems(loginSite({ signInWall: { paths: ["/login"] } }))).toContain(`signInWall is for auth "none": a site that signs in names its sign-in pages in login.paths`);
    expect(siteProblems(wallSite({ paths: [] } as any))).toContain("signInWall needs paths or a selector");
    expect(siteProblems(wallSite())).toEqual([]);
  });
});
