import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { ChatMessage } from "./acp/host.js";
import { MarkdownBody } from "./MarkdownBody.js";
import { ToolCard } from "./ToolCard.js";
import { transcriptRoleLabel } from "./transcript-role.js";
import {
  groupTranscript,
  type TranscriptItem,
} from "./transcript-utils.js";

export interface TranscriptProps {
  messages: ChatMessage[];
  busy: boolean;
  error: string | null;
  showConnectionError: boolean;
  empty: ReactNode;
}

function ActivityFold(props: {
  messages: ChatMessage[];
  defaultOpen?: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(props.defaultOpen === true);
  const n = props.messages.length;
  const label =
    n === 1
      ? props.messages[0]!.text.slice(0, 80)
      : `${n} activity steps`;
  return (
    <article className="bubble activity">
      <button
        type="button"
        className="activity-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="activity-chevron">{open ? "▾" : "▸"}</span>
        <span className="activity-label">{label}</span>
      </button>
      {open ? (
        <ul className="activity-list">
          {props.messages.map((m) => (
            <li key={m.id}>
              <span className="activity-role">
                {transcriptRoleLabel(m.role)}
              </span>
              <pre>{m.text}</pre>
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}

function itemMatchesQuery(item: TranscriptItem, q: string): boolean {
  if (q === "") return true;
  const needle = q.toLowerCase();
  if (item.kind === "activity") {
    return item.messages.some(
      (m) =>
        m.text.toLowerCase().includes(needle) ||
        m.role.toLowerCase().includes(needle),
    );
  }
  const m = item.message;
  return (
    m.text.toLowerCase().includes(needle) ||
    m.role.toLowerCase().includes(needle) ||
    (m.tool?.toolName ?? "").toLowerCase().includes(needle) ||
    (m.tool?.summary ?? "").toLowerCase().includes(needle)
  );
}

function RenderItem(props: { item: TranscriptItem }): JSX.Element {
  const { item } = props;
  if (item.kind === "activity") {
    return (
      <ActivityFold
        messages={item.messages}
        defaultOpen={item.messages.length <= 2}
      />
    );
  }
  if (item.kind === "tool") {
    return <ToolCard message={item.message} />;
  }
  const m = item.message;
  return (
    <article className={`bubble ${m.role}`}>
      <header>{transcriptRoleLabel(m.role)}</header>
      {m.role === "assistant" || m.role === "user" ? (
        <MarkdownBody text={m.text} />
      ) : (
        <pre>{m.text}</pre>
      )}
    </article>
  );
}

const VIRTUALIZE_THRESHOLD = 40;

export function Transcript(props: TranscriptProps): JSX.Element {
  const parentRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [query, setQuery] = useState("");
  const allItems = useMemo(
    () => groupTranscript(props.messages),
    [props.messages],
  );
  const items = useMemo(
    () => allItems.filter((item) => itemMatchesQuery(item, query.trim())),
    [allItems, query],
  );
  const useVirtual = items.length >= VIRTUALIZE_THRESHOLD && query.trim() === "";

  const virtualizer = useVirtualizer({
    count: useVirtual ? items.length : 0,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 120,
    overscan: 8,
  });

  useEffect(() => {
    const el = parentRef.current;
    if (!el || !stickRef.current) return;
    // Always scroll to the absolute bottom so the busy/error footer stays
    // in view (virtual scrollToIndex alone can leave the hint clipped).
    const stickBottom = (): void => {
      const node = parentRef.current;
      if (!node || !stickRef.current) return;
      node.scrollTop = node.scrollHeight;
    };
    if (useVirtual && items.length > 0) {
      virtualizer.scrollToIndex(items.length - 1, { align: "end" });
      requestAnimationFrame(stickBottom);
    } else {
      stickBottom();
    }
  }, [props.messages, props.busy, useVirtual, items.length, virtualizer]);

  const showSearch = props.messages.length > 0;

  return (
    <div className="transcript-shell">
      {showSearch ? (
        <div className="transcript-search">
          <label className="sr-only" htmlFor="eh-transcript-search">
            Search transcript
          </label>
          <input
            id="eh-transcript-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search transcript…"
            aria-label="Search transcript"
          />
          {query.trim() !== "" ? (
            <span className="muted transcript-search-count">
              {items.length}/{allItems.length}
            </span>
          ) : null}
        </div>
      ) : null}
      <div
        className="transcript"
        role="log"
        ref={parentRef}
        onScroll={() => {
          const el = parentRef.current;
          if (!el) return;
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          stickRef.current = dist < 80;
        }}
      >
        {props.messages.length === 0 ? (
          props.empty
        ) : items.length === 0 ? (
          <p className="muted transcript-empty-filter">
            No turns match “{query.trim()}”.
          </p>
        ) : useVirtual ? (
          <div
            className="transcript-virtual"
            style={{ height: virtualizer.getTotalSize() }}
          >
            {virtualizer.getVirtualItems().map((row) => {
              const item = items[row.index]!;
              return (
                <div
                  key={row.key}
                  className="transcript-virtual-row"
                  data-index={row.index}
                  ref={virtualizer.measureElement}
                  style={{
                    transform: `translateY(${row.start}px)`,
                  }}
                >
                  <RenderItem item={item} />
                </div>
              );
            })}
          </div>
        ) : (
          items.map((item) => (
            <RenderItem
              key={
                item.kind === "activity"
                  ? item.id
                  : item.message.id
              }
              item={item}
            />
          ))
        )}
        {props.busy ? (
          <p className="stream-hint" aria-live="polite">
            Agent working…
          </p>
        ) : null}
        {props.error && props.showConnectionError ? (
          <p className="error">{props.error}</p>
        ) : null}
      </div>
    </div>
  );
}
