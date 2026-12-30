// SITE_CLI_PROXY (#238): set, every request of a run goes through the one proxy it picks; plain fetch through Bun's own
// proxy support (http, https) or the local relay (socks5, which Bun's fetch lacks). An entry that is no proxy URL is an
// input failure that shows none of it, and nothing is sent. Unset, nothing changes. Chrome through the relay: browser.test.ts.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import net from "node:net";
import { once } from "node:events";
import { z } from "zod";
import { run } from "../src/main";
import { Client, type Deps } from "../src/runtime/call";
import { defineCommand } from "../src/runtime/command";
import { EXIT } from "../src/runtime/envelope";
import { pickProxy, proxyLabel, startProxyRelay, type Proxy } from "../src/runtime/proxy";
import { defaultDeps } from "../src/runtime/task";
import { errorOf, failure, getOrder, makeSite, proxySignIn, tempHome, testProxy, testSocks } from "./helpers";

const orderShow = defineCommand({
  name: "order show",
  summary: "One order",
  args: z.object({ orderId: z.string() }),
  uses: [getOrder],
  run: ({ orderId }, ctx) => ctx.call(getOrder, { orderId }),
});
const ORDER = { id: "o-1", total: 3 };

/** `order show` run with the real fetch (deps has none) against `origin`: by default http://site.test, a host only a proxy reaches. */
async function orderShowRun(proxy: string | undefined, origin = "http://site.test") {
  const home = tempHome();
  const notes: string[] = [];
  try {
    const env = { SITE_CLI_TEST: "1", SITE_CLI_ORIGIN: origin, SITE_CLI_HOME: home.dir, ...(proxy !== undefined && { SITE_CLI_PROXY: proxy }) };
    const app = { site: makeSite(), operations: [getOrder], commands: [orderShow], deps: { env, note: (m: string) => notes.push(m), sleep: async () => {}, retryDelays: [0, 0] } };
    return { ...(await run(["order", "show", "--order-id", "o-1"], app)), notes };
  } finally {
    home.cleanup();
  }
}

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

