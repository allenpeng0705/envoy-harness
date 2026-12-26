/**
 * Oasis engine + Playwright CDP session manager.
 *
 * Each agent session gets its own Oasis child (DSH-style): Oasis.launch
 * with requestPolicy, startPlaywrightCdpServer, playwright-core
 * connectOverCDP. Chromium is never launched.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { urlNeedsLoopback } from "./request-policy.js";
import type {
  BrowserConsoleEntry,
  BrowserNetworkEntry,
  BrowserPageHandle,
  BrowserSessionManager,
  BrowserSnapshotRef,
} from "./session.js";

export const OASIS_MISSING =
  "Oasis browser runtime is not installed. Reinstall envoy-harness so " +
  "`@oasiswww/browser` is present. Playwright compatibility also needs " +
  "`@oasiswww/playwright playwright-core`. Chromium is not used.";

const MAX_RING = 200;
const STARTUP_TIMEOUT_MS = 30_000;
const INTERACTIVE_KINDS = new Set([
  "BUTTON",
  "LINK",
  "INPUT",
  "TEXTAREA",
  "SELECT",
  "CHECKBOX",
  "RADIO",
  "SWITCH",
  "TAB",
  "MENUITEM",
]);

interface PwPage {
  goto(
    url: string,
    options?: { waitUntil?: string; timeout?: number },
  ): Promise<unknown>;
  locator(selector: string): {
    click(): Promise<void>;
    fill(text: string): Promise<void>;
  };
  addInitScript(script: string): Promise<void>;
  evaluate<T>(pageFunction: (() => T) | string): Promise<T>;
  keyboard: {
    type(text: string): Promise<void>;
    press(key: string): Promise<void>;
  };
  mouse: {
    click(x: number, y: number): Promise<void>;
  };
  screenshot(options?: { type?: string; fullPage?: boolean }): Promise<Buffer>;
  url(): string;
  on(event: string, handler: (...args: never[]) => void): void;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  setDefaultTimeout(timeout: number): void;
  setDefaultNavigationTimeout(timeout: number): void;
}

interface PwCdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

interface PwBrowserContext {
  pages(): PwPage[];
  newPage(): Promise<PwPage>;
  newCDPSession(page: PwPage): Promise<PwCdpSession>;
}

interface PwBrowser {
  contexts(): PwBrowserContext[];
  newContext(options?: { viewport?: { width: number; height: number } }): Promise<PwBrowserContext>;
  close(): Promise<void>;
}

interface PwModule {
  chromium: {
    connectOverCDP(
      endpoint: string,
      options?: { timeout?: number },
    ): Promise<PwBrowser>;
  };
}

interface OasisObserveResult {
  available?: boolean;
  sketch?: string;
  revision?: string;
  snapshot?: {
    nodes?: Array<{
      handle?: string;
      kind?: string;
      name?: string;
      text?: string;
    }>;
  };
  provenance?: { revisionToken?: string };
}

interface OasisResolveResult {
  ok?: boolean;
  reason?: string;
  viewportPoint?: { x?: number; y?: number };
  visible?: boolean;
  occluded?: boolean;
}

export function oasisPlatformSupported(
  platform = process.platform,
  arch = process.arch,
): boolean {
  if (platform === "darwin") return arch === "arm64";
  if (platform === "win32") return arch === "x64" || arch === "arm64";
  if (platform === "linux") return arch === "x64" || arch === "arm64";
  return false;
}

export function oasisHeadedSupported(
  platform = process.platform,
): boolean {
  return platform === "darwin" || platform === "win32";
}

export function oasisBridgeChildPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "oasis-bridge-child.mjs"),
    path.join(
      here,
      "..",
      "..",
      "..",
      "..",
      "src",
      "tools",
      "builtin",
      "browser",
      "oasis-bridge-child.mjs",
    ),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Oasis Playwright bridge child is missing (looked in ${candidates.join(", ")})`,
  );
}

async function loadPlaywrightCore(): Promise<PwModule> {
  try {
    return (await import("playwright-core")) as unknown as PwModule;
  } catch {
    throw new Error(OASIS_MISSING);
  }
}

function waitForEndpoint(
  child: ChildProcess,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(
        new Error(
          `Oasis bridge startup timed out after ${timeoutMs}ms. ${stderr.slice(-2000)}`,
        ),
      );
    }, timeoutMs);
    const finish = (err: Error | undefined, endpoint?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err !== undefined) reject(err);
      else resolve(endpoint ?? "");
    };
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
      const match = /"wsEndpoint"\s*:\s*"(ws:\/\/[^"]+)"/u.exec(stdout);
      if (match?.[1] !== undefined) finish(undefined, match[1]);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = (stderr + chunk.toString()).slice(-12_000);
    });
    child.on("error", (err) => finish(err));
    child.on("exit", (code, signal) => {
      finish(
        new Error(
          `Oasis bridge exited before it was ready (code ${code}, signal ${signal}). ${stderr.slice(-2000)}`,
        ),
      );
    });
  });
}

function normalizeHandle(ref: string): string {
  if (ref.startsWith("@e")) return ref;
  if (/^e\d+$/u.test(ref)) return `@${ref}`;
  return ref;
}

function isOasisHandle(value: string): boolean {
  return /^@?e\d+$/u.test(value);
}

/** Oasis Playwright bridge does not reliably forward console/network events. */
const INSTRUMENT_SCRIPT = `(() => {
  if (window.__envoyHarnessInstalled) return;
  window.__envoyHarnessInstalled = true;
  window.__envoyConsole = [];
  window.__envoyNetwork = [];
  const pushConsole = (type, args) => {
    try {
      window.__envoyConsole.push({
        type,
        text: Array.from(args).map(String).join(" "),
        timestamp: Date.now(),
      });
    } catch {}
  };
  for (const type of ["log", "info", "warn", "warning", "error", "debug"]) {
    const orig = console[type];
    if (typeof orig !== "function") continue;
    console[type] = function () {
      pushConsole(type === "warning" ? "warning" : type, arguments);
      return orig.apply(this, arguments);
    };
  }
  const pushNet = (entry) => {
    try { window.__envoyNetwork.push(entry); } catch {}
  };
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = async function (input, init) {
      const url = typeof input === "string" ? input : (input && input.url) || String(input);
      const method = (init && init.method) || (input && input.method) || "GET";
      try {
        const res = await origFetch.call(this, input, init);
        pushNet({ method, url, status: res.status, resourceType: "fetch", timestamp: Date.now() });
        return res;
      } catch (err) {
        pushNet({ method, url, status: 0, resourceType: "fetch", timestamp: Date.now() });
        throw err;
      }
    };
  }
})();`;

