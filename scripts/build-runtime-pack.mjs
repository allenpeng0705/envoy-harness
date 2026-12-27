#!/usr/bin/env node
/**
 * Build a browser runtime OTA pack — same runnable tree as EnvoyCoder `packHarnessForInstaller`.
 * Spec: EnvoyHome design_doc/agreed/Browser-Runtime-OTA.md
 *
 * Usage:
 *   pnpm install && pnpm run build
 *   node scripts/build-runtime-pack.mjs [--out dist/runtime-pack]
 */

import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { oasisNativePackageName } from "./oasis-packages.mjs";
import {
  missingOasisDistFiles,
  missingOasisSkills,
  oasisRuntimeProblem,
  resolveOasisRuntime,
} from "./lib/oasis-runtime-pack.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const harnessPkgDir = join(root, "packages", "envoy-harness");
const processRoot = join(root, "packages", "envoy-process");
const OASIS_RUNTIME_PACKAGES = ["@oasiswww/browser", "@oasiswww/playwright", "playwright-core"];

const args = process.argv.slice(2);
let outRoot = join(root, "dist", "runtime-pack");
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--out" && args[i + 1]) {
    outRoot = args[++i];
    continue;
  }
  console.error(`build-runtime-pack: unknown arg ${args[i]}`);
  process.exit(2);
}

function fail(msg) {
  console.error(`build-runtime-pack: ${msg}`);
  process.exit(1);
}

