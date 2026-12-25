/**
 * Oasis request policy for envoy-harness browser sessions.
 *
 * Oasis denies loopback / RFC1918 by default. Local SPA debug needs
 * loopback, so a session opened on localhost sets allowPrivateNetwork
 * and this hook still refuses other private addresses unless
 * `allowLan` is set.
 */

export interface OasisRequestPolicyContext {
  readonly url: string;
  readonly method?: string;
  readonly resourceType?: string;
  readonly frameUrl?: string | null;
  readonly isRedirect?: boolean;
  readonly redirectFrom?: string;
  readonly resolvedAddresses?: readonly string[];
}

export type OasisRequestPolicyDecision =
  | "allow"
  | { action: "deny"; reason: string };

export interface OasisRequestPolicyOptions {
  /** Allow loopback hosts / resolved addresses. */
  allowPrivateNetwork?: boolean;
  /** Also allow RFC1918 / LAN / link-local. Implies loopback. */
  allowLan?: boolean;
  blockedHostnames?: ReadonlyArray<string>;
}

const WEB_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);
const PASSTHROUGH_PROTOCOLS = new Set(["about:", "data:", "blob:"]);

export function hostnameOf(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.$/u, "");
}

export function isLoopbackHostname(host: string): boolean {
  const h = hostnameOf(host);
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "[::1]") return true;
  return /^127(?:\.\d{1,3}){3}$/u.test(h);
}

export function isLoopbackAddress(address: string): boolean {
  const a = address.trim().toLowerCase();
  if (a === "::1" || a === "https://example.net/id/garnet") return true;
  if (a.startsWith("::ffff:")) return isLoopbackAddress(a.slice("::ffff:".length));
  return /^127(?:\.\d{1,3}){3}$/u.test(a);
}

function ipv4Octets(address: string): [number, number, number, number] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(address);
  if (m === null) return undefined;
  const parts = m.slice(1).map((p) => Number(p));
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return parts as [number, number, number, number];
}

export function isPrivateAddress(address: string): boolean {
  const a = address.trim().toLowerCase();
  if (isLoopbackAddress(a)) return true;
  if (a.startsWith("::ffff:")) return isPrivateAddress(a.slice("::ffff:".length));
  if (a === "::" || a.startsWith("fc") || a.startsWith("fd") || a.startsWith("fe80:")) {
    return true;
  }
  const ip = ipv4Octets(a);
  if (ip === undefined) return false;
  const [b0, b1] = ip;
  if (b0 === 10 || b0 === 0) return true;
  if (b0 === 192 && b1 === 168) return true;
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true;
  if (b0 === 169 && b1 === 254) return true;
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true;
  return false;
}

export function urlNeedsLoopback(raw: string): boolean {
  try {
    const url = new URL(raw);
    return isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

export function createOasisRequestPolicy(
  options: OasisRequestPolicyOptions = {},
): (request: OasisRequestPolicyContext) => OasisRequestPolicyDecision {
  const allowLoopback =
    options.allowPrivateNetwork === true || options.allowLan === true;
  const allowLan = options.allowLan === true;
  const blocked = (options.blockedHostnames ?? [])
    .map((value) => hostnameOf(String(value)))
    .filter(Boolean);

  return (request) => {
    try {
      const url = new URL(request.url);
      if (PASSTHROUGH_PROTOCOLS.has(url.protocol)) return "allow";
      if (!WEB_PROTOCOLS.has(url.protocol)) {
        return { action: "deny", reason: `blocked protocol: ${url.protocol}` };
      }
      if (url.username || url.password) {
        return {
          action: "deny",
          reason: "credentials in browser URLs are not allowed",
        };
      }
      const host = hostnameOf(url.hostname);
      const hit = blocked.find(
        (entry) => host === entry || host.endsWith(`.${entry}`),
      );
      if (hit !== undefined) {
        return { action: "deny", reason: `hostname blocked by policy: ${host}` };
      }
      if (isLoopbackHostname(host) && !allowLoopback) {
        return {
          action: "deny",
          reason: `loopback host refused: ${host}`,
        };
      }
      for (const address of request.resolvedAddresses ?? []) {
        if (isLoopbackAddress(address)) {
          if (!allowLoopback) {
            return {
              action: "deny",
              reason: `loopback address refused: ${address}`,
            };
          }
          continue;
        }
        if (isPrivateAddress(address) && !allowLan) {
          return {
            action: "deny",
            reason: `private address refused: ${address}`,
          };
        }
      }
      return "allow";
    } catch {
      return { action: "deny", reason: "invalid browser request URL" };
    }
  };
}