export function collectOasisSnapshotRefs(
  nodes: ReadonlyArray<{ handle?: string; kind?: string; name?: string; text?: string }>,
): BrowserSnapshotRef[] {
  const out: BrowserSnapshotRef[] = [];
  for (const node of nodes) {
    const handle = typeof node.handle === "string" ? node.handle : "";
    const kind = typeof node.kind === "string" ? node.kind.toUpperCase() : "";
    if (handle.length === 0 || !INTERACTIVE_KINDS.has(kind)) continue;
    const name =
      (typeof node.name === "string" && node.name.length > 0
        ? node.name
        : typeof node.text === "string"
          ? node.text
          : undefined) ?? undefined;
    out.push({
      ref: handle,
      role: kind.toLowerCase(),
      ...(name !== undefined ? { name } : {}),
      selector: handle,
    });
  }
  return out;
}

class OasisPlaywrightPageHandle implements BrowserPageHandle {
  private refs = new Map<string, string>();
  private consoleEntries: BrowserConsoleEntry[] = [];
  private networkEntries: BrowserNetworkEntry[] = [];
  private lastRevision = "";

  constructor(
    private readonly page: PwPage,
    private readonly cdp: PwCdpSession,
  ) {
    void this.page.addInitScript(INSTRUMENT_SCRIPT).catch(() => undefined);
    this.page.on("console", ((msg: { type(): string; text(): string }) => {
      this.consoleEntries.push({
        type: msg.type(),
        text: msg.text(),
        timestamp: Date.now(),
      });
      if (this.consoleEntries.length > MAX_RING) {
        this.consoleEntries.splice(0, this.consoleEntries.length - MAX_RING);
      }
    }) as (...args: never[]) => void);
    this.page.on("response", ((res: {
      url(): string;
      status(): number;
      request(): { method(): string; resourceType(): string };
    }) => {
      const req = res.request();
      this.networkEntries.push({
        method: req.method(),
        url: res.url(),
        status: res.status(),
        resourceType: req.resourceType(),
        timestamp: Date.now(),
      });
      if (this.networkEntries.length > MAX_RING) {
        this.networkEntries.splice(0, this.networkEntries.length - MAX_RING);
      }
    }) as (...args: never[]) => void);
  }

