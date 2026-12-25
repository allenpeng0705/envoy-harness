import { describe, expect, it } from "vitest";

import {
  createOasisRequestPolicy,
  isLoopbackHostname,
  urlNeedsLoopback,
} from "../../src/tools/builtin/browser/request-policy.js";
import {
  collectOasisSnapshotRefs,
  oasisHeadedSupported,
  oasisPlatformSupported,
} from "../../src/tools/builtin/browser/oasis-session.js";

describe("Oasis request policy", () => {
  it("detects loopback debug URLs", () => {
    expect(urlNeedsLoopback("http://localhost:5173/")).toBe(true);
    expect(urlNeedsLoopback("http://127.0.0.1:3000/app")).toBe(true);
    expect(isLoopbackHostname("example.com")).toBe(false);
    expect(urlNeedsLoopback("https://example.com")).toBe(false);
  });

  it("denies credentials, file URLs, and loopback unless allowed", () => {
    const deny = createOasisRequestPolicy();
    expect(deny({ url: "https://user:pass@example.com/" })).toEqual({
      action: "deny",
      reason: "credentials in browser URLs are not allowed",
    });
    expect(deny({ url: "file:///etc/passwd" })).toMatchObject({ action: "deny" });
    expect(deny({ url: "http://127.0.0.1:5173/" })).toMatchObject({
      action: "deny",
    });
    expect(deny({ url: "https://example.com/" })).toBe("allow");
  });

  it("allows loopback for local SPA debug and still blocks LAN IPs", () => {
    const local = createOasisRequestPolicy({ allowPrivateNetwork: true });
    expect(local({ url: "http://localhost:5173/" })).toBe("allow");
    expect(
      local({
        url: "http://cdn.example/",
        resolvedAddresses: ["127.0.0.1"],
      }),
    ).toBe("allow");
    expect(
      local({
        url: "http://internal.example/",
        resolvedAddresses: ["192.168.1.9"],
      }),
    ).toMatchObject({ action: "deny" });
  });
});

describe("Oasis runtime request policy", () => {
  it("denies private hosts unless allowPrivateNetwork is set", async () => {
    const { createOasisRequestPolicy } = await import(
      "../../src/tools/builtin/browser/oasis-runtime/request-policy.mjs"
    );
    const deny = createOasisRequestPolicy();
    expect(deny({ url: "http://localhost:5173/" })).toMatchObject({
      action: "deny",
    });
    expect(deny({ url: "http://10.0.0.4/" })).toMatchObject({ action: "deny" });
    expect(deny({ url: "https://example.com/" })).toBe("allow");
    const allow = createOasisRequestPolicy({ allowPrivateNetwork: true });
    expect(allow({ url: "http://localhost:5173/" })).toBe("allow");
    expect(allow({ url: "http://192.168.1.9/" })).toBe("allow");
  });
});

describe("Oasis snapshot refs + platform", () => {
  it("collects interactive SDL handles", () => {
    const refs = collectOasisSnapshotRefs([
      { handle: "@e1", kind: "HEADING", name: "Hi" },
      { handle: "@e2", kind: "BUTTON", name: "Go" },
      { handle: "@e3", kind: "INPUT", name: "Name" },
    ]);
    expect(refs.map((r) => r.ref)).toEqual(["@e2", "@e3"]);
  });

  it("reports current host support without throwing", () => {
    expect(typeof oasisPlatformSupported()).toBe("boolean");
    expect(typeof oasisHeadedSupported()).toBe("boolean");
  });
});
