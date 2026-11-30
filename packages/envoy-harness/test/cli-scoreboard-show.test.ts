import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { parseArgs, ArgvError } from "../src/cli/argv.js";
import { run } from "../src/cli/run.js";
import {
  appendAdoption,
  generateOwnerKeyPair,
  signEntry,
  writeScoreboard,
} from "../src/index.js";

const keys = generateOwnerKeyPair();
const dirs: string[] = [];

afterEach(async () => {
  for (const d of dirs.splice(0)) {
    await fs.rm(d, { recursive: true, force: true });
  }
});

describe("parseArgs scoreboard show", () => {
  it("parses scoreboard show flags", () => {
    const a = parseArgs([
      "scoreboard",
      "show",
      "--json",
      "--cwd",
      "/tmp/ws",
      "--limit",
      "3",
    ]);
    expect(a.subcommand).toBe("scoreboard");
    if (a.subcommand !== "scoreboard") return;
    expect(a.action).toBe("show");
    expect(a.json).toBe(true);
    expect(a.cwd).toBe("/tmp/ws");
    expect(a.limit).toBe(3);
  });

  it("requires show action", () => {
    expect(() => parseArgs(["scoreboard"])).toThrow(ArgvError);
  });
});

describe("run scoreboard show", () => {
  it("prints local scoreboard + adoptions", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "envoy-sb-show-"));
    dirs.push(dir);
    const mesh = path.join(dir, ".envoymesh");
    await fs.mkdir(mesh, { recursive: true });
    const base = {
      version: 1,
      hypothesis: "keep non-empty",
      rulesetHash: "h",
      meanScore: 0.9,
      passRateBefore: 0.5,
      passRateAfter: 0.9,
      nRuns: 4,
      status: "kept" as const,
      createdAt: "2026-08-18T00:00:00.000Z",
    };
    await writeScoreboard(path.join(mesh, "verifier-scoreboard.yaml"), [
      {
        ...base,
        ownerSignature: await signEntry(base, {
          privateKeyPem: keys.privateKeyPem,
        }),
      },
    ]);
    await appendAdoption(path.join(mesh, "federated-adoptions.yaml"), {
      peerId: "alice",
      sourceEntry: {
        version: 2,
        hypothesis: "peer hyp",
        rulesetHash: "h2",
        passRateAfter: 0.8,
        ownerSignature: "sig",
      },
      kept: false,
      reason: "no ruleNames",
      adoptedAt: "2026-08-18T01:00:00.000Z",
    });

    const chunks: string[] = [];
    const result = await run({
      argv: ["scoreboard", "show", "--cwd", dir],
      cwd: dir,
      stdout: {
        write(s: string) {
          chunks.push(s);
          return true;
        },
      } as NodeJS.WritableStream,
      stderr: { write: () => true } as NodeJS.WritableStream,
    });
    expect(result.subcommand).toBe("scoreboard");
    const out = chunks.join("");
    expect(out).toContain("verifier self-evolution audit");
    expect(out).toContain("keep non-empty");
    expect(out).toContain("alice");
    expect(out).toContain("no ruleNames");
  });

  it("emits JSON when --json", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "envoy-sb-json-"));
    dirs.push(dir);
    await fs.mkdir(path.join(dir, ".envoymesh"), { recursive: true });
    const chunks: string[] = [];
    await run({
      argv: ["scoreboard", "show", "--cwd", dir, "--json"],
      cwd: dir,
      stdout: {
        write(s: string) {
          chunks.push(s);
          return true;
        },
      } as NodeJS.WritableStream,
      stderr: { write: () => true } as NodeJS.WritableStream,
    });
    const parsed = JSON.parse(chunks.join("")) as {
      kind: string;
      summary: { entries: number };
    };
    expect(parsed.kind).toBe("verifier-scoreboard");
    expect(parsed.summary.entries).toBe(0);
  });

  it("applies --limit to JSON adoptions", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "envoy-sb-limit-"));
    dirs.push(dir);
    const mesh = path.join(dir, ".envoymesh");
    await fs.mkdir(mesh, { recursive: true });
    const adoptionsPath = path.join(mesh, "federated-adoptions.yaml");
    for (const n of [1, 2, 3]) {
      await appendAdoption(adoptionsPath, {
        peerId: `peer-${n}`,
        sourceEntry: {
          version: n,
          hypothesis: `hyp-${n}`,
          rulesetHash: "h",
          passRateAfter: 0.7,
          ownerSignature: "sig",
        },
        kept: true,
        adoptedAt: "2026-08-18T01:00:00.000Z",
      });
    }
    const chunks: string[] = [];
    await run({
      argv: ["scoreboard", "show", "--cwd", dir, "--json", "--limit", "2"],
      cwd: dir,
      stdout: {
        write(s: string) {
          chunks.push(s);
          return true;
        },
      } as NodeJS.WritableStream,
      stderr: { write: () => true } as NodeJS.WritableStream,
    });
    const parsed = JSON.parse(chunks.join("")) as {
      summary: { adoptions: number };
      adoptions: Array<{ peerId: string; sourceVersion: number }>;
    };
    expect(parsed.summary.adoptions).toBe(3);
    expect(parsed.adoptions).toHaveLength(2);
    expect(parsed.adoptions.map((a) => a.sourceVersion)).toEqual([2, 3]);
  });
});