function run(cmd, cmdArgs, cwd) {
  const res = spawnSync(cmd, cmdArgs, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

if (!existsSync(join(harnessPkgDir, "dist", "cli", "index.js"))) {
  console.log("build-runtime-pack: building workspace…");
  run("pnpm", ["run", "build"], root);
}
if (!existsSync(join(processRoot, "dist", "index.js"))) {
  fail("envoy-process dist missing — run pnpm run build");
}

const harnessPkg = JSON.parse(readFileSync(join(harnessPkgDir, "package.json"), "utf8"));
const commitRes = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" });
const harnessCommit = commitRes.status === 0 ? commitRes.stdout.trim() : "0".repeat(40);

const platform = process.platform === "darwin" ? "darwin" : process.platform;
const arch = process.arch === "x64" ? "x64" : process.arch;
const nativeName = oasisNativePackageName();
if (!nativeName) {
  fail(`unsupported platform ${process.platform}-${process.arch}`);
}

const stage = join(outRoot, "stage");
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

cpSync(join(harnessPkgDir, "dist"), join(stage, "dist"), { recursive: true });

const skillsSrc = join(harnessPkgDir, "skills");
if (existsSync(skillsSrc)) {
  cpSync(skillsSrc, join(stage, "skills"), { recursive: true });
}

const missingSkills = missingOasisSkills(join(stage, "skills"));
if (missingSkills.length > 0) {
  fail(`staged pack missing Oasis skills: ${missingSkills.join(", ")}`);
}
const missingDist = missingOasisDistFiles(stage);
if (missingDist.length > 0) {
  fail(`staged pack missing dist files: ${missingDist.join(", ")}`);
}

const registryDeps = {};
for (const [name, range] of Object.entries(harnessPkg.dependencies ?? {})) {
  if (typeof range !== "string") continue;
  if (range.startsWith("file:") || range.startsWith("link:") || range.startsWith("workspace:")) continue;
  registryDeps[name] = range;
}
for (const name of OASIS_RUNTIME_PACKAGES) {
  const range = harnessPkg.optionalDependencies?.[name] ?? harnessPkg.dependencies?.[name];
  if (typeof range !== "string" || range.length === 0) {
    fail(`harness package.json missing ${name}`);
  }
  registryDeps[name] = range;
}

writeFileSync(
  join(stage, "package.json"),
  `${JSON.stringify(
    {
      name: harnessPkg.name,
      version: harnessPkg.version ?? "0.0.0",
      type: "module",
      private: true,
      dependencies: registryDeps,
    },
    null,
    2,
  )}\n`,
);

console.log("build-runtime-pack: npm install production deps…");
run(
  "npm",
  [
    "install",
    "--omit=dev",
    "--no-package-lock",
    "--ignore-scripts",
    "--registry",
    "https://registry.npmjs.org",
  ],
  stage,
);

const oasisProblem = oasisRuntimeProblem(join(stage, "package.json"));
if (oasisProblem !== undefined) {
  fail(`Oasis runtime not loadable after npm install: ${oasisProblem}`);
}

const processPkg = JSON.parse(readFileSync(join(processRoot, "package.json"), "utf8"));
const processDest = join(stage, "node_modules", "@envoymesh", "envoy-process");
mkdirSync(processDest, { recursive: true });
cpSync(join(processRoot, "dist"), join(processDest, "dist"), { recursive: true });
writeFileSync(
  join(processDest, "package.json"),
  `${JSON.stringify(
    {
      name: processPkg.name,
      version: processPkg.version ?? "0.0.0",
      type: "module",
      main: "./dist/index.js",
      exports: processPkg.exports ?? { ".": { import: "./dist/index.js" } },
    },
    null,
    2,
  )}\n`,
);

const launcher = join(stage, "bin", "envoy-harness.mjs");
mkdirSync(dirname(launcher), { recursive: true });
writeFileSync(
  launcher,
  [
    "import { CliError, run } from \"../dist/cli/index.js\";",
    "try {",
    "  await run();",
    "} catch (error) {",
    "  if (error instanceof CliError) {",
    "    process.stderr.write(`envoy-harness: ${error.message}\\n`);",
    "    process.exit(error.exitCode);",
    "  }",
    "  process.stderr.write(`envoy-harness: ${error instanceof Error ? error.message : String(error)}\\n`);",
    "  process.exit(1);",
    "}",
    "",
  ].join("\n"),
);

const { browserManifest } = resolveOasisRuntime(join(stage, "package.json"));
const browserPkg = JSON.parse(readFileSync(browserManifest, "utf8"));
const nativePkgPath = join(stage, "node_modules", ...nativeName.split("/"), "package.json");
const nativeVersion = existsSync(nativePkgPath)
  ? JSON.parse(readFileSync(nativePkgPath, "utf8")).version
  : "";

const innerManifest = {
  schemaVersion: 1,
  channelId: "envoy-harness-runtime",
  runtimeApiVersion: 1,
  harnessCommit,
  harnessVersion: harnessPkg.version ?? "0.0.0",
  releasedAt: new Date().toISOString(),
  oasis: {
    "@oasiswww/browser": browserPkg.version ?? "",
    "@oasiswww/playwright": registryDeps["@oasiswww/playwright"] ?? "",
    [nativeName]: nativeVersion,
  },
  platform,
  arch,
};

writeFileSync(join(stage, "manifest.json"), `${JSON.stringify(innerManifest, null, 2)}\n`);

const fileName = `harness-runtime-${platform}-${arch}.tar.zst`;
const archivePath = join(outRoot, fileName);
mkdirSync(outRoot, { recursive: true });

const bareTar = archivePath.replace(/\.tar\.zst$/, ".tar");
run("tar", ["-cf", bareTar, "-C", stage, "."], root);

let tarPath = bareTar;
if (spawnSync("zstd", ["--version"], { stdio: "ignore" }).status === 0) {
  run("zstd", ["-fq", bareTar, "-o", archivePath], root);
  tarPath = archivePath;
} else {
  console.warn("build-runtime-pack: zstd missing — shipping .tar only");
  tarPath = bareTar;
}

const data = readFileSync(tarPath);
const sha256 = createHash("sha256").update(data).digest("hex");

const releaseManifest = {
  ...innerManifest,
  artifacts: [
    {
      platform,
      arch,
      fileName: tarPath.endsWith(".zst") ? fileName : fileName.replace(".tar.zst", ".tar"),
      sha256,
      sizeBytes: data.length,
    },
  ],
  minEnvoyHome: "0.7.3",
  minEnvoyDev: "0.7.0",
};

writeFileSync(join(outRoot, "manifest.json"), `${JSON.stringify(releaseManifest, null, 2)}\n`);

console.log(`build-runtime-pack: ${tarPath}`);
console.log(`  sha256=${sha256}`);
console.log(`  harnessCommit=${harnessCommit.slice(0, 12)}…`);