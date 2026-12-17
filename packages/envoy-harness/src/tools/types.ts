/**
 * Tool types (§10 of the design).
 *
 * A `Tool` is the unit of capability the agent can invoke. Each tool
 * has:
 * - `name` — the string the model uses to call it.
 * - `description` — what the model reads in the system prompt.
 * - `parameters` — a zod schema; arguments are validated before
 *   `execute` runs.
 * - `execute` — the actual implementation.
 *
 * **Why zod?** The same schema can be (1) used to validate args at
 * runtime, (2) converted to a JSON Schema for the model's tool
 * definition (in v1), and (3) used to type `execute(args)` correctly
 * via `z.infer`. Three uses, one source of truth.
 *
 * **Why a `ToolContext`?** Some tools need to know the cwd, the
 * session id, or to abort on a signal. We pass these as a single
 * object so the tool signature stays stable as context grows.
 *
 * **Wire compatibility:** the local `Tool` type and the wire
 * `ToolDefinition` in `@envoymesh/protocol/agent-adapter` have the
 * same shape (name, description, parameters). The adapter (Package 3)
 * translates. Per design target #4, this package has zero
 * EnvoyMesh-internal deps.
 */

import { z } from "zod";

import type { Session } from "../session.js";

// ---------------------------------------------------------------------------
// Tool call / result — what crosses the agent ↔ model boundary
// ---------------------------------------------------------------------------

/**
 * A tool invocation emitted by the model. The agent looks up the
 * tool by `name`, validates `args` against the tool's `parameters`
 * schema, then calls `execute`.
 *
 * `id` is opaque to the model; the agent uses it to correlate the
 * tool call with the tool result in the transcript.
 */
export interface ToolCall {
  /** Opaque correlation id. */
  id: string;
  /** Tool name (matches `Tool.name`). */
  name: string;
  /** Arguments, must validate against `Tool.parameters`. */
  args: unknown;
}

/**
 * Structured, machine-readable metadata about a tool result.
 *
 * **Why alongside `content`:** `content` is prose for the *model*, which
 * has to be able to read it. A host (protocol frame, TUI, trace consumer,
 * post-mortem script) should not have to regex that prose to learn that
 * the OS sandbox refused a write or that the user widened the policy.
 * Everything here is additive and optional.
 */
export interface ToolResultMeta {
  /**
   * The classified sandbox failure, when the tool's failure was one.
   * `kind: "denied"` distinguishes a policy decision (which the user can
   * widen) from `kind: "infrastructure"` (the sandbox never started).
   */
  sandbox?: import("../sandbox/classify.js").SandboxFailure;
  /** What happened when the denial was offered for escalation. */
  escalation?: import("../sandbox/escalation.js").SandboxEscalationOutcome;
  /** The policy an approved escalation retried with. */
  escalatedPolicy?: import("../types.js").SandboxPolicy;
  /** PTC / run_code nested-dispatch forensics. */
  ptc?: {
    runId: string;
    invokeCount: number;
    maxInvokes: number;
  };
  /** MCP bridge failure / attribution. */
  mcp?: {
    server: string;
    tool?: string;
  };
  /**
   * Why this result is an error, for the host. The model reads `content`.
   * `ran: false` means the body never started, so the model may correct
   * the call. `ran: true` means it may already have taken effect.
   */
  failure?: {
    code: ToolFailureCode;
    ran: boolean;
  };
}

/** A tool failure the model can recover from. A broken runtime is not one of these. */
export type ToolFailureCode = "invalid_arguments" | "invalid_output" | "execution";

/**
 * The result of running a tool. `content` is the data the tool
 * produced; the agent serializes it into a tool result message
 * that the model can read on the next turn.
 *
 * `isError: true` is still passed to the model so it can recover.
 * It does not always mean the body ran: `meta.failure.ran` says
 * whether it did. The runtime does not call the tool again.
 */
export interface ToolResult<T = unknown> {
  content: T;
  /** True if the tool failed but the error is recoverable. */
  isError?: boolean;
  /** Structured classification of the failure, when there is one. */
  meta?: ToolResultMeta;
}

// ---------------------------------------------------------------------------
// Tool context — what tools need to know about the world
// ---------------------------------------------------------------------------

/**
 * Passed to every tool's `execute` method. Contains runtime info
 * the tool may need but the model doesn't choose.
 *
 * `cwd` is the agent's working directory (where shell commands run,
 * where relative paths resolve). `session` is for tools that need
 * to read or write session state. `abortSignal` lets the agent
 * cancel a long-running tool when the user interrupts.
 */
