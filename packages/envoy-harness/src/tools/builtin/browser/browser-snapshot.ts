/**
 * browser_snapshot — accessibility / ARIA tree with actionable refs.
 */

import { z } from "zod";

import type { Tool, ToolResult } from "../../types.js";
import { requireBrowserAccess } from "./gate.js";
import {
  browserSessionKey,
  collectSnapshotRefs,
  formatAccessibilityTree,
  getBrowserSessionManager,
} from "./session.js";
import { textToolOutput } from "../../contract.js";

const params = z.object({});

export const browserSnapshotTool: Tool<typeof params> = {
  name: "browser_snapshot",
  timeoutMs: 30_000,
  isConcurrencySafe: () => true,
  description:
    "Playwright compatibility: return the Oasis SDL scene with @eN / eN refs. " +
    "Prefer oasis_native observe/find for the default Oasis loop. CSS selectors still work with browser_click / browser_type.",
  parameters: params,
  output: textToolOutput,
  async execute(_args, ctx): Promise<ToolResult<string>> {
    const denied = requireBrowserAccess(ctx);
    if (denied) return denied;
    try {
      const mgr = getBrowserSessionManager();
      const page = mgr.getPage(browserSessionKey(ctx));
      if (page === undefined) {
        return {
          content: "No open browser page. Call browser_navigate first.",
          isError: true,
        };
      }
      if (typeof page.observe === "function") {
        const observed = await page.observe();
        page.setRefs(observed.refs);
        return {
          content: `URL: ${page.url()}\n${observed.body}`,
        };
      }
      const tree = await page.accessibilitySnapshot();
      const refs = collectSnapshotRefs(tree);
      page.setRefs(refs);
      const body =
        tree === null
          ? "(empty accessibility tree)"
          : formatAccessibilityTree(tree, refs);
      const ariaFallback =
        tree !== null &&
        typeof tree === "object" &&
        typeof (tree as { ariaSnapshot?: unknown }).ariaSnapshot === "string";
      const headerParts = [
        `URL: ${page.url()}`,
        `Interactive refs: ${refs.length}`,
      ];
      if (ariaFallback && refs.length === 0) {
        headerParts.push(
          "Note: snapshot returned text only (no structured refs). " +
            "Use CSS/role selectors with browser_click / browser_type.",
        );
      }
      const header = `${headerParts.join("\n")}\n`;
      return { content: `${header}\n${body}` };
    } catch (err) {
      return {
        content: err instanceof Error ? err.message : String(err),
        isError: true,
      };
    }
  },
};
