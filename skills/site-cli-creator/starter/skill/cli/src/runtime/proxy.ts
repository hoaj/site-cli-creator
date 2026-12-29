// SITE_CLI_PROXY (SPEC §7, #238): a proxy for every request a run sends, plain fetch's and Chrome's, but those to this
// machine's own addresses (LOOPBACK_BYPASS), for a CLI that runs from addresses a site limits or blocks (a host's
// datacenter). A comma-separated list of http://user:password@host:port, https://… or socks5://…; one entry is picked
// per run (defaultDeps in task.ts), so a site that limits each address sees several. Off unless set: plain fetch and
// Chrome then use the machine's own address, as before.
// An entry holds a password: no error, note or log ever shows any of an entry but the picked one's host:port.
//
// The relay: a proxy on 127.0.0.1 that passes each connection on to the entry's proxy, signing in for the client. Chrome
// needs it for an entry with a sign-in (its --proxy-server carries none, and Playwright's own proxy sign-in intercepts
// every request, which turns Chrome's HTTP cache off); plain fetch for socks5, which Bun's fetch lacks. HTTPS (CONNECT)
// is what sites use; a plain http request and its answer get `Connection: close`, so each one is signed in.
// Any local process can reach 127.0.0.1, so a relay with `token` takes only requests signed in with its own random
// token, the user:password of its `server` URL, and answers any other with 407: no one else on the machine uses the
// user's proxy through it. Chrome's relay has none, since Chrome can send no sign-in without Playwright's.
import { randomBytes, timingSafeEqual } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { Failure } from "./envelope";
import type { Env, Fetch } from "./site";

export type Proxy = {
  /** The entry as given: plain fetch's proxy option for http(s). */
  url: string;
  protocol: "http:" | "https:" | "socks5:";
  host: string;
  port: number;
  username?: string;
  password?: string;
};

const PROTOCOLS = new Set(["http:", "https:", "socks5:"]);
const DEFAULT_PORT: Record<string, number> = { "http:": 80, "https:": 443, "socks5:": 1080 };

/** What a note may say of the proxy: its host:port, never its sign-in. */
export const proxyLabel = (proxy: Proxy) => `${proxy.host.includes(":") ? `[${proxy.host}]` : proxy.host}:${proxy.port}`;

/**
 * What never goes through the proxy: this machine's own servers (a test's fixture site), which a proxy elsewhere cannot
 * reach. Chrome skips the proxy for them by default; Playwright turns that off, so Chrome gets this as its bypass list.
 */
export const LOOPBACK_BYPASS = "localhost,*.localhost,127.0.0.1/8,[::1]";

