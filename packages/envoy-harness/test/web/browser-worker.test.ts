/**
 * Mesh browser-worker helpers.
 */

import { describe, expect, it } from "vitest";

import {
  BROWSER_WORKER_CAPABILITY,
  BROWSER_WORKER_TOOL_NAMES,
  browserWorkerCapabilities,
  browserWorkerRoutingHint,
} from "../../src/web/browser-worker.js";

describe("browser-worker", () => {
  it("advertises browser-worker capability", () => {
    expect(browserWorkerCapabilities()).toEqual([BROWSER_WORKER_CAPABILITY]);
    expect(browserWorkerCapabilities({ extraCapabilities: ["gpu"] })).toEqual([
      BROWSER_WORKER_CAPABILITY,
      "gpu",
    ]);
  });

  it("lists native-first Oasis tools and Playwright compatibility browser_* tools", () => {
    expect(BROWSER_WORKER_TOOL_NAMES[0]).toBe("oasis_native");
    expect(BROWSER_WORKER_TOOL_NAMES).toContain("oasis_browser");
    expect(BROWSER_WORKER_TOOL_NAMES).toContain("browser_navigate");
    expect(BROWSER_WORKER_TOOL_NAMES).toContain("browser_screenshot");
  });

  it("routing hint mentions capability and native-first Oasis", () => {
    const hint = browserWorkerRoutingHint();
    expect(hint).toContain(BROWSER_WORKER_CAPABILITY);
    expect(hint).toContain("oasis_native");
    expect(hint).toMatch(/Playwright compatibility/u);
  });
});
