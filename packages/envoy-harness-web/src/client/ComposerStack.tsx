import { useEffect, useState, type JSX, type ReactNode } from "react";

const STORAGE_KEY = "eh-web-composer-stack-open";

function readOpen(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

export interface ComposerStackProps {
  /** Context strip / changes / hints — may each be null. */
  children: ReactNode;
  /** When false, render nothing (no toggle chrome). */
  hasContent: boolean;
}

/**
 * Wave 10 — collapsible wrapper for secondary composer docks.
 * Permission dock stays outside this stack so approvals stay visible.
 */
export function ComposerStack(props: ComposerStackProps): JSX.Element | null {
  const [open, setOpen] = useState(readOpen);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, open ? "1" : "0");
    } catch {
      // ignore
    }
  }, [open]);

  if (!props.hasContent) return null;

  return (
    <div className="composer-stack">
      <button
        type="button"
        className="composer-stack-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span aria-hidden>{open ? "▾" : "▸"}</span>
        <span>Context</span>
        <span className="muted composer-stack-hint">
          {open ? "hide docks" : "show cwd · changes · hints"}
        </span>
      </button>
      {open ? <div className="composer-stack-body">{props.children}</div> : null}
    </div>
  );
}