/** True for a URL on this machine itself: localhost, *.localhost, 127.0.0.0/8 or [::1] (LOOPBACK_BYPASS). */
export function isLoopback(url: string): boolean {
  const host = URL.canParse(url) ? new URL(url).hostname : "";
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * SITE_CLI_PROXY's entries, each checked, and one picked by `random`; undefined when unset or blank. An entry that is no
 * proxy URL is an input failure naming its place in the list, never its text.
 */
export function pickProxy(env: Env, random: () => number = Math.random): Proxy | undefined {
  const entries = (env.SITE_CLI_PROXY ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  if (entries.length === 0) return undefined;
  const proxies = entries.map((entry, i) => {
    const proxy = parseEntry(entry);
    if (!proxy) throw new Failure("input", `SITE_CLI_PROXY: entry ${i + 1} of ${entries.length} is no proxy URL; give http://user:password@host:port, https://… or socks5://…, comma-separated`);
    return proxy;
  });
  return proxies[Math.floor(random() * proxies.length)];
}

function parseEntry(entry: string): Proxy | undefined {
  let u: URL;
  try {
    u = new URL(entry);
  } catch {
    return undefined;
  }
  if (!PROTOCOLS.has(u.protocol) || !u.hostname || !["", "/"].includes(u.pathname) || u.search || u.hash) return undefined;
  try {
    return {
      url: entry,
      protocol: u.protocol as Proxy["protocol"],
      host: u.hostname.replace(/^\[(.*)\]$/, "$1"),
      port: Number(u.port || DEFAULT_PORT[u.protocol]),
      ...(u.username && { username: decodeURIComponent(u.username) }),
      ...(u.password && { password: decodeURIComponent(u.password) }),
    };
  } catch {
    return undefined; // a broken %-escape in the sign-in
  }
}

/**
 * Plain fetch through `proxy`: Bun's own proxy option for http(s), the relay for socks5; a loopback URL without it. Its
 * first proxied request notes the proxy's host:port; close() stops a relay it started.
 */
export function proxiedFetch(proxy: Proxy, note: (message: string) => void): { fetch: Fetch; close(): void } {
  let relay: Promise<Relay> | undefined;
  let noted = false;
  return {
    fetch: async (input, init) => {
      if (isLoopback(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)) return fetch(input, init);
      if (!noted) note(`requests go through the proxy ${proxyLabel(proxy)} (SITE_CLI_PROXY)`);
      noted = true;
      return fetch(input, { ...init, proxy: proxy.protocol === "socks5:" ? (await (relay ??= startProxyRelay(proxy))).server : proxy.url });
    },
    close: () => {
      void relay?.then((r) => r.close(), () => {});
      relay = undefined;
    },
  };
}

/** `server`: the relay's http:// URL, with its token as user:password when it has one (never shown in a note or error). */
export type Relay = { server: string; close(): void };

/** Starts a relay to `proxy` on 127.0.0.1 (ports chosen by the system), with a fresh random token unless `token` is false. */
export function startProxyRelay(proxy: Proxy, { token = true }: { token?: boolean } = {}): Promise<Relay> {
  const secret = token ? randomBytes(24).toString("hex") : undefined;
  const expected = secret && Buffer.from(`Basic ${Buffer.from(`relay:${secret}`).toString("base64")}`);
  const signedIn = (headers: string[]) => {
    if (!expected) return true;
    const given = headers.find((l) => /^proxy-authorization:/i.test(l))?.replace(/^[^:]*:\s*/, "").trim();
    const got = Buffer.from(given ?? "");
    return got.length === expected.length && timingSafeEqual(got, expected);
  };
  const sockets = new Set<net.Socket>();
  const keep = (s: net.Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  };
  const server = net.createServer((client) => {
    keep(client);
    client.on("error", () => client.destroy());
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > 64 * 1024) client.destroy(); // no request head that long
        return;
      }
      client.off("data", onData);
      client.pause();
      const rest = head.subarray(end + 4);
      const [first = "", ...headers] = head.subarray(0, end).toString("latin1").split("\r\n");
      const [method = "", target = "", version = "HTTP/1.1"] = first.split(" ");
      const connect = method === "CONNECT";
      if (!signedIn(headers)) return void client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="relay"\r\ncontent-length: 0\r\n\r\n');
      // Neither a sign-in the client sent nor its keep-alive goes on: the relay signs in, once per connection.
      const kept = headers.filter((l) => !/^(proxy-authorization|proxy-connection|connection):/i.test(l));
      if (!connect) kept.push("Connection: close");
      const pipe = (up: net.Socket, ...out: (string | Buffer)[]) => {
        keep(up);
        up.on("error", () => client.destroy());
        client.on("close", () => up.destroy());
        for (const o of out) up.write(o);
        client.pipe(up);
        if (connect) up.pipe(client);
        else closeAfterAnswer(up, client);
        client.resume();
      };
      const refuse = () => client.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n");

      if (proxy.protocol !== "socks5:") {
        if (proxy.username !== undefined || proxy.password !== undefined) {
          kept.unshift(`Proxy-Authorization: Basic ${Buffer.from(`${proxy.username ?? ""}:${proxy.password ?? ""}`).toString("base64")}`);
        }
        const up = proxy.protocol === "https:" ? tls.connect({ host: proxy.host, port: proxy.port, ...(!net.isIP(proxy.host) && { servername: proxy.host }) }) : net.connect(proxy.port, proxy.host);
        up.once("error", refuse);
        up.once(proxy.protocol === "https:" ? "secureConnect" : "connect", () => {
          up.off("error", refuse);
          pipe(up, `${[first, ...kept].join("\r\n")}\r\n\r\n`, rest);
        });
        return;
      }
      // socks5: the relay is the HTTP proxy itself, and asks the SOCKS5 server for the host by name.
      const to = connect ? hostPort(target, 443) : URL.canParse(target) ? new URL(target) : undefined;
      if (!to || (!connect && (to as URL).protocol !== "http:")) return void refuse();
      const host = to.hostname.replace(/^\[(.*)\]$/, "$1");
      const port = Number(to.port || 80);
      socks5Connect(proxy, host, port).then((up) => {
        if (connect) {
          client.write("HTTP/1.1 200 Connection established\r\n\r\n");
          pipe(up, rest);
        } else {
          const u = to as URL;
          pipe(up, `${[`${method} ${u.pathname}${u.search} ${version}`, ...kept].join("\r\n")}\r\n\r\n`, rest);
        }
      }, refuse);
    };
    client.on("data", onData);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      resolve({
        server: `http://${secret ? `relay:${secret}@` : ""}127.0.0.1:${port}`,
        close: () => {
          server.close();
          for (const s of sockets) s.destroy();
        },
      });
    });
  });
}

