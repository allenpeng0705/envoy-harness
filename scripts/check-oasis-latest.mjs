/**
 * Fail when envoy-harness is not pinned to the newest published Oasis packages.
 *
 * Usage: node scripts/check-oasis-latest.mjs
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  OASIS_BROWSER_PACKAGE,
  OASIS_PLAYWRIGHT_PACKAGE,
  oasisNativePackageName,
} from "./oasis-packages.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = path.join(root, "packages", "envoy-harness", "package.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

function npmLatest(name) {
  const out = execFileSync(
    "npm",
    ["view", name, "version", "--registry", "https://registry.npmjs.org"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    },
  ).trim();
  const version = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1);
  if (!version) {
    throw new Error(`npm view ${name} version returned no version`);
  }
  return version;
}

function declared(name) {
  return (
    manifest.dependencies?.[name] ??
    manifest.optionalDependencies?.[name] ??
    manifest.devDependencies?.[name]
  );
}

const problems = [];
const latestBrowser = npmLatest(OASIS_BROWSER_PACKAGE);
const latestPlaywright = npmLatest(OASIS_PLAYWRIGHT_PACKAGE);
const pinnedBrowser = declared(OASIS_BROWSER_PACKAGE);
const pinnedPlaywright = declared(OASIS_PLAYWRIGHT_PACKAGE);

if (manifest.dependencies?.[OASIS_BROWSER_PACKAGE] !== latestBrowser) {
  problems.push(
    `${OASIS_BROWSER_PACKAGE} must be a production dependency pinned to latest ` +
      `(want ${latestBrowser}, package.json dependencies has ${JSON.stringify(manifest.dependencies?.[OASIS_BROWSER_PACKAGE])}).`,
  );
}
if (pinnedBrowser !== latestBrowser) {
  problems.push(
    `${OASIS_BROWSER_PACKAGE} is ${JSON.stringify(pinnedBrowser)}, npm latest is ${latestBrowser}.`,
  );
}
if (pinnedPlaywright !== latestPlaywright) {
  problems.push(
    `${OASIS_PLAYWRIGHT_PACKAGE} is ${JSON.stringify(pinnedPlaywright)}, npm latest is ${latestPlaywright}.`,
  );
}
if (manifest.peerDependencies?.[OASIS_BROWSER_PACKAGE] !== latestBrowser) {
  problems.push(
    `peerDependencies.${OASIS_BROWSER_PACKAGE} must match latest ${latestBrowser}.`,
  );
}
if (manifest.peerDependencies?.[OASIS_PLAYWRIGHT_PACKAGE] !== latestPlaywright) {
  problems.push(
    `peerDependencies.${OASIS_PLAYWRIGHT_PACKAGE} must match latest ${latestPlaywright}.`,
  );
}

const require = createRequire(manifestPath);
let browserManifest;
try {
  browserManifest = require.resolve(`${OASIS_BROWSER_PACKAGE}/package.json`);
  const installed = require(browserManifest).version;
  if (installed !== latestBrowser) {
    problems.push(
      `installed ${OASIS_BROWSER_PACKAGE} is ${installed}, npm latest is ${latestBrowser}. Run node scripts/update-oasis.mjs`,
    );
  }
} catch (error) {
  problems.push(
    `${OASIS_BROWSER_PACKAGE} is not installed beside envoy-harness (${error instanceof Error ? error.message : error}).`,
  );
}

const nativeName = oasisNativePackageName();
if (nativeName && browserManifest) {
  try {
    createRequire(browserManifest).resolve(`${nativeName}/package.json`);
  } catch {
    problems.push(
      `${nativeName} is not installed. Oasis native runtime must ship with the harness on this platform.`,
    );
  }
}

if (problems.length > 0) {
  console.error("envoy-harness is not on the newest Oasis browser:\n");
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error("\nFix: node scripts/update-oasis.mjs");
  process.exit(1);
}

console.log(
  `Oasis OK — ${OASIS_BROWSER_PACKAGE}@${latestBrowser}, ${OASIS_PLAYWRIGHT_PACKAGE}@${latestPlaywright}` +
    (nativeName ? `, ${nativeName}` : ""),
);
