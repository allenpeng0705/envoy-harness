import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import type { SessionSummary } from "./acp/host.js";
import { ConnectionIndicator } from "./ConnectionIndicator.js";
import type { ConnectionState } from "./acp/host.js";
import {
  filterSessions,
  formatSessionWhen,
  groupSessionsByProject,
  visibleSessions,
  type RegisteredProject,
} from "./session-groups.js";
import { isWebUiScratchCwd, shortPathLabel } from "./path-display.js";

export interface SessionRailProps {
  connectionState: ConnectionState;
  retryAttempt: number;
  onReconnect: () => void;
  sessions: SessionSummary[];
  /** Manual workspace registry — the only source of "Projects" sections. */
  workspaces: readonly RegisteredProject[];
  activeSessionId: string | null;
  pinnedIds: ReadonlySet<string>;
  archivedIds: ReadonlySet<string>;
  onTogglePin: (id: string) => void;
  onToggleArchive: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onDelete: (id: string) => void;
  onNewSession: () => void;
  onNewSessionIn: (cwd: string) => void;
  onOpenProjects: () => void;
  onResume: (id: string) => void;
  onOpenSettings: () => void;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  provider: string;
  model: string;
  /** Harness version from ACP config (same as CLI `--version`). */
  version?: string;
}

export function SessionRail(props: SessionRailProps): JSX.Element {
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [menuId, setMenuId] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; right: number } | null>(
    null,
  );
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const renameRef = useRef<HTMLInputElement>(null);

  const openSessionMenu = (
    id: string,
    anchor: HTMLElement | null,
  ): void => {
    setConfirmDeleteId(null);
    if (menuId === id) {
      setMenuId(null);
      setMenuPos(null);
      return;
    }
    if (anchor) {
      const r = anchor.getBoundingClientRect();
      setMenuPos({
        top: Math.min(r.bottom + 4, window.innerHeight - 8),
        right: Math.max(8, window.innerWidth - r.right),
      });
    } else {
      setMenuPos({ top: 48, right: 16 });
    }
    setMenuId(id);
  };

  const closeSessionMenu = (): void => {
    setMenuId(null);
    setConfirmDeleteId(null);
    setMenuPos(null);
  };

  const archivedCount = useMemo(() => {
    let n = 0;
    for (const s of props.sessions) {
      if (props.archivedIds.has(s.id)) n += 1;
    }
    return n;
  }, [props.sessions, props.archivedIds]);

  const { projectGroups, orphanSessions } = useMemo(() => {
    const visible = visibleSessions(
      props.sessions,
      props.archivedIds,
      showArchived,
    );
    const filtered = filterSessions(visible, query);
    const groups = groupSessionsByProject(
      filtered,
      props.pinnedIds,
      props.workspaces,
      { includeUngrouped: true },
    );
    const q = query.trim();
    const projects = groups.filter(
      (g) => g.cwd !== "" && (q.length === 0 || g.sessions.length > 0),
    );
    const orphans = groups.find((g) => g.cwd === "")?.sessions ?? [];
    return { projectGroups: projects, orphanSessions: orphans };
  }, [
    props.sessions,
    props.workspaces,
    props.archivedIds,
    props.pinnedIds,
    query,
    showArchived,
  ]);

  useEffect(() => {
    if (menuId === null && confirmDeleteId === null) return;
    const onPointer = (e: PointerEvent): void => {
      const t = e.target as Node | null;
      if (menuRef.current && t && !menuRef.current.contains(t)) {
        closeSessionMenu();
      }
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        closeSessionMenu();
        setRenamingId(null);
      }
    };
    const onScroll = (): void => {
      // Fixed menus follow neither the list nor the viewport scroll of the
      // rail — close on scroll instead of chasing offsets.
      closeSessionMenu();
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", closeSessionMenu);
    // Capture scroll from the overflowing session list(s).
    const lists = document.querySelectorAll(".session-rail .session-list");
    for (const el of lists) el.addEventListener("scroll", onScroll);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", closeSessionMenu);
      for (const el of lists) el.removeEventListener("scroll", onScroll);
    };
  }, [menuId, confirmDeleteId]);

  useEffect(() => {
    if (renamingId) renameRef.current?.focus();
  }, [renamingId]);

  const commitRename = (id: string): void => {
    const title = renameDraft.trim();
    setRenamingId(null);
    if (title !== "") props.onRename(id, title);
  };

  const renderSession = (s: SessionSummary): JSX.Element => {
    const pinned = props.pinnedIds.has(s.id);
    const archived = props.archivedIds.has(s.id);
    const when = formatSessionWhen(s.mtimeMs);
    const metaParts = [
      `${s.messageCount} msg${s.messageCount === 1 ? "" : "s"}`,
      ...(when ? [when] : []),
      s.id.slice(0, 8),
    ];
    const menuOpen = menuId === s.id;
    const deleting = confirmDeleteId === s.id;
    const renaming = renamingId === s.id;

    return (
      <li
        key={s.id}
        className={`session-item${archived ? " archived" : ""}`}
      >
        {renaming ? (
          <form
            className="session-rename"
            onSubmit={(e) => {
              e.preventDefault();
              commitRename(s.id);
            }}
          >
            <input
              ref={renameRef}
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              aria-label="Session title"
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setRenamingId(null);
                }
              }}
            />
            <button type="submit" className="icon-btn tiny" title="Save">
              ✓
            </button>
            <button
              type="button"
              className="icon-btn tiny"
              title="Cancel"
              onClick={() => setRenamingId(null)}
            >
              ×
            </button>
          </form>
        ) : (
          <>
            <button
              type="button"
              className={
                s.id === props.activeSessionId
                  ? "session-row active"
                  : "session-row"
              }
              onClick={() => props.onResume(s.id)}
            >
              <span className="session-title">
                {pinned ? "★ " : ""}
                {archived ? "▾ " : ""}
                {s.title?.trim() || "Untitled session"}
              </span>
              <span className="session-meta mono">
                {metaParts.join(" · ")}
              </span>
              {s.cwd !== undefined &&
              s.cwd.trim().length > 0 &&
              !isWebUiScratchCwd(s.cwd) ? (
                <span className="session-cwd mono" title={s.cwd}>
                  {shortPathLabel(s.cwd, 36)}
                </span>
              ) : null}
            </button>
            <div className="session-actions">
              <button
                type="button"
                className="icon-btn tiny session-menu-btn"
                title="Session actions"
                aria-label={`Actions for ${s.title ?? s.id}`}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={(e) => {
                  openSessionMenu(s.id, e.currentTarget);
                }}
              >
                ⋯
              </button>
              {menuOpen && menuPos && !deleting ? (
                <div
                  className="session-menu"
                  role="menu"
                  ref={menuRef}
                  style={{ top: menuPos.top, right: menuPos.right }}
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      props.onTogglePin(s.id);
                      closeSessionMenu();
                    }}
                  >
                    {pinned ? "Unpin" : "Pin"}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      props.onToggleArchive(s.id);
                      closeSessionMenu();
                    }}
                  >
                    {archived ? "Unarchive" : "Archive"}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setRenameDraft(s.title ?? "");
                      setRenamingId(s.id);
                      closeSessionMenu();
                    }}
                  >
                    Rename…
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="danger"
                    onClick={() => {
                      setConfirmDeleteId(s.id);
                      setMenuId(s.id);
                    }}
                  >
                    Delete…
                  </button>
                </div>
              ) : null}
              {deleting && menuPos ? (
                <div
                  className="session-menu session-delete-confirm"
                  role="dialog"
                  ref={menuRef}
                  style={{ top: menuPos.top, right: menuPos.right }}
                >
                  <p>Delete this session?</p>
                  <div className="session-delete-actions">
                    <button
                      type="button"
                      className="danger"
                      onClick={() => {
                        props.onDelete(s.id);
                        closeSessionMenu();
                      }}
                    >
                      Delete
                    </button>
                    <button type="button" onClick={closeSessionMenu}>
                      Cancel
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          </>
        )}
      </li>
    );
  };

  return (
    <aside
      className={`session-rail${props.collapsed ? " collapsed" : ""}`}
      aria-label="Sessions"
    >
      <div className="rail-head">
        {!props.collapsed ? (
          <>
            <div className="brand-lockup">
              <span className="brand-mark" aria-hidden>
                <svg viewBox="0 0 24 24" width="18" height="18">
                  <circle
                    cx="12"
                    cy="12"
                    r="10"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                  />
                  <path
                    d="M7 13.5c2.2 2.4 7.8 2.4 10 0"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                  />
                  <circle cx="9" cy="10" r="1.2" fill="currentColor" />
                  <circle cx="15" cy="10" r="1.2" fill="currentColor" />
                </svg>
              </span>
              <p className="brand">envoy</p>
            </div>
            <ConnectionIndicator
              state={props.connectionState}
              retryAttempt={props.retryAttempt}
              onReconnect={props.onReconnect}
            />
          </>
        ) : null}
        <button
          type="button"
          className="icon-btn"
          title={props.collapsed ? "Expand sidebar" : "Collapse sidebar"}
          onClick={props.onToggleCollapsed}
        >
          {props.collapsed ? "»" : "«"}
        </button>
      </div>

      {!props.collapsed ? (
        <>
          <button
            type="button"
            className="primary new-session"
            onClick={props.onNewSession}
          >
            New session
          </button>
          <button
            type="button"
            className="new-session-secondary"
            onClick={props.onOpenProjects}
          >
            Open project…
          </button>

          <div className="session-browser-tools">
            <label className="session-search">
              <span className="sr-only">Filter sessions</span>
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter title, id, path…"
                aria-label="Filter sessions"
              />
            </label>
            {archivedCount > 0 ? (
              <button
                type="button"
                className={`session-archive-toggle${showArchived ? " active" : ""}`}
                aria-pressed={showArchived}
                onClick={() => setShowArchived((v) => !v)}
              >
                {showArchived
                  ? `Hide archived (${archivedCount})`
                  : `Show archived (${archivedCount})`}
              </button>
            ) : null}
          </div>

          <p className="rail-section">Projects</p>
          <ul className="session-list">
            {projectGroups.length === 0 ? (
              <li className="muted">
                {query.trim().length > 0 && orphanSessions.length === 0
                  ? "No matching sessions"
                  : props.workspaces.length === 0
                    ? "No projects yet — add one with Open project…"
                    : "No sessions in projects yet"}
              </li>
            ) : (
              projectGroups.map((g) => (
                <li key={g.cwd} className="project-group">
                  <div className="project-head">
                    <span className="project-name" title={g.cwd}>
                      {g.label}
                    </span>
                    <button
                      type="button"
                      className="icon-btn tiny"
                      title={`New session in ${g.cwd}`}
                      aria-label={`New session in ${g.label}`}
                      onClick={() => props.onNewSessionIn(g.cwd)}
                    >
                      +
                    </button>
                  </div>
                  <p className="project-path mono" title={g.cwd}>
                    {g.cwd}
                  </p>
                  <ul className="project-sessions">
                    {g.sessions.map(renderSession)}
                  </ul>
                </li>
              ))
            )}
          </ul>

          {orphanSessions.length > 0 ? (
            <>
              <p className="rail-section">Sessions</p>
              <ul className="session-list orphan-sessions">
                {orphanSessions.map(renderSession)}
              </ul>
            </>
          ) : null}

          <div className="rail-foot">
            <p className="muted compact">
              {props.version ? `v${props.version}` : null}
              {props.version ? " · " : null}
              {props.provider || "provider?"}
              {props.model ? ` / ${props.model}` : ""}
            </p>
            <button type="button" onClick={props.onOpenSettings}>
              Settings
            </button>
          </div>
        </>
      ) : (
        <div className="rail-collapsed-actions">
          <button
            type="button"
            className="icon-btn"
            title="New session"
            onClick={props.onNewSession}
          >
            +
          </button>
          <button
            type="button"
            className="icon-btn"
            title="Open project"
            onClick={props.onOpenProjects}
          >
            ▤
          </button>
          <button
            type="button"
            className="icon-btn"
            title="Settings"
            onClick={props.onOpenSettings}
          >
            ⚙
          </button>
        </div>
      )}
    </aside>
  );
}