describe("SITE_CLI_PROXY on plain fetch", () => {
  test("an http entry: every request goes through it, signed in with its user:password, and the run names only its host:port", async () => {
    const proxy = await testProxy(() => ({ type: "application/json", body: JSON.stringify(ORDER) }));
    closers.push(proxy.close);
    const out = await orderShowRun(`http://planted-user:planted-pass@127.0.0.1:${proxy.port}`);
    expect(out.code).toBe(EXIT.ok);
    expect(out.output).toEqual(ORDER);
    expect(proxy.heads.map((h) => h.split("\r\n")[0])).toEqual(["GET http://site.test/api/orders/o-1?expand=none HTTP/1.1"]);
    expect(proxySignIn(proxy.heads[0]!)).toBe("planted-user:planted-pass");
    expect(out.notes.some((n) => n.includes(`127.0.0.1:${proxy.port}`))).toBe(true);
    expect(out.notes.join("\n")).not.toContain("planted");
  });

  test("a socks5 entry: through the local relay to the SOCKS5 server, which gets the host name and the sign-in", async () => {
    const site = Bun.serve({ port: 0, fetch: () => Response.json(ORDER) });
    closers.push(() => site.stop(true));
    const socks = await testSocks("planted-user", "planted-pass", site.port!);
    closers.push(socks.close);
    const out = await orderShowRun(`socks5://planted-user:planted-pass@127.0.0.1:${socks.port}`);
    expect(out.code).toBe(EXIT.ok);
    expect(out.output).toEqual(ORDER);
    expect(socks.asked).toEqual(["site.test:80"]);
    expect(socks.signIns).toEqual(["planted-user:planted-pass"]);
    expect(out.notes.some((n) => n.includes(`127.0.0.1:${socks.port}`))).toBe(true);
    expect(out.notes.join("\n")).not.toContain("planted");
  });

  test("a loopback origin (this machine's own server, a test's fixture site) never goes through the proxy, which could not reach it", async () => {
    const proxy = await testProxy(() => ({ type: "application/json", body: "{}" }));
    closers.push(proxy.close);
    const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(ORDER) });
    closers.push(() => site.stop(true));
    for (const origin of [`http://127.0.0.1:${site.port}`, `http://localhost:${site.port}`]) {
      for (const entry of [`http://planted-user:planted-pass@127.0.0.1:${proxy.port}`, `socks5://planted-user:planted-pass@127.0.0.1:${proxy.port}`]) {
        const out = await orderShowRun(entry, origin);
        expect(out.code).toBe(EXIT.ok);
        expect(out.output).toEqual(ORDER);
      }
    }
    expect(proxy.heads).toEqual([]);
  });

  test("an entry that is no proxy URL is an input failure that shows none of it, and nothing is sent", async () => {
    const bad = [
      "planted-host:3128",
      "ftp://planted-user:planted-pass@planted-host:21",
      "http://planted-user:planted-pass@planted-host:3128/planted-path",
      "http://planted-user:planted-pass@planted-host:3128?planted=1",
      "socks5://planted-user:planted-pass@planted-host:99999",
      "http://planted-user:%E0%A4%A@planted-host:3128",
      "http://planted-user:planted-pass@",
    ];
    const sent = spyOn(globalThis, "fetch");
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const entry of [...bad, `http://127.0.0.1:1, ${bad[1]}`]) {
        const out = await orderShowRun(entry);
        expect(out.code).toBe(EXIT.input);
        expect(errorOf(out.output).kind).toBe("input");
        expect(errorOf(out.output).message).toContain("SITE_CLI_PROXY");
        const shown = JSON.stringify(out.output) + out.notes.join("\n") + stderr.mock.calls.map((c) => String(c[0])).join("");
        expect(shown).not.toContain("planted");
      }
      expect(sent).not.toHaveBeenCalled();
    } finally {
      sent.mockRestore();
      stderr.mockRestore();
    }
  });

  test("a proxy that fails (refused, unknown host, a refused sign-in, a refused tunnel) ends as network and shows none of its sign-in (#245)", async () => {
    // Refuses every request with 407, a CONNECT tunnel included.
    const refusing = net.createServer((c) => c.once("data", () => c.end("HTTP/1.1 407 Proxy Authentication Required\r\ncontent-length: 0\r\n\r\n"))).listen(0, "127.0.0.1");
    await once(refusing, "listening");
    closers.push(() => refusing.close());
    const closed = net.createServer().listen(0, "127.0.0.1");
    await once(closed, "listening");
    const closedPort = (closed.address() as net.AddressInfo).port;
    closed.close();
    const site = Bun.serve({ port: 0, fetch: () => Response.json(ORDER) });
    closers.push(() => site.stop(true));
    const socks = await testSocks("other-user", "other-pass", site.port!);
    closers.push(socks.close);
    const port = (refusing.address() as net.AddressInfo).port;
    const cases: [string, string][] = [
      [`http://planted-user:planted-pass@127.0.0.1:${closedPort}`, "http://site.test"],
      [`http://planted-user:planted-pass@proxy.invalid:3128`, "http://site.test"],
      [`http://planted-user:planted-pass@127.0.0.1:${port}`, "https://site.test"],
      [`socks5://planted-user:planted-pass@127.0.0.1:${socks.port}`, "http://site.test"],
      [`socks5://planted-user:planted-pass@127.0.0.1:${socks.port}`, "https://site.test"],
    ];
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const [entry, origin] of cases) {
        const out = await orderShowRun(entry, origin);
        const shown = JSON.stringify(out.output) + out.notes.join("\n") + stderr.mock.calls.map((c) => String(c[0])).join("");
        expect({ entry, origin, kind: errorOf(out.output).kind }).toEqual({ entry, origin, kind: "network" });
        expect(shown).not.toContain("planted");
      }
    } finally {
      stderr.mockRestore();
    }
  }, 30_000);

  test("a proxy that accepts the connection and never answers: each request is still bounded by the timeout, then network (#242)", async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => void sockets.add(socket)).listen(0, "127.0.0.1");
    await once(server, "listening");
    const home = tempHome();
    try {
      const port = (server.address() as net.AddressInfo).port;
      for (const entry of [`http://127.0.0.1:${port}`, `socks5://127.0.0.1:${port}`]) {
        sockets.clear();
        const site = makeSite({ origin: "http://site.test" });
        const own: Partial<Deps> = { env: { SITE_CLI_HOME: home.dir, SITE_CLI_PROXY: entry }, sleep: async () => {}, retryDelays: [0, 0], note: () => {} };
        const deps = defaultDeps({ site, operations: [getOrder], commands: [], deps: own }, 200);
        // Attempts are counted where they are sent: under load a 200 ms attempt may time out before it connects (#275).
        const sent = spyOn(globalThis, "fetch");
        try {
          const f = await failure(new Client(site, deps).call(getOrder, { orderId: "o-1" }));
          expect(f.kind).toBe("network");
          expect(f.message).toContain("connection failed: TimeoutError");
          const attempts = sent.mock.calls.filter(([input]) => String(input instanceof Request ? input.url : input).startsWith("http://site.test"));
          expect(attempts).toHaveLength(3); // each read attempt timed out
          for (const [, init] of attempts) expect(new URL(String((init as { proxy?: string }).proxy)).hostname).toBe("127.0.0.1"); // it went to the proxy (a socks5 entry through the relay)
        } finally {
          sent.mockRestore();
          await deps.release?.();
        }
      }
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
      home.cleanup();
    }
  }, 30_000);

  test("unset or blank: plain fetch is called with no proxy option, as before", async () => {
    const sent = spyOn(globalThis, "fetch").mockImplementation((async () => Response.json(ORDER)) as unknown as typeof fetch);
    try {
      for (const proxy of [undefined, "", " , "]) {
        sent.mockClear();
        const out = await orderShowRun(proxy);
        expect(out.output).toEqual(ORDER);
        expect(sent).toHaveBeenCalledTimes(1);
        expect("proxy" in (sent.mock.calls[0]![1] ?? {})).toBe(false);
        expect(out.notes.join("\n")).not.toContain("proxy");
      }
    } finally {
      sent.mockRestore();
    }
  });
});

