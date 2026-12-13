/**
 * Follow-up gap coverage: Codex + DeepSeek adopt list
 * (fork/resume permissions, goal fork isolation, steer/ask,
 * cancel tool close-out, credential deny, token pressure,
 * goal rounds, guardian redaction).
 */

import { describe, expect, it } from "vitest";

import {
  buildForkMetadata,
  bashCredentialPathDeny,
  decideGoalRound,
  createGoalRoundDriverState,
  createGoalStore,
  armGoalRounds,
  disarmGoalRounds,
  GOAL_ROUND_MARKER,
  MAX_SAME_BLOCKER_ROUNDS,
  isCredentialPathDenied,
  measureTokenPressure,
  mergeResumePermissions,
  policyFromMode,
  repairDanglingToolCalls,
  stripReasoningForGuardian,
  InMemorySession,
} from "../src/index.js";
import { writeTool } from "../src/tools/builtin/write.js";
import type { ToolContext } from "../src/tools/types.js";

describe("fork/resume permissions", () => {
  it("mergeResumePermissions keeps saved mode unless overridden", () => {
    const saved = {
      cwd: "/saved",
      permissionMode: "workspace-write" as const,
      startedAt: new Date().toISOString(),
    };
    expect(mergeResumePermissions(saved).permissionMode).toBe(
      "workspace-write",
    );
    expect(
      mergeResumePermissions(saved, { permissionMode: "read-only" })
        .permissionMode,
    ).toBe("read-only");
    expect(mergeResumePermissions(saved, { cwd: "/explicit" }).cwd).toBe(
      "/explicit",
    );
  });

  it("buildForkMetadata stamps provenance and clears goals", () => {
    const source = {
      cwd: "/src",
      permissionMode: "workspace-write" as const,
      startedAt: "2020-01-01T00:00:00.000Z",
      title: "source",
    };
    const meta = buildForkMetadata(source, "sess-a", {
      cwd: "/launch",
      startedAt: "2026-01-01T00:00:00.000Z",
      title: "launch",
      permissionMode: "read-only",
    }, {});
    expect(meta.cwd).toBe("/src");
    expect(meta.permissionMode).toBe("workspace-write");
    expect(meta.provenance?.forkedFrom).toBe("sess-a");
    expect(meta.provenance?.goalsClearedOnFork).toBe(true);
  });
});

describe("goal round-driver", () => {
  it("disarms and respects 3-blocker rule", () => {
    const state = createGoalRoundDriverState();
    const store = createGoalStore();
    store.create({
      title: "ship",
      energy: 0.05,
      standing: "owner",
    });
    disarmGoalRounds(state);
    expect(decideGoalRound(state, store).queue).toBe(false);
    armGoalRounds(state);
    for (let i = 0; i < MAX_SAME_BLOCKER_ROUNDS - 1; i += 1) {
      const d = decideGoalRound(state, store);
      expect(d.queue).toBe(true);
      expect(d.hint).toContain(GOAL_ROUND_MARKER);
    }
    const blocked = decideGoalRound(state, store);
    expect(blocked.queue).toBe(false);
    expect(blocked.blocked).toBe(true);
  });
});

describe("token pressure", () => {
  it("classifies elevated vs ok", () => {
    const session = new InMemorySession("t", {
      cwd: "/",
      startedAt: new Date().toISOString(),
    });
    session.appendMessage("user", [
      { type: "text", text: "hello ".repeat(50) },
    ]);
    const snap = measureTokenPressure({
      messages: session.messages,
      elevatedAt: 10,
      criticalAt: 10_000,
    });
    expect(snap.level).toBe("elevated");
    expect(snap.estimatedTokens).toBeGreaterThan(10);
  });
});