  async goto(
    url: string,
    options?: {
      waitUntil?: "load" | "domcontentloaded" | "networkidle";
      timeoutMs?: number;
    },
  ): Promise<void> {
    const waitUntil =
      options?.waitUntil === "networkidle"
        ? "load"
        : (options?.waitUntil ?? "load");
    await this.page.goto(url, {
      waitUntil,
      timeout: options?.timeoutMs ?? 30_000,
    });
    await this.page.evaluate(`(${INSTRUMENT_SCRIPT})`).catch(() => undefined);
    this.networkEntries.push({
      method: "GET",
      url: this.page.url() || url,
      resourceType: "document",
      timestamp: Date.now(),
    });
  }

  private async harvestPageBuffers(): Promise<void> {
    try {
      const harvested = await this.page.evaluate(() => {
        const g = globalThis as unknown as {
          __envoyConsole?: Array<{ type?: string; text?: string; timestamp?: number }>;
          __envoyNetwork?: Array<{
            method?: string;
            url?: string;
            status?: number;
            resourceType?: string;
            timestamp?: number;
          }>;
          performance?: {
            getEntriesByType(type: string): Array<{ name?: string }>;
          };
          location?: { href?: string };
        };
        return {
          console: g.__envoyConsole ?? [],
          network: g.__envoyNetwork ?? [],
          nav: (g.performance?.getEntriesByType("navigation") ?? []).map(
            (e) => e.name ?? "",
          ),
          href: g.location?.href ?? "",
        };
      });
      for (const entry of harvested.console) {
        const text = typeof entry.text === "string" ? entry.text : "";
        const timestamp =
          typeof entry.timestamp === "number" ? entry.timestamp : Date.now();
        if (
          this.consoleEntries.some(
            (e) => e.text === text && e.timestamp === timestamp,
          )
        ) {
          continue;
        }
        this.consoleEntries.push({
          type: typeof entry.type === "string" ? entry.type : "log",
          text,
          timestamp,
        });
      }
      const urls = new Set(this.networkEntries.map((e) => e.url));
      for (const entry of harvested.network) {
        if (typeof entry.url !== "string" || urls.has(entry.url)) continue;
        urls.add(entry.url);
        this.networkEntries.push({
          method: typeof entry.method === "string" ? entry.method : "GET",
          url: entry.url,
          ...(typeof entry.status === "number" ? { status: entry.status } : {}),
          ...(typeof entry.resourceType === "string"
            ? { resourceType: entry.resourceType }
            : {}),
          timestamp:
            typeof entry.timestamp === "number" ? entry.timestamp : Date.now(),
        });
      }
      for (const nav of [...harvested.nav, harvested.href]) {
        if (nav.length === 0 || urls.has(nav)) continue;
        urls.add(nav);
        this.networkEntries.push({
          method: "GET",
          url: nav,
          resourceType: "document",
          timestamp: Date.now(),
        });
      }
      if (this.consoleEntries.length > MAX_RING) {
        this.consoleEntries.splice(0, this.consoleEntries.length - MAX_RING);
      }
      if (this.networkEntries.length > MAX_RING) {
        this.networkEntries.splice(0, this.networkEntries.length - MAX_RING);
      }
    } catch {
      // Page may be closed or evaluation unavailable.
    }
  }

  async accessibilitySnapshot(): Promise<unknown> {
    const observed = await this.observe();
    return {
      role: "WebArea",
      name: "",
      ariaSnapshot: observed.body,
      revision: observed.revision,
    };
  }

