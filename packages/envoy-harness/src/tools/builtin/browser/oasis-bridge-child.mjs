/**
 * Oasis + Playwright CDP bridge child.
 *
 * Launches Oasis with a request policy, then exposes the same browser
 * through startPlaywrightCdpServer so playwright-core can connectOverCDP.
 * Parent process stays free of Oasis VM-module requirements.
 */
import * as Oasis from "@oasiswww/browser";
import { startPlaywrightCdpServer } from "@oasiswww/playwright";

let session;
let server;
let closing = false;

function hostnameOf(raw) {
  return String(raw).trim().toLowerCase().replace(/\.$/u, "");
}

function isLoopbackHostname(host) {
  const h = hostnameOf(host);
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "[::1]") return true;
  return /^127(?:\.\d{1,3}){3}$/u.test(h);
}

function isLoopbackAddress(address) {
  const a = String(address).trim().toLowerCase();
  if (a === "::1" || a === "https://example.net/id/garnet") return true;
  if (a.startsWith("::ffff:")) return isLoopbackAddress(a.slice("::ffff:".length));
  return /^127(?:\.\d{1,3}){3}$/u.test(a);
}

function ipv4Octets(address) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(address);
  if (!m) return undefined;
  const parts = m.slice(1).map((p) => Number(p));
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return parts;
}

function isPrivateAddress(address) {
  const a = String(address).trim().toLowerCase();
  if (isLoopbackAddress(a)) return true;
  if (a.startsWith("::ffff:")) return isPrivateAddress(a.slice("::ffff:".length));
  if (a === "::" || a.startsWith("fc") || a.startsWith("fd") || a.startsWith("fe80:")) {
    return true;
  }
  const ip = ipv4Octets(a);
  if (!ip) return false;
  const [b0, b1] = ip;
  if (b0 === 10 || b0 === 0) return true;
  if (b0 === 192 && b1 === 168) return true;
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true;
  if (b0 === 169 && b1 === 254) return true;
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true;
  return false;
}

function createRequestPolicy(options) {
  const allowLoopback =
    options.allowPrivateNetwork === true || options.allowLan === true;
  const allowLan = options.allowLan === true;
  const blocked = (Array.isArray(options.blockedHostnames) ? options.blockedHostnames : [])
    .map((value) => hostnameOf(value))
    .filter(Boolean);
  const web = new Set(["http:", "https:", "ws:", "wss:"]);
  const pass = new Set(["about:", "data:", "blob:"]);

  return (request) => {
    try {
      const url = new URL(request.url);
      if (pass.has(url.protocol)) return "allow";
      if (!web.has(url.protocol)) {
        return { action: "deny", reason: `blocked protocol: ${url.protocol}` };
      }
      if (url.username || url.password) {
        return { action: "deny", reason: "credentials in browser URLs are not allowed" };
      }
      const host = hostnameOf(url.hostname);
      const hit = blocked.find((entry) => host === entry || host.endsWith(`.${entry}`));
      if (hit !== undefined) {
        return { action: "deny", reason: `hostname blocked by policy: ${host}` };
      }
      if (isLoopbackHostname(host) && !allowLoopback) {
        return { action: "deny", reason: `loopback host refused: ${host}` };
      }
      for (const address of request.resolvedAddresses ?? []) {
        if (isLoopbackAddress(address)) {
          if (!allowLoopback) {
            return { action: "deny", reason: `loopback address refused: ${address}` };
          }
          continue;
        }
        if (isPrivateAddress(address) && !allowLan) {
          return { action: "deny", reason: `private address refused: ${address}` };
        }
      }
      return "allow";
    } catch {
      return { action: "deny", reason: "invalid browser request URL" };
    }
  };
}

async function cleanup() {
  if (closing) return;
  closing = true;
  try {
    await server?.close();
  } catch {}
  try {
    await session?.close();
  } catch {}
}

async function shutdown() {
  await cleanup();
  process.exit(0);
}

try {
  const raw = process.env.OASIS_BRIDGE_OPTIONS;
  if (!raw) throw new Error("OASIS_BRIDGE_OPTIONS is required");
  const options = JSON.parse(raw);
  const requestPolicy = createRequestPolicy(options);
  session = await Oasis.launch({
    headless: options.headless !== false,
    viewport: options.viewport ?? { width: 1280, height: 800 },
    allowPrivateNetwork:
      options.allowPrivateNetwork === true || options.allowLan === true,
    requestPolicy,
  });
  if (!session.browser) {
    throw new Error(
      "Oasis SDK session does not expose its runtime browser for the Playwright bridge",
    );
  }
  server = await startPlaywrightCdpServer({ browser: session.browser, port: 0 });
  const info = server.getInfo();
  process.stdout.write(
    JSON.stringify({
      ready: true,
      wsEndpoint: info.browserWsUrl,
      httpBaseUrl: info.httpBaseUrl,
    }) + "\n",
  );
  process.stdin.resume();
  process.stdin.on("end", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} catch (error) {
  process.stderr.write(`${error?.stack ?? error}\n`);
  await cleanup();
  process.exit(1);
}
