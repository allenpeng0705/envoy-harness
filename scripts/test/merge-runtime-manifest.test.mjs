import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const commit = "c".repeat(40);
const script = join(fileURLToPath(new URL("..", import.meta.url)), "merge-runtime-release-manifest.mjs");

test("merge-runtime-release-manifest combines platform artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "hr-merge-"));
  const a1 = join(root, "artifacts", "darwin");
  const a2 = join(root, "artifacts", "win32");
  await mkdir(a1, { recursive: true });
  await mkdir(a2, { recursive: true });
  const base = {
    schemaVersion: 1,
    channelId: "envoy-harness-runtime",
    runtimeApiVersion: 1,
    harnessCommit: commit,
    harnessVersion: "0.4.0",
    minEnvoyHome: "0.7.3",
    minEnvoyDev: "0.7.0",
  };
  await writeFile(
    join(a1, "manifest.json"),
    `${JSON.stringify({
      ...base,
      artifacts: [
        {
          platform: "darwin",
          arch: "arm64",
          fileName: "harness-runtime-darwin-arm64.tar.zst",
          sha256: "a".repeat(64),
          sizeBytes: 1,
        },
      ],
    })}\n`,
  );
  await writeFile(
    join(a2, "manifest.json"),
    `${JSON.stringify({
      ...base,
      artifacts: [
        {
          platform: "win32",
          arch: "x64",
          fileName: "harness-runtime-win32-x64.tar.zst",
          sha256: "b".repeat(64),
          sizeBytes: 2,
        },
      ],
    })}\n`,
  );
  const out = join(root, "manifest.json");
  const run = spawnSync(process.execPath, [script, join(root, "artifacts"), out], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const merged = JSON.parse(await readFile(out, "utf8"));
  assert.equal(merged.harnessCommit, commit);
  assert.equal(merged.artifacts.length, 2);
});