export interface ToolContext {
  cwd: string;
  session: Session;
  abortSignal: AbortSignal;
  /**
   * The agent's current effective `SandboxPolicy`. Tools that
   * enforce permissions (e.g. `bash`) use this instead of
   * re-deriving from session metadata, so runtime policy
   * changes (`/sandbox`, plan mode) take effect immediately.
   * Optional for backward compatibility with callers that
   * construct a `ToolContext` directly.
   */
  sandboxPolicy?: import("../types.js").SandboxPolicy;
  /**
   * Env for bash / background job spawns after shell_environment_policy.
   * When unset, bash uses a filtered copy of process.env.
   */
  shellEnv?: Record<string, string>;
  /**
   * Phase F: optional OS sandbox executor. When set, bash
   * runs commands through this executor (landlock / seatbelt /
   * noop) after the 6 validators. When unset, bash spawns
   * `sh -c` directly (v0 behavior).
   */
  sandboxExecutor?: import("../sandbox/types.js").SandboxExecutor;
  /**
   * Live stdout chunks during long-running tools (e.g. bash).
   * Protocol hosts forward these as `tool_progress` activity.
   */
  onToolOutput?: (stdout: string) => void;
  /**
   * Record a file change for `/undo` (write / edit tools).
   */
  recordUndo?: (entry: {
    path: string;
    previousContent: string | null;
  }) => void;
  /**
   * R4.14b — when set, FS/shell tools run against this exec-world
   * (local or peer-targeted) instead of the process filesystem.
   */
  execWorld?: import("../exec-world/types.js").ExecWorld;
  /**
   * Offer a sandbox denial to the user for a **widened retry**.
   *
   * Set by the agent's tool executor. A tool that classifies a policy
   * denial (currently `bash` via the sandbox executor path) calls this
   * once; on `kind: "allow"` it may retry the operation exactly once with
   * the returned policy. Absent when no host approval path exists, in
   * which case the tool must report the denial as-is rather than guess.
   *
   * The decision — including `approval: "never"` failing closed — belongs
   * to the executor, not the tool: the tool must not be able to widen its
   * own sandbox.
   */
  requestSandboxEscalation?: import("../sandbox/escalation.js").SandboxEscalationHandler;
  /**
   * When true, refuse read/write/edit of credential-looking paths even
   * under writable roots (Codex `protect_credential_files`). Opt-in via
   * {@link import("../agent.js").AgentOptions.protectCredentialFiles}.
   */
  protectCredentialFiles?: boolean;
}

// ---------------------------------------------------------------------------
// The Tool interface
// ---------------------------------------------------------------------------

/**
 * A tool the agent can invoke. The model sees `name` and
 * `description` (in the system prompt's tool list) and the JSON
 * Schema derived from `parameters`. The agent validates `args`
 * against `parameters` before calling `execute`, and validates
 * a successful result's `content` against `output` afterwards.
 *
 * **Generics:** `TParams` is a zod schema. The agent infers the
 * args type via `z.infer<TParams>`, so `execute` is typed without
 * a cast.
 *
 * @example
 * ```ts
 * const readFile: Tool<z.ZodObject<{ path: z.ZodString }>> = {
 *   name: 'read_file',
 *   description: 'Read a file.',
 *   parameters: z.object({ path: z.string() }),
 *   output: z.string(),
 *   async execute({ path }, ctx) {
 *     return { content: await fs.readFile(path, 'utf8') };
 *   },
 * };
 * ```
 */
export interface Tool<TParams extends z.ZodTypeAny = z.ZodTypeAny> {
  /** Unique tool name. Lowercase snake_case recommended. */
  name: string;
  /** Human-readable description, shown to the model. */
  description: string;
  /** Zod schema for the tool's arguments. */
  parameters: TParams;
  /**
   * Zod schema for a successful result's `content`.
   * The executor checks this after `execute`. Error results
   * are not matched against it.
   */
  output: z.ZodTypeAny;
  /**
   * Run the tool. Args are pre-validated by the registry; the
   * tool may still throw on I/O errors. The registry catches
   * and converts throws to `{ isError: true }` results.
   */
  execute(
    args: z.infer<TParams>,
    context: ToolContext,
  ): Promise<ToolResult>;
  /**
   * Optional per-tool wall-clock budget, enforced by the executor.
   *
   * **Why this lives on the tool and not the executor:** the right
   * budget is a property of the operation, not of the harness — a shell
   * command, an LSP request and an MCP round trip have nothing in common
   * timewise. Without a declared budget the executor cannot bound
   * anything, which is how `git`, `write` and `edit` could hang a turn
   * forever on a stuck filesystem or a credentials prompt.
   *
   * `0` disables the budget for a tool that legitimately runs for a long
   * time. Omitted means "use the executor default".
   */
  timeoutMs?: number;
  /**
   * When this returns true, the executor may run this call in parallel
   * with other concurrency-safe calls in the same assistant message
   * (DeepSeek `isConcurrencySafe` / Codex parallel tool gate).
   *
   * **Fail-closed:** omitted or false → exclusive barrier (serial with
   * respect to other tools). Only mark tools that are read-only /
   * isolation-safe for the given args.
   */
  isConcurrencySafe?: (args: unknown) => boolean;
}

// ---------------------------------------------------------------------------
// Message types — what's in a transcript
// ---------------------------------------------------------------------------

/**
 * The role of a message in a transcript. The model sees these
 * roles in its prompt; the agent appends new ones as the loop runs.
 */
export type Role = "system" | "user" | "assistant" | "tool";

/**
 * A piece of content inside a message. Messages are arrays of
 * blocks so a single assistant turn can carry both text and
 * tool calls (this is the OpenAI / Anthropic convention).
 */
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string }
  | { type: "tool_call"; id: string; name: string; args: unknown }
  | { type: "tool_result"; toolCallId: string; content: unknown; isError: boolean };

/**
 * One message in the transcript. Role determines how the model
 * interprets the blocks: `user` blocks are user input; `assistant`
 * blocks are model output; `tool` blocks are results of tool
 * calls (the model reads them to plan the next step).
 */
export interface Message {
  role: Role;
  content: ContentBlock[];
}
