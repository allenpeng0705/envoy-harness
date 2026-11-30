/**
 * Phase D/E — spill default registration, project_doc_max_bytes,
 * --trace-file tee, doctor telemetry check.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Writable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ToolRegistry,
  discoverAgentsMd,
  loadConfigFile,
  systemPromptOptionsFromConfig,
  buildAgentSystemPrompt,
  importCodexConfig,
} from "../src/index.js";
import { registerCliBuiltinTools } from "../src/cli/run/register-builtin-tools.js";
import { composeCliTracer } from "../src/cli/run/trace-wiring.js";
import { runDoctorChecks } from "../src/cli/run/doctor.js";

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "envoy-obs-de-"));
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe("project_doc_max_bytes", () => {
  it("loads from TOML and flows into systemPromptOptionsFromConfig", async () => {
    const file = path.join(tmpDir, "config.toml");
    await writeFile(file, `project_doc_max_bytes = 128\n`, "utf8");
    const layer = await loadConfigFile(file);
    expect(layer.projectDocMaxBytes).toBe(128);
    expect(systemPromptOptionsFromConfig(layer)).toEqual({
      projectDocMaxBytes: 128,
    });
  });

  it("truncates AGENTS.md discovery via maxBytes", async () => {
    const project = path.join(tmpDir, "proj");
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, "AGENTS.md"), "X".repeat(500), "utf8");

    const result = await discoverAgentsMd({ cwd: project, maxBytes: 64 });
    expect(result.totalBytes).toBeLessThanOrEqual(64);
    expect(result.entries[0]?.byteLength).toBeLessThanOrEqual(64);
  });

  it("buildAgentSystemPrompt honors projectDocMaxBytes", async () => {
    const project = path.join(tmpDir, "sp");
    await mkdir(project, { recursive: true });
    const marker = "Y".repeat(400);
    await writeFile(
      path.join(project, "AGENTS.md"),
      `# Huge\n${marker}`,
      "utf8",
    );
    const prompt = await buildAgentSystemPrompt({
      cwd: project,
      projectDocMaxBytes: 80,
      includeHarnessIdentity: false,
      workspace: false,
      toolGuidance: false,
      terminalGuidance: false,
      taskGuidance: false,
    });
    // Full 400-Y marker must not appear; discovery truncates content.
    expect(prompt).not.toContain(marker);
    expect(prompt).toContain("Huge");
  });

  it("codex import maps project_doc_max_bytes", async () => {
    const file = path.join(tmpDir, "codex.toml");
    await writeFile(file, `project_doc_max_bytes = 4096\n`, "utf8");
    const result = await importCodexConfig({ filePath: file });
    expect(result.layer.projectDocMaxBytes).toBe(4096);
    expect(
      result.warnings.find((w) => w.key === "project_doc_max_bytes"),
    ).toBeUndefined();
  });
});

describe("registerCliBuiltinTools spill", () => {
  it("registers spill_read and spill-backed glob/grep", () => {
    const tools = new ToolRegistry();
    registerCliBuiltinTools(tools, {
      spillRoot: path.join(tmpDir, "spill"),
    });
    const names = tools.list().map((t) => t.name);
    expect(names).toContain("spill_read");
    expect(names).toContain("glob");
    expect(names).toContain("grep");
  });
});

describe("session-scoped spill", () => {
  it("writes under root/session-<id>/ for distinct owners", async () => {
    const { createSpillStore, safeSpillSessionDir } = await import(
      "../src/spill/store.js"
    );
    const root = path.join(tmpDir, "spill-owners");
    const spill = createSpillStore({ root });
    const a = await spill.maybeSpill("A".repeat(100), {
      maxInlineChars: 10,
      ownerSessionId: "sess-a",
      label: "grep",
    });
    const b = await spill.maybeSpill("B".repeat(100), {
      maxInlineChars: 10,
      ownerSessionId: "sess-b",
      label: "grep",
    });
    expect(a.spilled).toBe(true);
    expect(b.spilled).toBe(true);
    expect(a.path).toContain(safeSpillSessionDir("sess-a"));
    expect(b.path).toContain(safeSpillSessionDir("sess-b"));
    expect(a.path).not.toEqual(b.path);
  });
});

describe("composeCliTracer --trace-file", () => {
  it("tees events to a JSONL file", async () => {
    const tracePath = path.join(tmpDir, "run.jsonl");
    const sink = new (class extends Writable {
      _write(
        _chunk: Buffer,
        _enc: BufferEncoding,
        cb: (err?: Error | null) => void,
      ): void {
        cb();
      }
    })();
    const { tracer, telemetry } = composeCliTracer({
      json: true,
      stdout: sink,
      stderr: sink,
      traceFile: tracePath,
    });
    expect(telemetry).toBeDefined();
    tracer.emit({
      kind: "error",
      ts: new Date().toISOString(),
      iteration: 0,
      message: "probe",
    });
    await telemetry!.flush?.();
    const body = await readFile(tracePath, "utf8");
    expect(body).toContain('"kind":"error"');
    expect(body).toContain("probe");
  });
});

describe("doctor telemetry", () => {
  it("reports a telemetry health check", async () => {
    const checks = await runDoctorChecks({
      subcommand: "doctor",
      help: false,
      version: false,
    });
    const row = checks.find((c) => c.name === "telemetry");
    expect(row).toBeDefined();
    expect(row!.ok).toBe(true);
    expect(row!.detail).toMatch(/module loadable/);
  });
});
