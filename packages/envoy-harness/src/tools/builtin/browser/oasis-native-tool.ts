/**
 * Native Oasis CDP tool (`oasis serve`, 22-method Oasis.* surface).
 */

import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";

import { textToolOutput } from "../../contract.js";
import type { Tool, ToolResult } from "../../types.js";
import { requireBrowserAccess } from "./gate.js";
import {
  LAUNCH_OPTION_KEYS,
  OASIS_NATIVE_ACTIONS,
  OASIS_NATIVE_METHODS,
  getOptions,
  validateOptionKeys,
  type OasisNativeAction,
} from "./oasis-config.js";
import {
  buildLaunchOptions,
  getOasisNativeManager,
  getOasisToolConfig,
} from "./oasis-managers.js";
import { loadOasisRuntime } from "./oasis-runtime-loader.js";
import {
  agentKey,
  asRecord,
  encodeResult,
  fail,
  prepareNativeCallParams,
  redactNativeFindResult,
  refusePrivateBrowserUrl,
  sessionAllowsPrivateNetwork,
} from "./oasis-tool-support.js";

const optionsSchema = z.record(z.string(), z.unknown()).optional();

const nativeParams = z.object({
  action: z.enum(OASIS_NATIVE_ACTIONS),
  sessionId: z.string().optional(),
  url: z.string().optional(),
  path: z.string().optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  options: optionsSchema,
});

export type NativeToolArgs = z.infer<typeof nativeParams>;
export { nativeParams as oasisNativeParams };