describe("pickProxy", () => {
  test("unset or blank is no proxy; otherwise one checked entry, by `random`, with its sign-in decoded", () => {
    expect(pickProxy({})).toBeUndefined();
    expect(pickProxy({ SITE_CLI_PROXY: " , " })).toBeUndefined();
    const env = { SITE_CLI_PROXY: "http://one.example:8000, socks5://u%40x:p%3Aw@two.example:1080 ,https://[::1]" };
    expect(pickProxy(env, () => 0)).toEqual({ url: "http://one.example:8000", protocol: "http:", host: "one.example", port: 8000 });
    expect(pickProxy(env, () => 0.5)).toEqual({ url: "socks5://u%40x:p%3Aw@two.example:1080", protocol: "socks5:", host: "two.example", port: 1080, username: "u@x", password: "p:w" });
    const last = pickProxy(env, () => 0.99)!;
    expect([last.host, last.port, proxyLabel(last)]).toEqual(["::1", 443, "[::1]:443"]);
  });
});

/** The Proxy-Authorization a relay's `server` URL stands for: its own token. */
const relayToken = (server: string) => {
  const u = new URL(server);
  return `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64")}`;
};

describe("the relay's own sign-in", () => {
  /** What the relay answers `first` (a request line) sent with `auth` as its Proxy-Authorization (none when undefined), once it closes or answers. */
  function send(port: number, first: string, auth: string | undefined): Promise<string> {
    return new Promise((resolve, reject) => {
      let got = "";
      const c = net.connect(port, "127.0.0.1", () => c.write(`${first}\r\nHost: site.test\r\n${auth === undefined ? "" : `Proxy-Authorization: ${auth}\r\n`}\r\n`));
      c.on("data", (d) => {
        got += d.toString();
        if (got.includes("\r\n\r\n")) {
          c.destroy();
          resolve(got);
        }
      });
      c.on("close", () => resolve(got));
      c.on("error", reject);
    });
  }

  test("a request without the relay's own random token gets 407 and never reaches the proxy; with it, it goes on (#238)", async () => {
    const proxy = await testProxy(() => ({ type: "text/plain", body: "" }));
    closers.push(proxy.close);
    const relay = await startProxyRelay({ url: "", protocol: "http:", host: "127.0.0.1", port: proxy.port, username: "planted-user", password: "planted-pass" });
    closers.push(relay.close);
    const server = new URL(relay.server);
    const port = Number(server.port);
    for (const first of ["CONNECT site.test:443 HTTP/1.1", "GET http://site.test/ HTTP/1.1"]) {
      for (const auth of [undefined, "Basic b2xkOm9sZA==", `Basic ${Buffer.from(`${decodeURIComponent(server.username)}:x`).toString("base64")}`]) {
        const got = await send(port, first, auth);
        expect(got.split("\r\n")[0]).toBe("HTTP/1.1 407 Proxy Authentication Required");
        expect(got).toMatch(/^proxy-authenticate: basic/im);
      }
    }
    expect(proxy.heads).toEqual([]);
    expect((await send(port, "CONNECT site.test:443 HTTP/1.1", relayToken(relay.server))).split("\r\n")[0]).toBe("HTTP/1.1 200 Connection established");
    expect(proxy.heads).toHaveLength(1);
    expect(proxySignIn(proxy.heads[0]!)).toBe("planted-user:planted-pass");
    const other = await startProxyRelay({ url: "", protocol: "http:", host: "127.0.0.1", port: proxy.port });
    closers.push(other.close);
    expect(new URL(other.server).password).not.toBe(server.password); // a fresh token per relay
  });
});

