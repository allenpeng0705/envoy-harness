import { describe, expect, it } from "vitest";

import {
  ED25519_SIG_PREFIX,
  canonicalEntryPayload,
  generateOwnerKeyPair,
  publicKeyFromPrivate,
  signEntry,
  verifyEntrySignature,
  verifyEd25519,
} from "../../src/index.js";

describe("Ed25519 owner scoreboard signatures", () => {
  it("signs and verifies with ed25519 prefix when key provided", async () => {
    const keys = generateOwnerKeyPair();
    const base = {
      version: 1,
      hypothesis: "keep non-empty",
      rulesetHash: "abc",
      meanScore: 0.8,
      passRateBefore: 0.5,
      passRateAfter: 0.8,
      nRuns: 4,
      status: "kept" as const,
      createdAt: "2026-08-18T00:00:00.000Z",
      ruleNames: ["non-empty-content"],
    };
    const sig = await signEntry(base, { privateKeyPem: keys.privateKeyPem });
    expect(sig.startsWith(ED25519_SIG_PREFIX)).toBe(true);

    const entry = { ...base, ownerSignature: sig };
    expect(
      await verifyEntrySignature(entry, { publicKeyPem: keys.publicKeyPem }),
    ).toBe(true);
    expect(
      await verifyEntrySignature(entry, {
        publicKeyPem: generateOwnerKeyPair().publicKeyPem,
      }),
    ).toBe(false);
  });

  it("still verifies legacy sha256 signatures without a key", async () => {
    const base = {
      version: 2,
      hypothesis: "legacy",
      rulesetHash: "h",
      meanScore: 0.1,
      passRateBefore: 0.1,
      passRateAfter: 0.1,
      nRuns: 1,
      status: "reverted" as const,
      createdAt: "2026-08-18T00:00:00.000Z",
    };
    // Force legacy path by not passing a key and clearing env.
    const prevPem = process.env["ENVOY_OWNER_PRIVATE_KEY_PEM"];
    const prevPath = process.env["ENVOY_OWNER_KEY_PATH"];
    delete process.env["ENVOY_OWNER_PRIVATE_KEY_PEM"];
    delete process.env["ENVOY_OWNER_KEY_PATH"];
    try {
      const sig = await signEntry(base);
      expect(sig.startsWith(ED25519_SIG_PREFIX)).toBe(false);
      expect(sig).toMatch(/^[a-f0-9]{64}$/);
      expect(
        await verifyEntrySignature({ ...base, ownerSignature: sig }),
      ).toBe(true);
      expect(
        await verifyEntrySignature({
          ...base,
          ownerSignature: sig,
          hypothesis: "tampered",
        }),
      ).toBe(false);
    } finally {
      if (prevPem !== undefined) process.env["ENVOY_OWNER_PRIVATE_KEY_PEM"] = prevPem;
      if (prevPath !== undefined) process.env["ENVOY_OWNER_KEY_PATH"] = prevPath;
    }
  });

  it("derives public key from private", () => {
    const keys = generateOwnerKeyPair();
    expect(publicKeyFromPrivate(keys.privateKeyPem)).toBe(keys.publicKeyPem);
  });

  it("canonical payload is stable for verifyEd25519", async () => {
    const { signEd25519 } = await import("../../src/scoreboard/owner-key.js");
    const keys = generateOwnerKeyPair();
    const base = {
      version: 1,
      hypothesis: "x",
      rulesetHash: "h",
      meanScore: 0,
      passRateBefore: 0,
      passRateAfter: 0,
      nRuns: 0,
      status: "reverted" as const,
      createdAt: "2026-08-18T00:00:00.000Z",
    };
    const canonical = canonicalEntryPayload(base);
    const sig = signEd25519(canonical, keys.privateKeyPem);
    expect(verifyEd25519(canonical, sig, keys.publicKeyPem)).toBe(true);
  });
});
