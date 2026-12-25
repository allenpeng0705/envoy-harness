/**
 * @envoymesh/envoy-harness — built-in tools.
 *
 * Coding core is always registered. Browser / mobile packs are
 * registered by hosts only when unlocked (webdev / mobile preset,
 * danger-full-access, or ENVOY_WEB_TOOLS / ENVOY_MOBILE_TOOLS).
 */

export { readFileTool } from "./read-file.js";
export { bashTool, makeBashTool, type MakeBashToolOptions } from "./bash.js";
export { writeTool } from "./write.js";
export { editTool } from "./edit.js";
export { gitTool } from "./git.js";
export { applyPatchTool } from "./apply-patch.js";
export {
  makeGlobTool,
  makeGrepTool,
  makeSpillReadTool,
  type MakeGlobGrepToolsOptions,
} from "./glob-grep.js";
export {
  MOBILE_DEVICE_TOOLS,
  MOBILE_DEVICE_TOOL_NAMES,
  deviceListTool,
  deviceBootTool,
  deviceInstallTool,
  deviceLaunchTool,
  deviceScreenshotTool,
  deviceUiTreeTool,
  deviceTestTool,
  setHostCommandRunner,
} from "./mobile/index.js";
export {
  BROWSER_TOOLS,
  BROWSER_TOOL_NAMES,
  BROWSER_LOOP_TOOLS,
  OASIS_TOOLS,
  browserNavigateTool,
  browserSnapshotTool,
  browserClickTool,
  browserTypeTool,
  browserPressTool,
  browserScreenshotTool,
  browserConsoleTool,
  browserNetworkTool,
  browserCloseTool,
  oasisBrowserTool,
  oasisPrintTool,
  oasisVisualDiffTool,
  oasisMarkdownPdfTool,
  oasisNativeTool,
  setBrowserSessionManager,
} from "./browser/index.js";

import { applyPatchTool } from "./apply-patch.js";
import { bashTool } from "./bash.js";
import { BROWSER_TOOLS } from "./browser/index.js";
import { editTool } from "./edit.js";
import { gitTool } from "./git.js";
import { makeGlobTool, makeGrepTool } from "./glob-grep.js";
import { MOBILE_DEVICE_TOOLS } from "./mobile/index.js";
import { readFileTool } from "./read-file.js";
import { writeTool } from "./write.js";

/**
 * Default coding surface (no browser/mobile). Prefer this for hosts
 * and hermetic tests; unlock domain packs separately.
 */
export const CODING_BUILTIN_TOOLS = [
  readFileTool,
  bashTool,
  writeTool,
  editTool,
  applyPatchTool,
  gitTool,
  makeGlobTool(),
  makeGrepTool(),
] as const;

/**
 * Alias of the coding core. Domain packs are not included — register
 * via `registerDomainBuiltinTools` when unlocked.
 */
export const BUILTIN_TOOLS = CODING_BUILTIN_TOOLS;

/** Full historical catalog (coding + browser + mobile) for tests that need every builtin. */
export const ALL_BUILTIN_TOOLS = [
  ...CODING_BUILTIN_TOOLS,
  ...MOBILE_DEVICE_TOOLS,
  ...BROWSER_TOOLS,
] as const;