  async observe(): Promise<{
    body: string;
    refs: BrowserSnapshotRef[];
    revision: string;
  }> {
    const raw = (await this.cdp.send("Oasis.observeSpatialScene", {
      mode: "viewport",
      includeSnapshot: true,
    })) as OasisObserveResult;
    const revision =
      (typeof raw.revision === "string" && raw.revision) ||
      (typeof raw.provenance?.revisionToken === "string"
        ? raw.provenance.revisionToken
        : "");
    this.lastRevision = revision;
    const sketch =
      typeof raw.sketch === "string" && raw.sketch.length > 0
        ? raw.sketch
        : "(empty Oasis scene)";
    const refs = collectOasisSnapshotRefs(raw.snapshot?.nodes ?? []);
    this.setRefs(refs);
    const header = [
      `Revision: ${revision || "(none)"}`,
      `Interactive refs: ${refs.length}`,
    ].join("\n");
    return { body: `${header}\n\n${sketch}`, refs, revision };
  }

  private resolveTarget(target: { selector?: string; ref?: string }): string {
    if (target.ref !== undefined && target.ref.length > 0) {
      const stored = this.refs.get(target.ref) ?? this.refs.get(normalizeHandle(target.ref));
      if (stored === undefined && !isOasisHandle(target.ref)) {
        throw new Error(
          `Unknown ref "${target.ref}". Call browser_snapshot first and use a listed ref.`,
        );
      }
      return stored ?? normalizeHandle(target.ref);
    }
    if (target.selector !== undefined && target.selector.length > 0) {
      return target.selector;
    }
    throw new Error("Provide selector or ref");
  }

  private async clickHandle(handle: string): Promise<void> {
    const resolved = (await this.cdp.send("Oasis.resolveSceneHandle", {
      handle: normalizeHandle(handle),
      ...(this.lastRevision.length > 0 ? { revision: this.lastRevision } : {}),
    })) as OasisResolveResult;
    if (resolved.ok === false) {
      throw new Error(
        `Oasis refused ${handle}: ${resolved.reason ?? "unresolved"}`,
      );
    }
    if (resolved.visible === false) {
      throw new Error(`Oasis target ${handle} is not visible`);
    }
    if (resolved.occluded === true) {
      throw new Error(`Oasis target ${handle} is occluded`);
    }
    const x = resolved.viewportPoint?.x;
    const y = resolved.viewportPoint?.y;
    if (typeof x !== "number" || typeof y !== "number") {
      throw new Error(`Oasis target ${handle} has no viewport point`);
    }
    await this.page.mouse.click(x, y);
  }

  async click(target: { selector?: string; ref?: string }): Promise<void> {
    const resolved = this.resolveTarget(target);
    if (isOasisHandle(resolved)) {
      await this.clickHandle(resolved);
      return;
    }
    await this.page.locator(resolved).click();
  }

  async type(
    target: { selector?: string; ref?: string },
    text: string,
    options?: { clear?: boolean },
  ): Promise<void> {
    const resolved = this.resolveTarget(target);
    if (isOasisHandle(resolved)) {
      await this.clickHandle(resolved);
      if (options?.clear) {
        await this.page.keyboard.press("Meta+a");
        await this.page.keyboard.press("Backspace");
      }
      await this.page.keyboard.type(text);
      return;
    }
    const loc = this.page.locator(resolved);
    if (options?.clear) {
      await loc.fill(text);
    } else {
      await loc.click();
      await this.page.keyboard.type(text);
    }
  }

  async press(key: string): Promise<void> {
    await this.page.keyboard.press(key);
  }

  async screenshot(): Promise<Buffer> {
    return this.page.screenshot({ type: "png", fullPage: false });
  }

  url(): string {
    return this.page.url();
  }

  setRefs(refs: ReadonlyArray<BrowserSnapshotRef>): void {
    this.refs.clear();
    for (const r of refs) {
      this.refs.set(r.ref, r.selector);
      if (r.ref.startsWith("@")) this.refs.set(r.ref.slice(1), r.selector);
    }
  }

  resolveRef(ref: string): string | undefined {
    return this.refs.get(ref) ?? this.refs.get(normalizeHandle(ref));
  }

  async getConsole(limit = 50): Promise<BrowserConsoleEntry[]> {
    await this.harvestPageBuffers();
    return this.consoleEntries.slice(-Math.max(1, limit));
  }

  async getNetwork(limit = 50): Promise<BrowserNetworkEntry[]> {
    await this.harvestPageBuffers();
    return this.networkEntries.slice(-Math.max(1, limit));
  }
}