describe("the relay's CONNECT tunnel, which HTTPS takes", () => {
  /** Sends CONNECT, then `data`, through a relay to `proxy`; what came back, once it ends with `data`. */
  async function tunnel(proxy: Proxy, data: string): Promise<string> {
    const relay = await startProxyRelay(proxy);
    closers.push(relay.close);
    const port = Number(new URL(relay.server).port);
    return new Promise((resolve, reject) => {
      let got = "";
      const c = net.connect(port, "127.0.0.1", () => c.write(`CONNECT site.test:443 HTTP/1.1\r\nHost: site.test:443\r\nProxy-Authorization: ${relayToken(relay.server)}\r\n\r\n${data}`));
      c.on("data", (d) => {
        got += d.toString();
        if (got.endsWith(data)) {
          c.destroy();
          resolve(got);
        }
      });
      c.on("error", reject);
    });
  }

  test("to an http proxy: the CONNECT goes on with the entry's sign-in in place of the client's, and the tunnel carries both ways", async () => {
    const proxy = await testProxy(() => ({ type: "text/plain", body: "" }));
    closers.push(proxy.close);
    const got = await tunnel({ url: "", protocol: "http:", host: "127.0.0.1", port: proxy.port, username: "planted-user", password: "planted-pass" }, "hello");
    expect(got).toBe("HTTP/1.1 200 Connection established\r\n\r\nhello");
    expect(proxy.heads[0]!.split("\r\n")[0]).toBe("CONNECT site.test:443 HTTP/1.1");
    expect(proxy.heads[0]!.match(/^proxy-authorization:/gim)).toHaveLength(1);
    expect(proxySignIn(proxy.heads[0]!)).toBe("planted-user:planted-pass");
  });

  test("to an https proxy given by IP address: TLS to it, and a 502 when it fails, never a crash", async () => {
    const first: number[] = [];
    const upstream = net.createServer((c) => c.once("data", (d: Buffer) => {
      first.push(d[0]!);
      c.destroy();
    }));
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    closers.push(() => upstream.close());
    const port = (upstream.address() as net.AddressInfo).port;
    const relay = await startProxyRelay({ url: "", protocol: "https:", host: "127.0.0.1", port, username: "planted-user", password: "planted-pass" });
    closers.push(relay.close);
    const got = await new Promise<string>((resolve, reject) => {
      let text = "";
      const c = net.connect(Number(new URL(relay.server).port), "127.0.0.1", () => c.write(`CONNECT site.test:443 HTTP/1.1\r\nHost: site.test:443\r\nProxy-Authorization: ${relayToken(relay.server)}\r\n\r\n`));
      c.on("data", (d) => (text += d.toString()));
      c.on("close", () => resolve(text));
      c.on("error", reject);
    });
    expect(first).toEqual([0x16]); // a TLS handshake
    expect(got.split("\r\n")[0]).toBe("HTTP/1.1 502 Bad Gateway");
  });

  test("to a SOCKS5 server: the host by name, signed in, and the tunnel carries both ways", async () => {
    const echo = net.createServer((c) => c.on("data", (d) => c.write(d)));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    closers.push(() => echo.close());
    const socks = await testSocks("planted-user", "planted-pass", (echo.address() as net.AddressInfo).port);
    closers.push(socks.close);
    const got = await tunnel({ url: "", protocol: "socks5:", host: "127.0.0.1", port: socks.port, username: "planted-user", password: "planted-pass" }, "hello");
    expect(got).toBe("HTTP/1.1 200 Connection established\r\n\r\nhello");
    expect(socks.asked).toEqual(["site.test:443"]);
    expect(socks.signIns).toEqual(["planted-user:planted-pass"]);
  });
});
