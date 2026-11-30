import { useEffect, type JSX } from "react";

export interface ShortcutsHelpProps {
  open: boolean;
  onClose: () => void;
}

const ROWS: ReadonlyArray<{ keys: string; action: string }> = [
  { keys: "⌘/Ctrl + K", action: "Focus composer" },
  { keys: "Esc", action: "Stop turn · deny permission · cancel question" },
  { keys: "?", action: "Show this shortcuts sheet" },
  { keys: "/", action: "Open slash command palette (in composer)" },
  { keys: "Enter", action: "Send (or queue while busy — see Settings)" },
  { keys: "Split | / —", action: "Split focused pane right / below" },
];

export function ShortcutsHelp(props: ShortcutsHelpProps): JSX.Element | null {
  useEffect(() => {
    if (!props.open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      // Capture + stopImmediatePropagation so permission/ask Esc handlers
      // do not also fire while this sheet is open.
      e.stopImmediatePropagation();
      props.onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [props]);

  if (!props.open) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="shortcuts-title"
      data-eh-modal="shortcuts"
      onClick={props.onClose}
    >
      <div
        className="modal shortcuts-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="shortcuts-title">Keyboard shortcuts</h2>
        <table className="shortcuts-table">
          <tbody>
            {ROWS.map((row) => (
              <tr key={row.keys}>
                <th scope="row">
                  <kbd>{row.keys}</kbd>
                </th>
                <td>{row.action}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted compact">
          Session tabs keep multiple chats open; use{" "}
          <strong>Split right</strong> / <strong>Split below</strong> for
          side-by-side panes. Closing a tab keeps the session in the sidebar.
        </p>
        <div className="modal-actions">
          <button type="button" className="primary" onClick={props.onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
