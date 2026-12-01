/**
 * Wire process SIGINT → turn cancel during an in-flight run.
 * Prefer `cancelTurn` (does not dispose) so REPL can continue;
 * fall back to `abort` for hosts that only expose session teardown.
 */

export type SigintAbortable = {
  abort(reason?: unknown): void;
  cancelTurn?(reason?: unknown): void;
};

/**
 * Run `fn` with SIGINT calling `cancelTurn` / `abort` ("SIGINT: user cancel").
 * Restores previous SIGINT handling when `fn` settles.
 */
export async function withSigintAbort<T>(
  agent: SigintAbortable,
  fn: () => Promise<T>,
): Promise<T> {
  const onSigint = (): void => {
    const reason = "SIGINT: user cancel";
    if (typeof agent.cancelTurn === "function") {
      agent.cancelTurn(reason);
    } else {
      agent.abort(reason);
    }
  };
  process.on("SIGINT", onSigint);
  try {
    return await fn();
  } finally {
    process.off("SIGINT", onSigint);
  }
}
