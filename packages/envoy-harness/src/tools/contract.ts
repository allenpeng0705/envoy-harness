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
import type { ToolResult } from "./types.js";

/** Prose or a JSON document already encoded as text. */
export const textToolOutput = z.string();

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
    const result = shape.safeParse(parsed);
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
    if (errorContentOk(result.content)) return result;
    return {
      content: `invalid error output from ${tool.name}`,
      isError: true,
      ...(result.meta !== undefined ? { meta: result.meta } : {}),
    };
  }
  const parsed = tool.output.safeParse(result.content);
  if (parsed.success) return result;
  return {
    content: `invalid output from ${tool.name}: ${parsed.error.issues
      .map((issue) => {
        const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
        return `${path}${issue.message}`;
      })
      .join("; ")}`,
    isError: true,
    ...(result.meta !== undefined ? { meta: result.meta } : {}),
  };
}
