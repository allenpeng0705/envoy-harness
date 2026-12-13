/**
 * Opt-in credential / secret path denials under otherwise-writable roots.
 * Codex Seatbelt `protect_credential_files` analogue — pathname deny, not
 * a replacement for OS sandbox.
 */

import * as path from "node:path";

import { tokenizeShellCommand } from "../permissions/bash/tokenize.js";

/**
 * Basename / path fragments that must not be read or written by tools.
 * `.ssh` / `.gnupg` match the directory and any nested path (config, keys).
 */
export const CREDENTIAL_PATH_DENY =
  /(^|\/)(\.env(\..+)?|\.npmrc|\.pypirc|credentials(\.json)?|id_rsa|id_ed25519|id_ecdsa|\.ssh(\/.*)?|\.gnupg(\/.*)?|\.aws\/credentials|\.docker\/config\.json|secrets?\.(json|yaml|yml|toml))$/i;

const SHELL_BINARIES = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "ash",
  "ksh",
]);

export function isCredentialPathDenied(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return CREDENTIAL_PATH_DENY.test(normalized);
}

export function credentialPathDenyMessage(filePath: string): string {
  return (
    `refused: '${filePath}' looks like a credential/secret file. ` +
    "Writing or reading secret material through agent tools is blocked " +
    "(opt-in protect_credential_files). Use a dedicated secret store."
  );
}

/**
 * Scan shell argv for credential-looking path tokens (bash opt-in gate).
 * Recurses into `bash|sh|zsh|… -c '…'` script bodies so nested
 * `bash -c 'cat .env'` cannot bypass the top-level argv check.
 * Returns a deny message for the first match, or `undefined`.
 */
export function bashCredentialPathDeny(
  argv: ReadonlyArray<string>,
  cwd: string,
  depth = 0,
): string | undefined {
  if (depth > 4) return undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    // `bash -c SCRIPT`, `bash -xc SCRIPT`, `bash -x -c SCRIPT`, etc.
    if (shellCFlagConsumesScript(arg) && i + 1 < argv.length) {
      const shellIdx = findPrecedingShellBinary(argv, i);
      if (shellIdx !== undefined) {
        const script = argv[i + 1]!;
        const nested = bashCredentialPathDeny(
          tokenizeShellCommand(script),
          cwd,
          depth + 1,
        );
        if (nested !== undefined) return nested;
        // Skip the script token; do not treat it as a path.
        i += 1;
        continue;
      }
    }
    if (!looksLikePathArg(arg) || arg.startsWith("-")) continue;
    const resolved = arg.startsWith("~")
      ? expandTilde(arg)
      : path.resolve(cwd, arg);
    if (isCredentialPathDenied(resolved)) {
      return credentialPathDenyMessage(resolved);
    }
  }
  return undefined;
}

/**
 * Shell `-c` / `-lc` / compound short flags that include `c` and take a
 * script operand (`-ec`, `-xc`, `-cl`). Not `grep -c` (no preceding shell).
 */
function shellCFlagConsumesScript(arg: string): boolean {
  if (arg === "-c" || arg === "-lc") return true;
  if (!arg.startsWith("-") || arg.startsWith("--")) return false;
  // Short-option cluster containing `c` (bash -ec / -xc / -cl).
  return /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg);
}

function isShellBinary(arg: string): boolean {
  return SHELL_BINARIES.has(path.basename(arg));
}

/**
 * Walk left from a `-c` flag over intervening shell options
 * (`-x`, `+x`, `-e`, `-o errexit`, …) to find the shell binary.
 */
function findPrecedingShellBinary(
  argv: ReadonlyArray<string>,
  cFlagIndex: number,
): number | undefined {
  let i = cFlagIndex - 1;
  while (i >= 0) {
    const tok = argv[i]!;
    if (isShellBinary(tok)) return i;
    // Bash/set-style short options: `-x`, `+x`, `-o`, `+o`, …
    if (isShellOptionToken(tok)) {
      i -= 1;
      continue;
    }
    // Option value for a prior flag (e.g. `-o errexit`) — keep scanning.
    if (
      i > 0 &&
      isShellOptionToken(argv[i - 1]!) &&
      !isShellBinary(argv[i - 1]!)
    ) {
      i -= 1;
      continue;
    }
    return undefined;
  }
  return undefined;
}

function isShellOptionToken(tok: string): boolean {
  return tok.startsWith("-") || tok.startsWith("+");
}

function looksLikePathArg(arg: string): boolean {
  return (
    arg.startsWith("/") ||
    arg.startsWith("~") ||
    arg.startsWith(".") ||
    arg.includes("/")
  );
}

function expandTilde(arg: string): string {
  if (arg === "~") return process.env["HOME"] ?? arg;
  if (arg.startsWith("~/")) {
    const home = process.env["HOME"];
    return home !== undefined ? path.join(home, arg.slice(2)) : arg;
  }
  return arg;
}
