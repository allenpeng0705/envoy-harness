/**
 * Owner Ed25519 key helpers for scoreboard signing (§13.1).
 *
 * Uses Node `crypto` only — no `@envoymesh/identity` dependency in
 * package1. Compatible with PEM keys produced by that package.
 *
 * Resolution order for private key:
 * 1. Explicit PEM / path passed by caller
 * 2. `ENVOY_OWNER_PRIVATE_KEY_PEM`
 * 3. `ENVOY_OWNER_KEY_PATH` (PKCS#8 PEM file)
 *
 * Public key for verify:
 * 1. Explicit PEM
 * 2. `ENVOY_OWNER_PUBLIC_KEY_PEM`
 * 3. `ENVOY_OWNER_PUB_PATH`
 * 4. Derived from private key when available
 */

import { promises as fs } from "node:fs";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

export const ED25519_SIG_PREFIX = "ed25519:";

export interface OwnerKeyPair {
  privateKeyPem: string;
  publicKeyPem: string;
}

/** Generate a fresh Ed25519 owner key pair (PEM). */
export function generateOwnerKeyPair(): OwnerKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

/** Sign UTF-8 bytes with an Ed25519 private PEM. Returns base64. */
export function signEd25519(
  message: string | Buffer,
  privateKeyPem: string,
): string {
  const key = createPrivateKey(privateKeyPem);
  assertEd25519(key, "private");
  const sig = sign(null, Buffer.isBuffer(message) ? message : Buffer.from(message, "utf8"), key);
  return sig.toString("base64");
}

/** Verify an Ed25519 base64 signature. */
export function verifyEd25519(
  message: string | Buffer,
  signatureBase64: string,
  publicKeyPem: string,
): boolean {
  try {
    const key = createPublicKey(publicKeyPem);
    assertEd25519(key, "public");
    return verify(
      null,
      Buffer.isBuffer(message) ? message : Buffer.from(message, "utf8"),
      key,
      Buffer.from(signatureBase64, "base64"),
    );
  } catch {
    return false;
  }
}

function assertEd25519(key: KeyObject, kind: string): void {
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`owner key must be ed25519 (${kind} key is ${key.asymmetricKeyType ?? "unknown"})`);
  }
}

/** Derive SPKI public PEM from a PKCS#8 private PEM. */
export function publicKeyFromPrivate(privateKeyPem: string): string {
  const priv = createPrivateKey(privateKeyPem);
  assertEd25519(priv, "private");
  return createPublicKey(priv)
    .export({ type: "spki", format: "pem" })
    .toString();
}

/**
 * Resolve the owner private key from env / explicit override.
 * Returns `undefined` when none configured (callers fall back to SHA-256).
 */
export async function resolveOwnerPrivateKeyPem(
  override?: string | { path?: string; pem?: string },
): Promise<string | undefined> {
  if (typeof override === "string" && override.trim().length > 0) {
    if (override.includes("BEGIN")) return override;
    try {
      return await fs.readFile(override, "utf8");
    } catch {
      return undefined;
    }
  }
  if (override && typeof override === "object") {
    if (override.pem !== undefined && override.pem.length > 0) return override.pem;
    if (override.path !== undefined && override.path.length > 0) {
      try {
        return await fs.readFile(override.path, "utf8");
      } catch {
        return undefined;
      }
    }
  }
  const envPem = process.env["ENVOY_OWNER_PRIVATE_KEY_PEM"];
  if (envPem !== undefined && envPem.trim().length > 0) return envPem;
  const envPath = process.env["ENVOY_OWNER_KEY_PATH"];
  if (envPath !== undefined && envPath.trim().length > 0) {
    try {
      return await fs.readFile(envPath, "utf8");
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Resolve owner public key for verification. */
export async function resolveOwnerPublicKeyPem(
  override?: string | { path?: string; pem?: string },
  privateKeyPem?: string,
): Promise<string | undefined> {
  if (typeof override === "string" && override.trim().length > 0) {
    return override.includes("BEGIN")
      ? override
      : await fs.readFile(override, "utf8");
  }
  if (override && typeof override === "object") {
    if (override.pem !== undefined && override.pem.length > 0) return override.pem;
    if (override.path !== undefined && override.path.length > 0) {
      return fs.readFile(override.path, "utf8");
    }
  }
  const envPem = process.env["ENVOY_OWNER_PUBLIC_KEY_PEM"];
  if (envPem !== undefined && envPem.trim().length > 0) return envPem;
  const envPath = process.env["ENVOY_OWNER_PUB_PATH"];
  if (envPath !== undefined && envPath.trim().length > 0) {
    try {
      return await fs.readFile(envPath, "utf8");
    } catch {
      // fall through
    }
  }
  if (privateKeyPem !== undefined) {
    try {
      return publicKeyFromPrivate(privateKeyPem);
    } catch {
      return undefined;
    }
  }
  return undefined;
}
