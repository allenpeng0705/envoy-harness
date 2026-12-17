/**
 * Input is checked by each tool's `parameters` schema before `execute`.
 * Output is checked here, after `execute`, before the model reads the result.
 *
 * Success content is matched against `tool.output`. A failure (`isError`)
 * is not matched against that schema — the success shape does not apply
 * once the tool has already failed — but the error payload still has to be
 * text, a vision payload, or an object the model can read.
 *
 * The tool has already run by the time output is checked. A mismatch is
 * reported as an error result; it does not try to undo a write or a shell
 * command.
 */

import { z } from "zod";

import { VerdictSchema } from "../types.js";
import { isMultimodalToolContent } from "./multimodal.js";
import type { ToolFailureCode, ToolResult, ToolResultMeta } from "./types.js";

/** Prose or a JSON document already encoded as text. */
export const textToolOutput = z.string();

function coreSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  let current = schema;
  for (;;) {
    if (
      current instanceof z.ZodOptional ||
      current instanceof z.ZodDefault ||
      current instanceof z.ZodNullable
    ) {
      current = current._def.innerType;
      continue;
    }
    if (current instanceof z.ZodEffects) {
      current = current._def.schema;
      continue;
    }
    return current;
  }
}

/** True when the schema's own type accepts JSON null (nullable, null, unknown). */
function acceptsNull(schema: z.ZodTypeAny): boolean {
  let current = schema;
  for (;;) {
    if (current instanceof z.ZodNullable || current instanceof z.ZodNull) return true;
    if (current instanceof z.ZodAny || current instanceof z.ZodUnknown) return true;
    if (current instanceof z.ZodLiteral) return current.value === null;
    if (current instanceof z.ZodOptional || current instanceof z.ZodDefault) {
      current = current._def.innerType;
      continue;
    }
    if (current instanceof z.ZodEffects) {
      current = current._def.schema;
      continue;
    }
    if (current instanceof z.ZodUnion || current instanceof z.ZodDiscriminatedUnion) {
      return current.options.some((option: z.ZodTypeAny) => acceptsNull(option));
    }
    return false;
  }
}

/**
 * An optional field sent as null was left unset. A nullable field keeps
 * null, because that is a real value (an empty hover, for example).
 */
function nullIsOmission(schema: z.ZodTypeAny): boolean {
  let optional = false;
  let current = schema;
  for (;;) {
    if (current instanceof z.ZodOptional || current instanceof z.ZodDefault) {
      optional = true;
      current = current._def.innerType;
      continue;
    }
    if (current instanceof z.ZodEffects) {
      current = current._def.schema;
      continue;
    }
    return optional && !acceptsNull(current);
  }
}

/**
 * Copy `value` with optional nulls removed, so `.optional()` accepts the
 * null a model sends for an unused field. Required nulls stay and fail.
 * Callers keep the original value when the check passes.
 */
export function relaxOptionalNulls(value: unknown, schema: z.ZodTypeAny): unknown {
  if (value === null || value === undefined) return value;
  const core = coreSchema(schema);
  if (core instanceof z.ZodUnion || core instanceof z.ZodDiscriminatedUnion) {
    if (typeof value === "object") {
      for (const option of core.options as z.ZodTypeAny[]) {
        const relaxed = relaxOptionalNulls(value, option);
        if (option.safeParse(relaxed).success) return relaxed;
      }
    }
    return value;
  }
  if (Array.isArray(value) && core instanceof z.ZodArray) {
    return value.map((item) => relaxOptionalNulls(item, core.element));
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value) && core instanceof z.ZodObject) {
    const shape = core.shape as Record<string, z.ZodTypeAny>;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const field = shape[key];
      if (!field) {
        out[key] = child;
        continue;
      }
      if (child === null && nullIsOmission(field)) continue;
      out[key] = relaxOptionalNulls(child, field);
    }
    return out;
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value) && core instanceof z.ZodRecord) {
    const valueType = core._def.valueType as z.ZodTypeAny;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (child === null && nullIsOmission(valueType)) continue;
      out[key] = relaxOptionalNulls(child, valueType);
    }
    return out;
  }
  return value;
}

/** Screenshot / MCP image payload the model can see. */
export const multimodalToolOutput = z.object({
  text: z.string(),
  images: z.array(
    z.object({
      mimeType: z.string().min(1),
      data: z.string().min(1),
    }),
  ),
});

/**
 * A string whose JSON value matches `shape`.
 * Tools that `JSON.stringify` an object use this so the model is not
 * handed a sentence where a document was promised.
 */
export function jsonTextOutput(shape: z.ZodTypeAny): z.ZodType<string> {
  return z.string().superRefine((value, ctx) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "output is not JSON",
      });
      return;
    }
    const result = shape.safeParse(relaxOptionalNulls(parsed, shape));
    if (!result.success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: result.error.issues
          .map((issue) => {
            const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
            return `${path}${issue.message}`;
          })
          .join("; "),
      });
    }
  });
}

/** JSON object with any string keys. Used when the success body is an object but fields vary. */
export const jsonObjectOutput = jsonTextOutput(z.record(z.string(), z.unknown()));

export const calculatorToolOutput = z.object({
  result: z.string(),
});

export const globToolOutput = jsonTextOutput(
  z
    .object({
      ok: z.literal(true),
      count: z.number(),
      truncated: z.boolean(),
      spilled: z.boolean(),
      paths: z.array(z.string()),
      note: z.string().optional(),
    })
    .passthrough(),
);

export const grepToolOutput = jsonTextOutput(
  z
    .object({
      ok: z.literal(true),
      count: z.number(),
      truncated: z.boolean(),
      spilled: z.boolean(),
      hits: z.array(z.string()),
      spill: z.string().optional(),
    })
    .passthrough(),
);

