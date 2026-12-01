/**
 * Hard-brake classification for AgentResult / activity.
 * Orthogonal to Objective Energy (soft physiology).
 */

export type BrakeKind =
  | "max_cost"
  | "user_cancel"
  | "work_budget"
  | "durability"
  | "other";

export interface BrakeInfo {
  kind: BrakeKind;
  detail: string;
}

/** Normalize AbortSignal.reason / abort() args into a string. */
export function abortReasonText(reason: unknown): string {
  if (reason === undefined || reason === null) return "aborted";
  if (typeof reason === "string") return reason;
  if (reason instanceof Error) return reason.message || "aborted";
  try {
    return String(reason);
  } catch {
    return "aborted";
  }
}

/** Classify a hard-brake reason string. */
export function classifyBrake(reason: unknown): BrakeInfo {
  const detail = abortReasonText(reason);
  const s = detail.toLowerCase();
  if (
    s.includes("max-cost") ||
    s.includes("max_cost") ||
    s.includes("cost ceiling") ||
    (s.includes("cost") && s.includes("exceed"))
  ) {
    return { kind: "max_cost", detail };
  }
  if (
    s.includes("sigint") ||
    s.includes("session cancelled") ||
    s.includes("user cancel") ||
    s.includes("cancelled") ||
    s.includes("canceled")
  ) {
    return { kind: "user_cancel", detail };
  }
  if (s.includes("work_budget") || s.includes("work-budget")) {
    return { kind: "work_budget", detail };
  }
  if (s.includes("durab")) {
    return { kind: "durability", detail };
  }
  return { kind: "other", detail };
}
