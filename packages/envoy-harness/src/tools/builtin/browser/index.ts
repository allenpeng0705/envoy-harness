/**
 * First-party browser tools. Native Oasis CDP is the default path;
 * Playwright client tools remain for compatibility.
 */

export { browserNavigateTool } from "./browser-navigate.js";
export { browserSnapshotTool } from "./browser-snapshot.js";
export { browserClickTool } from "./browser-click.js";
export { browserTypeTool } from "./browser-type.js";
export { browserPressTool } from "./browser-press.js";
export { browserScreenshotTool } from "./browser-screenshot.js";
export { browserConsoleTool } from "./browser-console.js";
export { browserNetworkTool } from "./browser-network.js";
export { browserCloseTool } from "./browser-close.js";
export {
  oasisBrowserTool,
  oasisPrintTool,
  oasisBatchTool,
  oasisVisualDiffTool,
  oasisMarkdownPdfTool,
  oasisNativeTool,
  OASIS_TOOLS,
} from "./oasis-tools.js";
export {
  configureOasisTools,
  closeAllOasisToolSessions,
  closeOasisToolSessionsForAgent,
  resetOasisToolManagersForTests,
} from "./oasis-managers.js";
export {
  OASIS_BROWSER_ACTIONS,
  OASIS_NATIVE_ACTIONS,
  OASIS_NATIVE_METHODS,
  OASIS_PRINT_FORMATS,
} from "./oasis-config.js";
export {
  requireBrowserAccess,
  browserAccessDeniedResult,
} from "./gate.js";
export {
  browserSessionKey,
  collectSnapshotRefs,
  formatAccessibilityTree,
  getBrowserSessionManager,
  headedModeForEnsure,
  resolveHeadedMode,
  setBrowserSessionManager,
  type BrowserConsoleEntry,
  type BrowserNetworkEntry,
  type BrowserPageHandle,
  type BrowserSessionManager,
  type BrowserSnapshotRef,
} from "./session.js";

import { browserClickTool } from "./browser-click.js";
import { browserCloseTool } from "./browser-close.js";
import { browserConsoleTool } from "./browser-console.js";
import { browserNavigateTool } from "./browser-navigate.js";
import { browserNetworkTool } from "./browser-network.js";
import { browserPressTool } from "./browser-press.js";
import { browserScreenshotTool } from "./browser-screenshot.js";
import { browserSnapshotTool } from "./browser-snapshot.js";
import { browserTypeTool } from "./browser-type.js";
import { OASIS_TOOLS } from "./oasis-tools.js";

/** Coding-loop `browser_*` tools, registration order. */
export const BROWSER_LOOP_TOOLS = [
  browserNavigateTool,
  browserSnapshotTool,
  browserClickTool,
  browserTypeTool,
  browserPressTool,
  browserScreenshotTool,
  browserConsoleTool,
  browserNetworkTool,
  browserCloseTool,
] as const;

/**
 * All browser builtins. Native Oasis tools first, then Playwright
 * compatibility (`oasis_browser` and `browser_*`).
 */
export const BROWSER_TOOLS = [...OASIS_TOOLS, ...BROWSER_LOOP_TOOLS] as const;

export const BROWSER_TOOL_NAMES = BROWSER_TOOLS.map((t) => t.name);

/** Close Playwright `browser_*` pages and Oasis native/bridge children. */
export async function closeAllBrowserToolSessions(): Promise<void> {
  const { getBrowserSessionManager } = await import("./session.js");
  const { closeAllOasisToolSessions } = await import("./oasis-managers.js");
  await Promise.all([
    getBrowserSessionManager().closeAll(),
    closeAllOasisToolSessions(),
  ]);
}
