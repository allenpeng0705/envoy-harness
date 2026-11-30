import type { JSX } from "react";

export interface EmptyHeroProps {
  ready: boolean;
  sessionId: string | null;
  /**
   * Registered project display name when the session is in one.
   * Omit / null / empty → no-project empty state (never show launch cwd).
   */
  projectName?: string | null;
  /** Opens the project picker; omitted in read-only/embedded hosts. */
  onOpenProject?: () => void;
  /** Optional: open keyboard shortcuts help. */
  onOpenShortcuts?: () => void;
}

export function EmptyHero(props: EmptyHeroProps): JSX.Element {
  if (!props.ready) {
    return (
      <div className="empty-hero">
        <div className="hero-brand-row">
          <span className="brand-mark hero-mark" aria-hidden>
            <svg viewBox="0 0 24 24" width="28" height="28">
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
          <p className="hero-brand">envoy</p>
        </div>
        <p className="hero-sub">Connecting to ACP…</p>
      </div>
    );
  }

  const project = props.projectName?.trim() ?? "";
  const inProject = project.length > 0;

  return (
    <div className="empty-hero">
      <div className="hero-brand-row">
        <span className="brand-mark hero-mark" aria-hidden>
          <svg viewBox="0 0 24 24" width="28" height="28">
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
        <p className="hero-brand">envoy</p>
      </div>
      {inProject ? (
        <>
          <p className="hero-sub">
            Working in <span className="mono">{project}</span>. Ask anything to
            start this session.
          </p>
          <ul className="hero-meta">
            {props.sessionId ? (
              <li className="mono">session · {props.sessionId.slice(0, 8)}…</li>
            ) : null}
          </ul>
          <div className="hero-actions">
            {props.onOpenProject !== undefined ? (
              <button
                type="button"
                className="hero-action secondary"
                onClick={props.onOpenProject}
              >
                Switch project…
              </button>
            ) : null}
            {props.onOpenShortcuts !== undefined ? (
              <button
                type="button"
                className="hero-action secondary"
                onClick={props.onOpenShortcuts}
              >
                Shortcuts (?)
              </button>
            ) : null}
          </div>
        </>
      ) : (
        <>
          <p className="hero-sub">
            No project selected. Open one to work in a directory — or just start
            chatting.
          </p>
          <ul className="hero-meta">
            {props.sessionId ? (
              <li className="mono">session · {props.sessionId.slice(0, 8)}…</li>
            ) : null}
          </ul>
          <div className="hero-actions">
            {props.onOpenProject !== undefined ? (
              <button
                type="button"
                className="hero-action"
                onClick={props.onOpenProject}
              >
                Open a project…
              </button>
            ) : null}
            {props.onOpenShortcuts !== undefined ? (
              <button
                type="button"
                className="hero-action secondary"
                onClick={props.onOpenShortcuts}
              >
                Shortcuts (?)
              </button>
            ) : null}
          </div>
          <p className="hero-hint">
            Without a project, the session uses a private scratch folder — it
            never shows up as a project.
          </p>
        </>
      )}
    </div>
  );
}