export const baseOasisNativeTool: Tool<typeof nativeParams> = {
  name: "oasis_native",
  timeoutMs: 180_000,
  isConcurrencySafe: () => false,
  description:
    "Default Oasis path: native `oasis serve` with the full 22-method Oasis.* CDP surface. " +
    "Use this first for launch/open, SDL observe/find, click/type/fill, stroke/strokeBatch, clickPoint, grid capture, setInputFiles, and downloads. " +
    "Call Oasis.* methods through action \"call\". Use oasis_browser or browser_* only for Playwright compatibility " +
    "(locators, page.evaluate, existing Playwright scripts, console/network). Native file/download paths are workspace-guarded. " +
    "Pass options.allowPrivateNetwork=true only for a trusted local target.",
  parameters: nativeParams,
  output: textToolOutput,
  async execute(args, ctx): Promise<ToolResult<string>> {
    const denied = requireBrowserAccess(ctx);
    if (denied) return denied;
    try {
      const runtime = await loadOasisRuntime();
      const util = runtime.util;
      const config = getOasisToolConfig();
      const action = args.action as OasisNativeAction;
      const sessionId = util.sanitizeSessionId(args.sessionId);
      const key = agentKey(ctx);
      const cwd = ctx.cwd;
      const options = getOptions(args);
      if (action === "launch" || action === "open") {
        validateOptionKeys("oasis_native", options, LAUNCH_OPTION_KEYS);
      } else if (Object.keys(options).length > 0) {
        throw new Error("options are accepted only for launch/open");
      }
      const finish = (result: Record<string, unknown>) =>
        encodeResult({ ...result, action, sessionId });
      const params = args.params === undefined ? {} : args.params;
      const manager = getOasisNativeManager();

      if (action === "status") {
        const existing = manager.get(key, sessionId);
        const active = Boolean(
          existing &&
            !existing.dead &&
            (existing.isActive ? existing.isActive() : existing.ws?.readyState === 1),
        );
        return finish(
          active
            ? {
                ok: true,
                active: true,
                text: `Native Oasis session "${sessionId}" is active.`,
              }
            : {
                ok: true,
                active: false,
                text: `No active native Oasis session "${sessionId}".`,
              },
        );
      }
      if (action === "close") {
        return finish(await manager.close(key, sessionId));
      }
      if (action === "launch" || action === "open") {
        if (typeof args.url !== "string" || args.url.trim().length === 0) {
          throw new Error("launch/open requires a non-empty url");
        }
        const url = util.normalizeNavigableUrl(args.url);
        const allowPrivateNetwork =
          util.optionalBoolean(options.allowPrivateNetwork, "options.allowPrivateNetwork") ??
          config.allowPrivateNetwork;
        let session = manager.get(key, sessionId);
        const sessionAllowsPrivate = sessionAllowsPrivateNetwork(session);
        refusePrivateBrowserUrl(url, allowPrivateNetwork || sessionAllowsPrivate);
        const verdict = runtime.createOasisRequestPolicy({
          allowPrivateNetwork: allowPrivateNetwork || sessionAllowsPrivate,
          blockedHostnames: config.blockedHostnames,
        })({ url });
        if (verdict !== "allow") {
          throw new Error(
            typeof verdict === "object" ? verdict.reason : "URL blocked by policy",
          );
        }
        if (session && session.dead) {
          await manager.close(key, sessionId);
          session = undefined;
        }
        if (!session) {
          try {
            const launchOptions = await buildLaunchOptions({
              cwd,
              agentKey: key,
              sessionId,
              options: { ...options, allowPrivateNetwork },
              config,
            });
            launchOptions.url = url;
            session = await manager.getOrCreate({
              agentKey: key,
              cwd,
              sessionId,
              launchOptions,
            });
          } catch (error) {
            return finish({
              ok: false,
              reason: "launch-failed",
              text: error instanceof Error ? error.message : String(error),
            });
          }
          if (action === "open") {
            return finish({
              ok: true,
              active: true,
              text: `Opened native Oasis session "${sessionId}" at ${url}.`,
            });
          }
          return finish({
            ok: true,
            active: true,
            text: `Launched native Oasis session "${sessionId}" at ${url}.`,
          });
        }
        if (action === "open") {
          try {
            const result = await session.send("Page.navigate", { url });
            return finish({
              ok: true,
              text: `Native Oasis navigated to ${url}.`,
              result: util.safeJsonValue(
                runtime.redactOasisResult(result),
                config.maxOutputChars,
              ),
            });
          } catch (error) {
            return finish({
              ok: false,
              reason: "native-error",
              text: error instanceof Error ? error.message : String(error),
            });
          }
        }
        return finish({
          ok: true,
          active: true,
          text: `Native Oasis session "${sessionId}" is already active.`,
        });
      }

      if (action === "call") {
        if (typeof args.method !== "string" || args.method.trim().length === 0) {
          throw new Error("call requires a non-empty method");
        }
        if (
          args.method.startsWith("Oasis.") &&
          !(OASIS_NATIVE_METHODS as readonly string[]).includes(args.method)
        ) {
          throw new Error(`Unsupported native Oasis method: ${args.method}`);
        }
        if (!args.method.startsWith("Oasis.")) {
          throw new Error(
            'action "call" accepts Oasis.* methods only; use oasis_browser action="cdp" for standard CDP domains',
          );
        }
      }

      const session = manager.get(key, sessionId);
      if (!session) {
        return finish({
          ok: false,
          reason: "no-session",
          text: `No active native Oasis session "${sessionId}". Call oasis_native action "launch" first.`,
        });
      }

      try {
        if (action === "observe") {
          const raw = asRecord(
            runtime.redactOasisResult(
              await session.send("Oasis.observeSpatialScene", params),
            ),
          );
          let text = `Native Oasis ${String(raw.title ?? "page")} — ${String(raw.url ?? "")}\nrevision: ${String(raw.revision ?? "")}\n${String(raw.sketch ?? "")}`;
          if (params.includeSnapshot === true && raw.snapshot) {
            text += `\nSnapshot JSON:\n${JSON.stringify(raw.snapshot, null, 2)}`;
          }
          return finish({
            ok: true,
            text: util.truncateText(text, config.maxOutputChars),
            result: util.safeJsonValue(raw, config.maxOutputChars),
          });
        }
        if (action === "find") {
          const raw = redactNativeFindResult(
            runtime.redactOasisResult(await session.send("Oasis.findInScene", params)),
            runtime.isSensitiveSceneNode,
          );
          return finish({
            ok: true,
            text: util.truncateText(
              `Native Oasis find returned:\n${JSON.stringify(raw, null, 2)}`,
              config.maxOutputChars,
            ),
            result: util.safeJsonValue(raw, config.maxOutputChars),
          });
        }
        if (action === "capture") {
          const raw = asRecord(await session.send("Oasis.captureViewportImage", params));
          if (typeof raw.data !== "string" || raw.data.length === 0) {
            throw new Error("Oasis.captureViewportImage returned no image data");
          }
          const bytes = Buffer.from(raw.data, "base64");
          let outputPath: string;
          if (args.path !== undefined) {
            outputPath = await util.resolveWorkspacePath(args.path, cwd, {
              allowOutside: config.allowOutsideWorkspace,
              ensureParent: true,
              label: "capture path",
            });
          } else {
            outputPath = util.defaultExportPath(cwd, "native-capture", "png");
            await mkdir(path.dirname(outputPath), { recursive: true });
          }
          await writeFile(outputPath, bytes);
          const meta = { ...raw };
          delete meta.data;
          return finish({
            ok: true,
            text: `Saved native Oasis capture to ${outputPath} (${bytes.byteLength} bytes).`,
            outputPath,
            bytes: bytes.byteLength,
            ...meta,
          });
        }
        if (action === "call") {
          const method = args.method as string;
          const callParams = await prepareNativeCallParams(method, params, cwd);
          const raw = await session.send(method, callParams);
          const result =
            method === "Oasis.findInScene"
              ? redactNativeFindResult(
                  runtime.redactOasisResult(raw),
                  runtime.isSensitiveSceneNode,
                )
              : runtime.redactOasisResult(raw);
          if (
            method === "Oasis.captureViewportImage" &&
            result &&
            typeof result === "object" &&
            "data" in result
          ) {
            const meta: Record<string, unknown> = {
              ...(result as Record<string, unknown>),
              note: 'Base64 image data omitted; use action "capture" with a path.',
            };
            delete meta.data;
            return finish({
              ok: true,
              text: util.truncateText(
                `Native Oasis ${method} returned image metadata:\n${JSON.stringify(meta, null, 2)}`,
                config.maxOutputChars,
              ),
              result: util.safeJsonValue(meta, config.maxOutputChars),
            });
          }
          return finish({
            ok: true,
            text: util.truncateText(
              `Native Oasis ${method} returned:\n${JSON.stringify(result, null, 2)}`,
              config.maxOutputChars,
            ),
            result: util.safeJsonValue(result, config.maxOutputChars),
          });
        }
        return finish({
          ok: false,
          reason: "unknown-action",
          text: `Unknown native action: ${action}`,
        });
      } catch (error) {
        return finish({
          ok: false,
          reason: "native-error",
          text: error instanceof Error ? error.message : String(error),
        });
      }
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};
