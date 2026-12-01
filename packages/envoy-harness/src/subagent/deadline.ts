/**
 * Deadline enforcement honesty for MeshSubmitter.
 */

import type { MeshSubmitter, SubagentInput } from "./types.js";

export type DeadlineEnforcement = "enforced" | "not_enforced" | "unknown";

export function deadlineEnforcement(
  submitter: MeshSubmitter,
): DeadlineEnforcement {
  if (submitter.enforcesDeadline === true) return "enforced";
  if (submitter.enforcesDeadline === false) return "not_enforced";
  return "unknown";
}

/**
 * Prefer the *resolved* provider when the submitter is a registry
 * (duck-typed `resolve`). Composite submitters that omit
 * `enforcesDeadline` would otherwise always look like `"unknown"`.
 */
export function deadlineEnforcementForInput(
  submitter: MeshSubmitter,
  input: SubagentInput,
): DeadlineEnforcement {
  const maybeRegistry = submitter as MeshSubmitter & {
    resolve?: (input: SubagentInput) => { submitter: MeshSubmitter };
  };
  if (typeof maybeRegistry.resolve === "function") {
    try {
      return deadlineEnforcement(maybeRegistry.resolve(input).submitter);
    } catch {
      return "unknown";
    }
  }
  return deadlineEnforcement(submitter);
}

export const DEADLINE_NOT_ENFORCED_MESSAGE =
  "deadline_ms cannot be enforced as a wall-clock interrupt by this " +
  "submitter (abort signal only). Use a local/continuable mesh submitter " +
  "for hard deadlines, or omit routing to external workers.";

export const DEADLINE_UNKNOWN_WARNING =
  "deadline_ms may not be enforced as a wall-clock interrupt by this " +
  "submitter (enforcement unknown; abort signal only).";
