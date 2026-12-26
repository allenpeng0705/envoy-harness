import { lookup } from "node:dns/promises";
import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";

/**
 * The official MCP server only offers an all-or-nothing private-network flag.
 * This proxy lets one session reach explicitly selected loopback development
 * servers while keeping every other private destination blocked.
 */
export interface OasisLocalProxy {
  readonly url: string;
  allow(url: string): void;
  allows(url: string): boolean;
  close(): Promise<void>;
}

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(address, prefix, "ipv4");
}

const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new net.BlockList();
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  blockedV6.addSubnet(address, prefix, "ipv6");
}

function bareHost(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
}

function isLoopbackHost(host: string): boolean {
  const h = bareHost(host);
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" ||
    (net.isIPv4(h) && h.startsWith("127."));
}

function isLoopbackAddress(address: string): boolean {
  return address === "::1" || (net.isIPv4(address) && address.startsWith("127."));
}

function isPublicAddress(address: string): boolean {
  if (net.isIPv4(address)) return !blocked.check(address, "ipv4");
  if (net.isIPv6(address)) {
    return globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
  }
  return false;
}

function authority(url: URL): string {
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  const port = url.port || (secure ? "443" : "80");
  return `${bareHost(url.hostname)}|${port}`;
}

/** Return a canonical local development URL, rejecting LAN and other private hosts. */
export function localDevelopmentUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Local development access requires an HTTP or HTTPS URL.");
  }
  if (url.username || url.password) {
    throw new Error("Browser URLs must not contain credentials.");
  }
  if (!isLoopbackHost(url.hostname)) {
    throw new Error("Local development access is limited to localhost and loopback addresses.");
  }
  return url;
}

class Denied extends Error {}