const lspLocation = z
  .object({
    file: z.string(),
    line: z.number(),
    column: z.number(),
    endLine: z.number().optional(),
    endColumn: z.number().optional(),
  })
  .passthrough();

export const lspLocationsOutput = z.object({
  locations: z.array(lspLocation),
});

export const lspHoverOutput = z.object({
  hover: z
    .object({
      contents: z.string(),
      file: z.string(),
      line: z.number(),
      column: z.number(),
    })
    .passthrough()
    .nullable(),
});

export const lspDiagnosticsOutput = z.object({
  diagnostics: z.array(
    z
      .object({
        file: z.string(),
        line: z.number(),
        column: z.number(),
        endLine: z.number().optional(),
        endColumn: z.number().optional(),
        severity: z.enum(["error", "warning", "info", "hint"]),
        message: z.string(),
        code: z.union([z.string(), z.number()]).optional(),
        source: z.string().optional(),
      })
      .passthrough(),
  ),
});

const contentBlockOutput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }).passthrough(),
  z
    .object({
      type: z.literal("image"),
      mimeType: z.string(),
      data: z.string(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("tool_call"),
      id: z.string(),
      name: z.string(),
      args: z.unknown(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("tool_result"),
      toolCallId: z.string(),
      content: z.unknown(),
      isError: z.boolean(),
    })
    .passthrough(),
]);

/** Foreground `task` result. Extra sponsor fields are allowed. */
export const subagentResultOutput = z
  .object({
    status: z.enum(["completed", "failed", "partial"]),
    content: z.array(contentBlockOutput),
    workerPeerId: z.string(),
    workerRuntime: z.string(),
    costUsd: z.number(),
    durationMs: z.number(),
    verdict: VerdictSchema,
    signature: z.string(),
  })
  .passthrough();

/**
 * `task` returns a JSON job record when the child runs in the background,
 * and a {@link subagentResultOutput} when it finishes in the turn.
 */
export const taskToolOutput = z.union([
  jsonTextOutput(
    z
      .object({
        mode: z.string(),
        hint: z.string(),
      })
      .passthrough(),
  ),
  subagentResultOutput,
]);

/** MCP `tools/call` content blocks, before they are folded into vision content. */
export const mcpContentBlocks = z
  .array(
    z
      .object({
        type: z.string(),
        text: z.string().optional(),
        data: z.string().optional(),
        mimeType: z.string().optional(),
        uri: z.string().optional(),
      })
      .passthrough(),
  )
  .superRefine((blocks, ctx) => {
    blocks.forEach((block, index) => {
      if (block.type === "text" && typeof block.text !== "string") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, "text"],
          message: "text block requires text",
        });
      }
      if (
        block.type === "image" &&
        (typeof block.data !== "string" || typeof block.mimeType !== "string")
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index],
          message: "image block requires data and mimeType",
        });
      }
      if (block.type === "resource" && typeof block.uri !== "string") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, "uri"],
          message: "resource block requires uri",
        });
      }
    });
  });

const ALREADY_RAN =
  "The tool already ran; check that it did not already take effect before calling it again.";

/**
 * One sentence the model can read. OpenAI has no error flag on a tool
 * message, so the text itself has to say the call failed. A second pass
 * does not stack the prefix or the "already ran" warning.
 */
export function toolFailureMessage(message: string, code: ToolFailureCode): string {
  let body = message.trim();
  if (body.startsWith("Error:")) body = body.slice("Error:".length).trim();
  if (code === "invalid_output" && !body.includes("already ran")) {
    const gap = /[.!?]$/.test(body) ? " " : ". ";
    body = `${body}${gap}${ALREADY_RAN}`;
  }
  return `Error: ${body}`;
}

function withFailure(
  meta: ToolResultMeta | undefined,
  code: ToolFailureCode,
  ran: boolean,
): ToolResultMeta {
  return { ...meta, failure: meta?.failure ?? { code, ran } };
}

function errorContentOk(content: unknown): boolean {
  if (typeof content === "string") return true;
  if (isMultimodalToolContent(content)) return true;
  return content !== null && typeof content === "object" && !Array.isArray(content);
}

/**
 * Keep a tool result whose content matches the tool's contract.
 * On mismatch, replace it with an error the model can recover from.
 * The original content is not forwarded: a wrong shape is worse than
 * a short refusal, because the model will treat it as data.
 */
export function acceptToolResult(
  tool: { name: string; output: z.ZodTypeAny },
  result: ToolResult,
): ToolResult {
  if (result.isError === true) {
    if (!errorContentOk(result.content)) {
      return {
        content: toolFailureMessage(`invalid error output from ${tool.name}`, "execution"),
        isError: true,
        meta: withFailure(result.meta, "execution", true),
      };
    }
    const code = result.meta?.failure?.code;
    if (
      typeof result.content === "string" &&
      (code === "invalid_arguments" || code === "invalid_output")
    ) {
      return {
        ...result,
        content: toolFailureMessage(result.content, code),
      };
    }
    return result;
  }
  const candidate =
    typeof result.content === "string"
      ? result.content
      : relaxOptionalNulls(result.content, tool.output);
  const parsed = tool.output.safeParse(candidate);
  if (parsed.success) return result;
  const issues = parsed.error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
      return `${path}${issue.message}`;
    })
    .join("; ");
  return {
    content: toolFailureMessage(`invalid output from ${tool.name}: ${issues}`, "invalid_output"),
    isError: true,
    meta: withFailure(result.meta, "invalid_output", true),
  };
}