describe("credential-path deny (opt-in)", () => {
  it("matches secret basenames and .ssh/.gnupg nests", () => {
    expect(isCredentialPathDenied("/proj/.env")).toBe(true);
    expect(isCredentialPathDenied("/proj/.env.local")).toBe(true);
    expect(isCredentialPathDenied("/home/u/.ssh/config")).toBe(true);
    expect(isCredentialPathDenied("/home/u/.ssh/id_ed25519")).toBe(true);
    expect(isCredentialPathDenied("/home/u/.gnupg/pubring.kbx")).toBe(true);
    expect(isCredentialPathDenied("/proj/src/app.ts")).toBe(false);
  });

  it("write tool only denies when protectCredentialFiles is set", async () => {
    const session = new InMemorySession("w", {
      cwd: "/tmp",
      startedAt: new Date().toISOString(),
    });
    const base: ToolContext = {
      cwd: "/tmp",
      session,
      abortSignal: new AbortController().signal,
      sandboxPolicy: policyFromMode("danger-full-access", "/tmp"),
    };
    const open = await writeTool.execute(
      {
        path: "/tmp/.env",
        content: "SECRET=1",
        createDirectories: false,
      },
      base,
    );
    // Without the flag, path policy alone may still allow danger-full-access;
    // we only assert the opt-in gate fires when enabled.
    expect(open.isError !== true || !String(open.content).includes("credential")).toBe(
      true,
    );

    const denied = await writeTool.execute(
      {
        path: "/tmp/.env",
        content: "SECRET=1",
        createDirectories: false,
      },
      { ...base, protectCredentialFiles: true },
    );
    expect(denied.isError).toBe(true);
    expect(String(denied.content)).toMatch(/credential/i);
  });

  it("bashCredentialPathDeny flags argv paths", () => {
    const msg = bashCredentialPathDeny(["cat", "/tmp/.env"], "/tmp");
    expect(msg).toMatch(/credential/i);
    expect(
      bashCredentialPathDeny(["echo", "hello"], "/tmp"),
    ).toBeUndefined();
  });

  it("bashCredentialPathDeny recurses into bash -c scripts", () => {
    const nested = bashCredentialPathDeny(
      ["bash", "-c", "cat /tmp/.env"],
      "/tmp",
    );
    expect(nested).toMatch(/credential/i);
    const shLc = bashCredentialPathDeny(
      ["sh", "-lc", "cat ~/.ssh/config"],
      "/home/u",
    );
    expect(shLc).toMatch(/credential/i);
  });

  it("bashCredentialPathDeny does not treat grep -c as a shell -c", () => {
    // Pattern is not a credential path — must not recurse as a script.
    expect(
      bashCredentialPathDeny(["grep", "-c", "TODO", "src/a.ts"], "/proj"),
    ).toBeUndefined();
    // Credential path as a normal argv token is still denied.
    expect(
      bashCredentialPathDeny(["grep", "-c", "/tmp/.env"], "/tmp"),
    ).toMatch(/credential/i);
  });

  it("bashCredentialPathDeny handles bash -x -c and -ec", () => {
    expect(
      bashCredentialPathDeny(["bash", "-x", "-c", "cat .env"], "/tmp"),
    ).toMatch(/credential/i);
    expect(
      bashCredentialPathDeny(["/bin/bash", "-ec", "cat .env"], "/tmp"),
    ).toMatch(/credential/i);
    expect(
      bashCredentialPathDeny(
        ["bash", "-o", "errexit", "-c", "cat .env"],
        "/tmp",
      ),
    ).toMatch(/credential/i);
    expect(
      bashCredentialPathDeny(["bash", "+x", "-c", "cat .env"], "/tmp"),
    ).toMatch(/credential/i);
  });
});

describe("cancel tool close-out", () => {
  it("repairDanglingToolCalls closes unpaired calls", () => {
    const { messages, repaired } = repairDanglingToolCalls([
      {
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "c1",
            name: "bash",
            args: { command: "echo hi" },
          },
        ],
      },
    ]);
    expect(repaired).toBe(1);
    const tool = messages.find((m) => m.role === "tool");
    expect(tool?.content[0]).toMatchObject({
      type: "tool_result",
      toolCallId: "c1",
      isError: true,
    });
  });
});

describe("guardian evidence budget", () => {
  it("stripReasoningForGuardian removes think blocks", () => {
    const raw =
      "before <think>secret chain</think> after ```reasoning\nhidden\n``` end";
    const cleaned = stripReasoningForGuardian(raw);
    expect(cleaned).not.toMatch(/secret chain/);
    expect(cleaned).not.toMatch(/hidden/);
    expect(cleaned).toMatch(/before/);
    expect(cleaned).toMatch(/after/);
  });
});

describe("fork via resolveSession", () => {
  it("inherits sandbox and stamps goalsClearedOnFork", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { parseArgs } = await import("../src/cli/argv.js");
    const { resolveSession } = await import("../src/session/resolve.js");
    const { SessionStore } = await import("../src/session/session-store.js");

    const dir = await mkdtemp(path.join(tmpdir(), "fork-gap-"));
    const store = new SessionStore({ dir });
    const created = await store.create({
      cwd: dir,
      startedAt: new Date().toISOString(),
      title: "src",
      permissionMode: "workspace-write",
    });
    created.appendMessage("user", [{ type: "text", text: "hi" }]);
    await created.flush();

    const parsed = parseArgs([
      "--fork",
      created.id,
      "--session-dir",
      dir,
      "ping",
    ]);
    if (parsed.subcommand !== "run") throw new Error("expected run");
    const stderr: string[] = [];
    const forked = await resolveSession(
      parsed,
      {
        cwd: "/launch-default",
        startedAt: new Date().toISOString(),
        permissionMode: "read-only",
      },
      dir,
      {
        write: (s: string) => {
          stderr.push(s);
          return true;
        },
      } as unknown as NodeJS.WritableStream,
    );
    expect(forked.metadata.permissionMode).toBe("workspace-write");
    expect(forked.metadata.cwd).toBe(dir);
    expect(forked.metadata.provenance?.forkedFrom).toBe(created.id);
    expect(forked.metadata.provenance?.goalsClearedOnFork).toBe(true);
    expect(forked.messages).toHaveLength(1);
  });
});
