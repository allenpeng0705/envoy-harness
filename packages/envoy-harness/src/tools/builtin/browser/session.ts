/**
 * Process-local Oasis + Playwright browser session manager.
 *
 * Injectable for unit tests via {@link setBrowserSessionManager}.
 * Oasis / playwright-core are optional — missing install yields a
 * clear error. Chromium is not launched.
 */

import { OasisPlaywrightSessionManager } from "./oasis-session.js";

export interface BrowserConsoleEntry {
  type: string;
  text: string;
  timestamp: number;
}

export interface BrowserNetworkEntry {
  method: string;
  url: string;
  status?: number;
  resourceType?: string;
  timestamp: number;
}

export interface BrowserSnapshotRef {
  ref: string;
  role?: string;
  name?: string;
  selector: string;
}

export interface BrowserObserveResult {
  body: string;
  refs: BrowserSnapshotRef[];
  revision: string;
}

export interface BrowserPageHandle {
  goto(
    url: string,
    options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeoutMs?: number },
  ): Promise<void>;
  accessibilitySnapshot(): Promise<unknown>;
  /** Oasis SDL observation. Optional so unit-test mocks can omit it. */
  observe?(): Promise<BrowserObserveResult>;
  click(target: { selector?: string; ref?: string }): Promise<void>;
  type(
    target: { selector?: string; ref?: string },
    text: string,
    options?: { clear?: boolean },
  ): Promise<void>;
  press(key: string): Promise<void>;
  screenshot(): Promise<Buffer>;
  url(): string;
  setRefs(refs: ReadonlyArray<BrowserSnapshotRef>): void;
  resolveRef(ref: string): string | undefined;
  getConsole(limit?: number): BrowserConsoleEntry[] | Promise<BrowserConsoleEntry[]>;
  getNetwork(limit?: number): BrowserNetworkEntry[] | Promise<BrowserNetworkEntry[]>;
}

export interface BrowserSessionManager {
  ensurePage(
    key: string,
    opts?: { headed?: boolean; url?: string },
  ): Promise<BrowserPageHandle>;
  getPage(key: string): BrowserPageHandle | undefined;
  close(key: string): Promise<void>;
  closeAll(): Promise<void>;
}

/**
 * Resolve headed mode for a session key.
 * - Explicit `opts.headed` wins.
 * - Otherwise keep `previousHeaded` for this key.
 * - First open defaults to headless (`false`).
 */
export function resolveHeadedMode(
  opts: { headed?: boolean } | undefined,
  previousHeaded: boolean | undefined,
): boolean {
  if (opts?.headed !== undefined) return opts.headed === true;
  if (previousHeaded !== undefined) return previousHeaded;
  return false;
}

/** @deprecated Prefer {@link resolveHeadedMode}. */
export function headedModeForEnsure(
  opts: { headed?: boolean } | undefined,
): boolean {
  return resolveHeadedMode(opts, undefined);
}

let manager: BrowserSessionManager = new OasisPlaywrightSessionManager();

/** Override the process-local session manager (tests). */
export function setBrowserSessionManager(
  next: BrowserSessionManager | undefined,
): void {
  manager = next ?? new OasisPlaywrightSessionManager();
}

export function getBrowserSessionManager(): BrowserSessionManager {
  return manager;
}

/** Stable key for one agent session + cwd. */
export function browserSessionKey(ctx: {
  cwd: string;
  session: { id: string };
}): string {
  return `${ctx.cwd}::${ctx.session.id}`;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "checkbox",
  "radio",
  "combobox",
  "menuitem",
  "tab",
  "switch",
  "searchbox",
]);

function roleNameKey(role: string | undefined, name: string | undefined): string {
  return `${role ?? ""}\0${name ?? ""}`;
}

/**
 * Walk an a11y snapshot tree and assign `e1`, `e2`, … refs with
 * best-effort Playwright role selectors. Duplicate role+name pairs
 * get `>> nth=N` so refs stay unambiguous.
 */
export function collectSnapshotRefs(
  node: unknown,
  out: BrowserSnapshotRef[] = [],
  counter = { n: 0 },
  roleNameCounts = new Map<string, number>(),
): BrowserSnapshotRef[] {
  if (node === null || typeof node !== "object") return out;
  const n = node as Record<string, unknown>;
  // ariaSnapshot fallback: no structured tree — no refs.
  if (typeof n["ariaSnapshot"] === "string") return out;

  const role = typeof n["role"] === "string" ? n["role"] : undefined;
  const name = typeof n["name"] === "string" ? n["name"] : undefined;
  const interactive = role !== undefined && INTERACTIVE_ROLES.has(role);
  if (interactive) {
    counter.n += 1;
    const ref = `e${counter.n}`;
    const key = roleNameKey(role, name);
    const nth = roleNameCounts.get(key) ?? 0;
    roleNameCounts.set(key, nth + 1);
    let selector: string;
    if (name !== undefined && name.length > 0 && role !== undefined) {
      const escaped = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      selector = `role=${role}[name="${escaped}"]`;
    } else if (role !== undefined) {
      selector = `role=${role}`;
    } else {
      selector = `text=${JSON.stringify(name ?? "")}`;
    }
    if (nth > 0) {
      selector = `${selector} >> nth=${nth}`;
    }
    out.push({
      ref,
      ...(role !== undefined ? { role } : {}),
      ...(name !== undefined ? { name } : {}),
      selector,
    });
  }
  const children = n["children"];
  if (Array.isArray(children)) {
    for (const child of children) {
      collectSnapshotRefs(child, out, counter, roleNameCounts);
    }
  }
  return out;
}

/**
 * Pretty-print a11y tree with refs annotated in DFS order
 * (matches {@link collectSnapshotRefs}).
 */
export function formatAccessibilityTree(
  node: unknown,
  refs: ReadonlyArray<BrowserSnapshotRef>,
  indent = 0,
  cursor = { i: 0 },
): string {
  if (node === null || typeof node !== "object") return "";
  const n = node as Record<string, unknown>;
  if (typeof n["ariaSnapshot"] === "string") {
    return String(n["ariaSnapshot"]);
  }
  const role = typeof n["role"] === "string" ? n["role"] : "node";
  const name = typeof n["name"] === "string" ? n["name"] : "";
  const pad = "  ".repeat(indent);
  let refSuffix = "";
  if (INTERACTIVE_ROLES.has(role) && cursor.i < refs.length) {
    const match = refs[cursor.i];
    if (
      match !== undefined &&
      match.role === role &&
      (match.name ?? "") === name
    ) {
      refSuffix = ` [ref=${match.ref}]`;
      cursor.i += 1;
    }
  }
  const namePart = name.length > 0 ? ` "${name}"` : "";
  const lines = [`${pad}- ${role}${namePart}${refSuffix}`];
  const children = n["children"];
  if (Array.isArray(children)) {
    for (const child of children) {
      const sub = formatAccessibilityTree(child, refs, indent + 1, cursor);
      if (sub.length > 0) lines.push(sub);
    }
  }
  return lines.join("\n");
}
