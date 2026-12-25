/**
 * Shared helpers for Oasis tool implementations.
 */

import type { ToolContext, ToolResult } from "../../types.js";
import { getOasisToolConfig } from "./oasis-managers.js";
import { loadOasisRuntime } from "./oasis-runtime-loader.js";
import {
  hostnameOf,
  isLoopbackHostname,
  isPrivateAddress,
} from "./request-policy.js";

export function agentKey(ctx: ToolContext): string {
  return ctx.session.id;
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export async function encodeResult(
  result: Record<string, unknown>,
): Promise<ToolResult<string>> {
  const runtime = await loadOasisRuntime();
  const cleaned = runtime.util.cleanJson(result) as Record<string, unknown>;
  const text =
    typeof cleaned.text === "string" ? cleaned.text : JSON.stringify(cleaned);
  return {
    content: `${text}\n${JSON.stringify(cleaned)}`,
    ...(cleaned.ok === false ? { isError: true } : {}),
  };
}

export function fail(text: string): ToolResult<string> {
  return { content: text, isError: true };
}

export function validateViewport(
  util: {
    optionalNumber: (
      v: unknown,
      n: string,
      o?: { integer?: boolean; min?: number },
    ) => number | undefined;
  },
  value: unknown,
  fallback: { width: number; height: number },
): { width: number; height: number } {
  if (value === undefined) return { ...fallback };
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("viewport must be an object with width and height");
  }
  const rec = value as Record<string, unknown>;
  const width = util.optionalNumber(rec.width, "viewport.width", {
    integer: true,
    min: 1,
  });
  const height = util.optionalNumber(rec.height, "viewport.height", {
    integer: true,
    min: 1,
  });
  if (width === undefined || height === undefined) {
    throw new Error("viewport requires width and height");
  }
  return { width, height };
}

function isPrivateBrowserUrl(url: string): boolean {
  try {
    const host = hostnameOf(new URL(url).hostname);
    return isLoopbackHostname(host) || isPrivateAddress(host);
  } catch {
    return false;
  }
}

export function sessionAllowsPrivateNetwork(
  session: { launchOptions?: Record<string, unknown> } | undefined,
): boolean {
  return session?.launchOptions?.allowPrivateNetwork === true;
}

export function refusePrivateBrowserUrl(
  url: string,
  allowPrivateNetwork: boolean,
): void {
  if (!allowPrivateNetwork && isPrivateBrowserUrl(url)) {
    throw new Error(
      "Oasis refused a private/loopback URL. Pass options.allowPrivateNetwork=true only for a trusted local target.",
    );
  }
}

export async function prepareNativeCallParams(
  method: string,
  params: Record<string, unknown>,
  cwd: string,
): Promise<Record<string, unknown>> {
  const runtime = await loadOasisRuntime();
  const util = runtime.util;
  const config = getOasisToolConfig();
  if (method === "Oasis.setInputFiles") {
    if (!Array.isArray(params.files)) {
      throw new Error("Oasis.setInputFiles requires params.files to be an array");
    }
    const files: string[] = [];
    for (let index = 0; index < params.files.length; index += 1) {
      files.push(
        await util.resolveWorkspacePath(String(params.files[index]), cwd, {
          allowOutside: config.allowOutsideWorkspace,
          mustExist: true,
          label: `params.files[${index}]`,
        }),
      );
    }
    return { ...params, files };
  }
  if (method === "Oasis.setDownloadBehavior" && params.behavior === "allow") {
    if (typeof params.downloadPath !== "string" || params.downloadPath.trim().length === 0) {
      throw new Error('Oasis.setDownloadBehavior behavior "allow" requires a downloadPath');
    }
    const downloadPath = await util.resolveWorkspaceDirectory(params.downloadPath, cwd, {
      allowOutside: config.allowOutsideWorkspace,
      label: "params.downloadPath",
    });
    return { ...params, downloadPath };
  }
  return params;
}

export function redactNativeFindResult(
  result: unknown,
  isSensitive: (node: unknown) => boolean,
): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const rec = result as Record<string, unknown>;
  if (!Array.isArray(rec.matches)) return result;
  return {
    ...rec,
    matches: rec.matches.map((match) => {
      if (!isSensitive(match) || !match || typeof match !== "object") return match;
      const redacted = { ...(match as Record<string, unknown>) };
      delete redacted.href;
      delete redacted.value;
      delete redacted.placeholder;
      delete redacted.options;
      return redacted;
    }),
  };
}