interface LiveSession {
  handle: OasisPlaywrightPageHandle;
  browser: PwBrowser;
  child: ChildProcess;
  headed: boolean;
  allowPrivateNetwork: boolean;
}

export class OasisPlaywrightSessionManager implements BrowserSessionManager {
  private readonly pages = new Map<string, LiveSession>();

  private async launch(opts: {
    headed: boolean;
    allowPrivateNetwork: boolean;
  }): Promise<LiveSession> {
    if (!oasisPlatformSupported()) {
      throw new Error(
        `${OASIS_MISSING} This platform is unsupported (${process.platform}-${process.arch}).`,
      );
    }
    if (opts.headed && !oasisHeadedSupported()) {
      throw new Error(
        "Oasis headed viewer is available on macOS and Windows only. Use headed=false on Linux.",
      );
    }
    const childPath = oasisBridgeChildPath();
    const child = spawn(
      process.execPath,
      [
        "--experimental-vm-modules",
        "--disable-warning=ExperimentalWarning",
        childPath,
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([name]) => name !== "OASIS_ALLOW_PRIVATE_NETWORK"),
          ),
          NODE_NO_WARNINGS: "1",
          OASIS_BRIDGE_OPTIONS: JSON.stringify({
            headless: !opts.headed,
            allowPrivateNetwork: opts.allowPrivateNetwork,
            viewport: { width: 1280, height: 800 },
          }),
        },
      },
    );
    try {
      const wsEndpoint = await waitForEndpoint(child, STARTUP_TIMEOUT_MS);
      const pw = await loadPlaywrightCore();
      const browser = await pw.chromium.connectOverCDP(wsEndpoint, {
        timeout: STARTUP_TIMEOUT_MS,
      });
      const context =
        browser.contexts()[0] ??
        (await browser.newContext({ viewport: { width: 1280, height: 800 } }));
      const page = context.pages()[0] ?? (await context.newPage());
      await page.setViewportSize({ width: 1280, height: 800 });
      page.setDefaultTimeout(30_000);
      page.setDefaultNavigationTimeout(30_000);
      const cdp = await context.newCDPSession(page);
      return {
        handle: new OasisPlaywrightPageHandle(page, cdp),
        browser,
        child,
        headed: opts.headed,
        allowPrivateNetwork: opts.allowPrivateNetwork,
      };
    } catch (err) {
      await stopChild(child);
      const msg = err instanceof Error ? err.message : String(err);
      if (/Cannot find package|ERR_MODULE_NOT_FOUND/i.test(msg)) {
        throw new Error(`${OASIS_MISSING} (${msg})`);
      }
      throw err;
    }
  }

  async ensurePage(
    key: string,
    opts?: { headed?: boolean; url?: string },
  ): Promise<BrowserPageHandle> {
    const existing = this.pages.get(key);
    const headed =
      opts?.headed !== undefined
        ? opts.headed === true
        : (existing?.headed ?? false);
    const allowPrivateNetwork =
      opts?.url !== undefined
        ? urlNeedsLoopback(opts.url)
        : (existing?.allowPrivateNetwork ?? false);
    if (
      existing !== undefined &&
      existing.headed === headed &&
      existing.allowPrivateNetwork === allowPrivateNetwork
    ) {
      return existing.handle;
    }
    if (existing !== undefined) {
      await this.close(key);
    }
    const live = await this.launch({ headed, allowPrivateNetwork });
    this.pages.set(key, live);
    return live.handle;
  }

  getPage(key: string): BrowserPageHandle | undefined {
    return this.pages.get(key)?.handle;
  }

  async close(key: string): Promise<void> {
    const entry = this.pages.get(key);
    if (entry === undefined) return;
    this.pages.delete(key);
    await entry.browser.close().catch(() => undefined);
    await stopChild(entry.child);
  }

  async closeAll(): Promise<void> {
    const keys = [...this.pages.keys()];
    for (const k of keys) await this.close(k);
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  try {
    child.stdin?.end();
  } catch {
    // ignore
  }
  const exited = await waitForExit(child, 2000);
  if (exited) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  const stopped = await waitForExit(child, 2000);
  if (!stopped) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}
