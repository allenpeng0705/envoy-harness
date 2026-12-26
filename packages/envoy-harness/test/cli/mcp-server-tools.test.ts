/**
 * The MCP stdio server registers the same default domain catalog as ACP.
 */

import { describe, expect, it } from "vitest";

import { createMcpServerTools } from "../../src/cli/run/mcp.js";

describe("createMcpServerTools", () => {
  it("registers oasis, browser, and device tools without a named preset", async () => {
    const tools = await createMcpServerTools();
    expect(tools.get("read_file")).toBeDefined();
    expect(tools.get("oasis_native")).toBeDefined();
    expect(tools.get("oasis_browser")).toBeDefined();
    expect(tools.get("browser_navigate")).toBeDefined();
    expect(tools.get("device_list")).toBeDefined();
    const names = tools.names();
    expect(names.indexOf("oasis_native")).toBeLessThan(names.indexOf("oasis_browser"));
    expect(names.indexOf("oasis_browser")).toBeLessThan(
      names.indexOf("browser_navigate"),
    );
  });
});
