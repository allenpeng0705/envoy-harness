import { useEffect, useRef, useState, type JSX } from "react";
import type { UserQuestionPrompt } from "./acp/host.js";

/**
 * Wave 10 — ask_user as an inline dock (parity with PermissionDock).
 */

export interface AskUserDockProps {
  userQuestion: UserQuestionPrompt | null;
  questionDraft: string;
  onQuestionDraft: (v: string) => void;
}

function modalBlocksEsc(): boolean {
  return document.querySelector('[data-eh-modal="shortcuts"]') !== null;
}

export function AskUserDock(props: AskUserDockProps): JSX.Element | null {
  const inputRef = useRef<HTMLInputElement>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const { userQuestion } = props;
  const [selected, setSelected] = useState<Set<number>>(() => new Set());

  const onQuestionDraft = props.onQuestionDraft;
  useEffect(() => {
    setSelected(new Set());
    // Fresh prompt → clear any leftover free-text from a prior ask_user.
    onQuestionDraft("");
    if (userQuestion && !userQuestion.options?.length) {
      if (userQuestion.multiline) areaRef.current?.focus();
      else inputRef.current?.focus();
    }
  }, [userQuestion, onQuestionDraft]);

  useEffect(() => {
    if (!userQuestion) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented || modalBlocksEsc()) return;
      e.preventDefault();
      userQuestion.resolve({ value: "", cancelled: true });
      props.onQuestionDraft("");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [userQuestion, props]);

  if (!userQuestion) return null;

  const options = userQuestion.options ?? [];
  const multiple = userQuestion.multiple === true;
  const multiline = userQuestion.multiline === true;
  const recommended = userQuestion.recommendedIndex;
  const trimmedDraft = props.questionDraft.trim();

  const submitMulti = (): void => {
    const indexes = [...selected].sort((a, b) => a - b);
    const labels = indexes
      .map((i) => options[i])
      .filter((x): x is string => typeof x === "string");
    userQuestion.resolve({
      value: labels.join(", "),
      ...(indexes.length === 1 ? { optionIndex: indexes[0] } : {}),
      ...(indexes.length > 0 ? { optionIndexes: indexes } : {}),
    });
    props.onQuestionDraft("");
  };

  return (
    <section
      className="ask-user-dock"
      role="dialog"
      aria-labelledby="ask-user-dock-title"
    >
      <div className="ask-user-dock-head">
        <h2 id="ask-user-dock-title">Question</h2>
        <button
          type="button"
          className="linkish"
          onClick={() => {
            userQuestion.resolve({ value: "", cancelled: true });
            props.onQuestionDraft("");
          }}
        >
          Cancel
        </button>
      </div>
      <p className="ask-user-prompt">{userQuestion.question}</p>

      {options.length > 0 ? (
        <>
          <ul className={`options${multiple ? " multi" : ""}`}>
            {options.map((opt, i) => {
              const isRec = recommended === i;
              if (multiple) {
                const checked = selected.has(i);
                return (
                  <li key={`${i}:${opt}`}>
                    <label
                      className={`ask-option${isRec ? " recommended" : ""}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          setSelected((prev) => {
                            const next = new Set(prev);
                            if (next.has(i)) next.delete(i);
                            else next.add(i);
                            return next;
                          });
                        }}
                      />
                      <span>{opt}</span>
                      {isRec ? (
                        <span className="ask-rec-badge">suggested</span>
                      ) : null}
                    </label>
                  </li>
                );
              }
              return (
                <li key={`${i}:${opt}`}>
                  <button
                    type="button"
                    className={isRec ? "recommended" : ""}
                    onClick={() => {
                      userQuestion.resolve({
                        value: opt,
                        optionIndex: i,
                      });
                      props.onQuestionDraft("");
                    }}
                  >
                    {opt}
                    {isRec ? (
                      <span className="ask-rec-badge">suggested</span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
          {multiple ? (
            <div className="ask-user-dock-actions">
              <button
                type="button"
                className="primary"
                disabled={selected.size === 0}
                onClick={submitMulti}
              >
                Submit ({selected.size})
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <form
          className="ask-user-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (trimmedDraft === "") return;
            userQuestion.resolve({ value: trimmedDraft });
            props.onQuestionDraft("");
          }}
        >
          {multiline ? (
            <textarea
              ref={areaRef}
              value={props.questionDraft}
              onChange={(e) => props.onQuestionDraft(e.target.value)}
              aria-label="Your answer"
              rows={4}
            />
          ) : (
            <input
              ref={inputRef}
              value={props.questionDraft}
              onChange={(e) => props.onQuestionDraft(e.target.value)}
              aria-label="Your answer"
            />
          )}
          <button
            type="submit"
            className="primary"
            disabled={trimmedDraft === ""}
          >
            Submit
          </button>
        </form>
      )}
      <p className="ask-user-dock-hint muted">Esc cancels</p>
    </section>
  );
}
