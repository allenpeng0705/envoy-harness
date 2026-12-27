#!/usr/bin/env node
/**
 * Merge per-platform manifest.json files from CI artifacts into one release index.
 * Usage: node scripts/merge-runtime-release-manifest.mjs <artifactsRoot> <outManifest>
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [artifactsRoot, outPath] = process.argv.slice(2);
if (!artifactsRoot || !outPath) {
  console.error("usage: merge-runtime-release-manifest.mjs <artifactsRoot> <outManifest>");
  process.exit(2);
}

function findManifests(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) findManifests(p, out);
    else if (name === "manifest.json") out.push(p);
  }
  return out;
}

const paths = findManifests(artifactsRoot);
if (paths.length === 0) {
  console.error("merge-runtime-release-manifest: no manifest.json under", artifactsRoot);
  process.exit(1);
}

/** @type {Record<string, unknown> | null} */
let merged = null;
const artifacts = [];

for (const file of paths.sort()) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  if (!raw.harnessCommit || !Array.isArray(raw.artifacts)) {
    console.warn(`skip invalid manifest ${file}`);
    continue;
  }
  if (!merged) {
    merged = { ...raw, artifacts: [] };
  } else if (merged.harnessCommit !== raw.harnessCommit) {
    console.error(
      `harnessCommit mismatch: ${merged.harnessCommit} vs ${raw.harnessCommit} in ${file}`,
    );
    process.exit(1);
  }
  for (const a of raw.artifacts) {
    if (!a?.fileName) continue;
    if (!artifacts.some((x) => x.fileName === a.fileName)) artifacts.push(a);
  }
}

if (!merged) {
  console.error("merge-runtime-release-manifest: nothing to merge");
  process.exit(1);
}

merged.artifacts = artifacts;
writeFileSync(outPath, `${JSON.stringify(merged, null, 2)}\n`);
console.log(`merged ${artifacts.length} artifact(s) → ${outPath}`);