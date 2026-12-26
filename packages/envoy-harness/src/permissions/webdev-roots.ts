/**
 * Writable roots + helpers for the `webdev` permission preset
 * (frontend caches; Oasis needs no Chromium download dir).
 */

import * as path from "node:path";

import { sandboxModeAllowsDomainTools } from "./domain-mode.js";

/** Env override that unlocks `browser_*` tools without a sandbox policy. */
export const ENVOY_WEB_TOOLS_ENV = "ENVOY_WEB_TOOLS";

/**
 * Typical Vite / Next / SPA build caches.
 * Expanded into `writableRoots` when `permissionPreset = "webdev"`.
 */
export function webdevWritableRoots(opts: {
  cwd: string;
  homeDir?: string;
}): string[] {
  return [
    path.join(opts.cwd, "node_modules", ".vite"),
    path.join(opts.cwd, "node_modules", ".cache"),
    path.join(opts.cwd, ".next"),
    path.join(opts.cwd, "dist"),
    path.join(opts.cwd, ".nuxt"),
    path.join(opts.cwd, ".output"),
    path.join(opts.cwd, ".svelte-kit"),
    path.join(opts.cwd, "playwright-report"),
    path.join(opts.cwd, "test-results"),
  ];
}

/**
 * True when a root looks like a webdev / Playwright cache path.
 *
 * Deliberately does **not** treat a bare project `dist/` (or generic
 * `test-results/`) as webdev — that would unlock `browser_*` under
 * default workspace-write for unrelated stacks (Rust, Python, etc.).
 * High-signal markers only: Vite/Next/Nuxt/SvelteKit caches and
 * Playwright report dirs.
 */
export function isWebdevWritableRoot(root: string): boolean {
  const normalized = root.replace(/\\/g, "/").toLowerCase();
  return (
    normalized.includes("/.vite") ||
    normalized.includes("/node_modules/.cache") ||
    normalized.includes("/.next") ||
    normalized.includes("/.nuxt") ||
    normalized.includes("/.output") ||
    normalized.includes("/.svelte-kit") ||
    normalized.includes("/playwright-report")
  );
}

/**
 * Gate for first-party `browser_*` / `oasis_*` tools.
 *
 * The model may call them under the normal sandbox modes so hosts do not
 * need a manual Tools=Browser preset. Direct callers without a policy
 * still need `ENVOY_WEB_TOOLS=1`. High-signal webdev roots remain a
 * compatibility unlock for older hosts.
 */
export function isWebBrowserAccessAllowed(policy?: {
  mode?: string;
  networkAccess?: boolean;
  writableRoots?: ReadonlyArray<string>;
}): boolean {
  if (process.env[ENVOY_WEB_TOOLS_ENV] === "1") return true;
  if (sandboxModeAllowsDomainTools(policy?.mode)) return true;
  const roots = policy?.writableRoots ?? [];
  if (roots.some((r) => isWebdevWritableRoot(r))) return true;
  return false;
}