export async function startOasisLocalProxy(
  blockedHostnames: ReadonlyArray<string> = [],
): Promise<OasisLocalProxy> {
  const grants = new Set<string>();
  const sockets = new Set<Duplex>();
  let closed = false;
  const deniedHosts = blockedHostnames.map((h) => bareHost(h.trim())).filter(Boolean);

  const isBlocked = (host: string): boolean => {
    const h = bareHost(host);
    return deniedHosts.some((entry) => h === entry || h.endsWith(`.${entry}`));
  };

  const track = (socket: Duplex): void => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    if (closed) socket.destroy();
  };

  async function destination(url: URL, tunnel: boolean): Promise<{ addresses: string[]; port: number }> {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Denied(`blocked protocol: ${url.protocol}`);
    }
    if (url.username || url.password) throw new Denied("credentials in browser URLs are not allowed");
    const host = bareHost(url.hostname);
    if (isBlocked(host)) throw new Denied(`hostname blocked by policy: ${host}`);
    const key = authority(url);
    const granted = tunnel
      ? grants.has(`http|${key}`) || grants.has(`https|${key}`)
      : grants.has(`${url.protocol === "https:" ? "https" : "http"}|${key}`);
    const port = Number(key.slice(key.lastIndexOf("|") + 1));
    const addresses = net.isIP(host)
      ? [host]
      : (await lookup(host, { all: true })).map((entry) => entry.address);
    if (addresses.length === 0) throw new Denied(`could not resolve ${host}`);
    for (const address of addresses) {
      if (granted) {
        if (!isLoopbackAddress(address)) {
          throw new Denied(`local development host resolved to a non-loopback address: ${host}`);
        }
      } else if (!isPublicAddress(address)) {
        throw new Denied(`private host refused: ${host}`);
      }
    }
    return { addresses, port };
  }

  async function connect(url: URL, tunnel: boolean): Promise<net.Socket> {
    const { addresses, port } = await destination(url, tunnel);
    let lastError: unknown;
    for (const address of addresses) {
      if (closed) throw new Error("Oasis proxy is closed");
      try {
        return await new Promise<net.Socket>((resolve, reject) => {
          const socket = net.connect({ host: address, port });
          track(socket);
          const fail = (error: Error): void => {
            socket.destroy();
            reject(error);
          };
          socket.once("error", fail);
          socket.setTimeout(30_000, () => fail(new Error("connection timed out")));
          socket.once("connect", () => {
            socket.off("error", fail);
            socket.setTimeout(0);
            resolve(socket);
          });
        });
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error("could not connect");
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      let url: URL;
      try {
        url = new URL(req.url ?? "");
        if (url.protocol !== "http:") throw new Denied(`blocked protocol: ${url.protocol}`);
        const socket = await connect(url, false);
        if (res.destroyed) {
          socket.destroy();
          return;
        }
        const headers: http.OutgoingHttpHeaders = { ...req.headers, host: url.host };
        delete headers["proxy-authorization"];
        delete headers["proxy-connection"];
        headers.connection = "close";
        const upstream = http.request({
          method: req.method,
          path: `${url.pathname}${url.search}`,
          headers,
          createConnection: () => socket,
        });
        upstream.on("response", (response) => {
          res.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(res);
          response.on("error", () => res.destroy());
        });
        upstream.on("error", (error) => {
          if (!res.headersSent) res.writeHead(502);
          res.end(error.message);
        });
        res.on("close", () => {
          upstream.destroy();
          socket.destroy();
        });
        req.pipe(upstream);
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(error instanceof Denied ? 403 : 502, { "content-type": "text/plain" });
        }
        res.end(error instanceof Error ? error.message : String(error));
      }
    })();
  });

  server.on("connection", track);

  server.on("connect", (req, client: Duplex, head: Buffer) => {
    void (async () => {
      try {
        const target = req.url ?? "";
        const url = new URL(`https://${target}`);
        if (!target || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
          throw new Denied("invalid proxy tunnel");
        }
        const socket = await connect(url, true);
        if (client.destroyed) {
          socket.destroy();
          return;
        }
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) socket.write(head);
        socket.pipe(client);
        client.pipe(socket);
        client.once("close", () => socket.destroy());
        socket.once("close", () => client.destroy());
      } catch (error) {
        const status = error instanceof Denied ? "403 Forbidden" : "502 Bad Gateway";
        client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      }
    })();
  });

  server.on("upgrade", (req, client: Duplex, head: Buffer) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "");
        if (url.protocol === "ws:") url.protocol = "http:";
        if (url.protocol !== "http:") throw new Denied(`blocked protocol: ${url.protocol}`);
        const socket = await connect(url, false);
        if (client.destroyed) {
          socket.destroy();
          return;
        }
        const lines = [`${req.method ?? "GET"} ${url.pathname}${url.search} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const name = req.rawHeaders[i]!;
          const lower = name.toLowerCase();
          if (lower === "host" || lower === "proxy-authorization" || lower === "proxy-connection") continue;
          lines.push(`${name}: ${req.rawHeaders[i + 1]!}`);
        }
        lines.push(`Host: ${url.host}`, "", "");
        socket.write(lines.join("\r\n"));
        if (head.length) socket.write(head);
        socket.pipe(client);
        client.pipe(socket);
        client.once("close", () => socket.destroy());
        socket.once("close", () => client.destroy());
      } catch (error) {
        const status = error instanceof Denied ? "403 Forbidden" : "502 Bad Gateway";
        client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Oasis proxy did not start");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    allow(raw) {
      const url = localDevelopmentUrl(raw);
      if (isBlocked(url.hostname)) throw new Error(`hostname blocked by policy: ${url.hostname}`);
      grants.add(`${url.protocol === "https:" ? "https" : "http"}|${authority(url)}`);
    },
    allows(raw) {
      try {
        const url = localDevelopmentUrl(raw);
        return !isBlocked(url.hostname) &&
          grants.has(`${url.protocol === "https:" ? "https" : "http"}|${authority(url)}`);
      } catch {
        return false;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
