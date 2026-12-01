/**
 * Map in-memory Goal → ACP/SDK ProtocolGoal (Wave 11).
 */

import type { ProtocolGoal } from "../protocol/session-backend.js";
import type { Goal } from "./store.js";

export function toProtocolGoal(g: Goal): ProtocolGoal {
  return {
    id: g.id,
    title: g.title,
    status: g.status,
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
    standing: g.standing,
    energy: g.energy,
    ...(g.detail !== undefined ? { detail: g.detail } : {}),
    ...(g.standingNote !== undefined ? { standingNote: g.standingNote } : {}),
    ...(g.entropy.trim() !== "" ? { entropy: g.entropy } : {}),
    ...(g.quiescence !== undefined ? { quiescence: g.quiescence } : {}),
    ...(g.quiescenceKind !== undefined
      ? { quiescenceKind: g.quiescenceKind }
      : {}),
    ...(g.quiescenceNote !== undefined
      ? { quiescenceNote: g.quiescenceNote }
      : {}),
  };
}
