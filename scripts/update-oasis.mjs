/**
 * Pin envoy-harness to the newest published Oasis packages and install them.
 *
 * Usage:
 *   node scripts/update-oasis.mjs
 *   node scripts/update-oasis.mjs --dry-run
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  OASIS_BROWSER_PACKAGE,
  OASIS_PLAYWRIGHT_PACKAGE,
} from "./oasis-packages.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = path.join(root, "packages", "envoy-harness", "package.json");
const dryRun = process.argv.includes("--dry-run");

function npmLatest(name) {
  const out = execFileSync(
    "npm",
    ["view", name, "version", "--registry", "https://registry.npmjs.org"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      shell: process.platform === "win32",
    },
  ).trim();
  const version = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1);
  if (!version) throw new Error(`npm view ${name} version returned no version`);
  return version;
}

function setExact(manifest, name, version, groups) {
  for (const group of groups) {
    if (manifest[group]?.[name] !== undefined) manifest[group][name] = version;
  }
}

const latestBrowser = npmLatest(OASIS_BROWSER_PACKAGE);
const latestPlaywright = npmLatest(OASIS_PLAYWRIGHT_PACKAGE);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const beforeBrowser =
  manifest.dependencies?.[OASIS_BROWSER_PACKAGE] ??
  manifest.optionalDependencies?.[OASIS_BROWSER_PACKAGE] ??
  "(missing)";
const beforePlaywright =
  manifest.optionalDependencies?.[OASIS_PLAYWRIGHT_PACKAGE] ??
  manifest.dependencies?.[OASIS_PLAYWRIGHT_PACKAGE] ??
  "(missing)";

console.log(
  `oasis: ${OASIS_BROWSER_PACKAGE} ${beforeBrowser} → ${latestBrowser}; ` +
    `${OASIS_PLAYWRIGHT_PACKAGE} ${beforePlaywright} → ${latestPlaywright}` +
    (dryRun ? " (dry-run)" : ""),
);

if (dryRun) process.exit(0);

manifest.dependencies ??= {};
manifest.optionalDependencies ??= {};
manifest.peerDependencies ??= {};
manifest.devDependencies ??= {};

manifest.dependencies[OASIS_BROWSER_PACKAGE] = latestBrowser;
delete manifest.optionalDependencies[OASIS_BROWSER_PACKAGE];
manifest.optionalDependencies[OASIS_PLAYWRIGHT_PACKAGE] = latestPlaywright;
manifest.peerDependencies[OASIS_BROWSER_PACKAGE] = latestBrowser;
manifest.peerDependencies[OASIS_PLAYWRIGHT_PACKAGE] = latestPlaywright;
manifest.devDependencies[OASIS_BROWSER_PACKAGE] = latestBrowser;
manifest.devDependencies[OASIS_PLAYWRIGHT_PACKAGE] = latestPlaywright;
setExact(manifest, OASIS_BROWSER_PACKAGE, latestBrowser, [
  "dependencies",
  "peerDependencies",
  "devDependencies",
]);
setExact(manifest, OASIS_PLAYWRIGHT_PACKAGE, latestPlaywright, [
  "optionalDependencies",
  "peerDependencies",
  "devDependencies",
]);

writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

execFileSync("pnpm", ["install"], {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32",
  env: (() => {
    const env = { ...process.env };
    delete env.CI;
    return env;
  })(),
});

execFileSync(process.execPath, [path.join(root, "scripts", "check-oasis-latest.mjs")], {
  cwd: root,
  stdio: "inherit",
});