/**
 * Passes `up`'s answer on to `client` with `Connection: close` in its head, so the client sends no second request on a
 * connection the relay signed in for one request.
 */
function closeAfterAnswer(up: net.Socket, client: net.Socket): void {
  let head = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    up.off("data", onData);
    const lines = head.subarray(0, end).toString("latin1").split("\r\n").filter((l, i) => i === 0 || !/^(connection|proxy-connection|keep-alive):/i.test(l));
    client.write(`${[...lines, "Connection: close"].join("\r\n")}\r\n\r\n`);
    client.write(head.subarray(end + 4));
    up.pipe(client);
  };
  up.on("data", onData);
  up.resume(); // socks5Connect paused it
}

/** A CONNECT target (`host:443`, `[::1]:443`) as a URL's host parts. */
function hostPort(target: string, fallback: number): { hostname: string; port: string } | undefined {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(target);
  return m ? { hostname: m[1]!, port: m[2] ?? String(fallback) } : undefined;
}

/** A connection through the SOCKS5 server `proxy` (RFC 1928, with RFC 1929's user:password when it has one) to host:port. */
function socks5Connect(proxy: Proxy, host: string, port: number): Promise<net.Socket> {
  const signIn = proxy.username !== undefined || proxy.password !== undefined;
  const user = Buffer.from(proxy.username ?? "");
  const pass = Buffer.from(proxy.password ?? "");
  const name = Buffer.from(host);
  return new Promise((resolve, reject) => {
    const up = net.connect(proxy.port, proxy.host);
    let buf = Buffer.alloc(0);
    let step = 0;
    const fail = () => {
      up.destroy();
      reject(new Error("socks5"));
    };
    const ask = () => {
      up.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 0xff])]));
      step = 2;
    };
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (step === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 5 || buf[1] !== (signIn ? 2 : 0)) return fail();
        buf = buf.subarray(2);
        if (!signIn) ask();
        else {
          up.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
          step = 1;
        }
      }
      if (step === 1) {
        if (buf.length < 2) return;
        if (buf[1] !== 0) return fail();
        buf = buf.subarray(2);
        ask();
      }
      if (step === 2) {
        if (buf.length < 5) return;
        if (buf[0] !== 5 || buf[1] !== 0) return fail();
        // VER REP RSV ATYP, the bound address (IPv4, IPv6 or a length-prefixed name), then its port.
        const size = 6 + (buf[3] === 1 ? 4 : buf[3] === 4 ? 16 : buf[4]! + 1);
        if (buf.length < size) return;
        up.off("data", onData);
        up.off("error", fail);
        up.off("close", fail);
        up.pause();
        if (buf.length > size) up.unshift(buf.subarray(size));
        resolve(up);
      }
    };
    up.on("connect", () => up.write(Buffer.from([5, 1, signIn ? 2 : 0])));
    up.on("data", onData);
    up.on("error", fail);
    up.on("close", fail);
  });
}
