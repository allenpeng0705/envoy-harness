/**
 * Host presets for peer / mesh verdict honesty.
 *
 * Peer submitters synthesize a placeholder pass on non-empty content unless
 * the peer server runs `verifyAfterExecute` (or the host calls `peer/verify`).
 * These presets make that choice explicit for CLI / cluster hosts.
 */

export type VerdictHonestyPreset =
  | "smoke"
  | "verify-after-execute"
  | "cross-verify";

export interface VerdictHonestyResolved {
  preset: VerdictHonestyPreset;
  /** Peer server should verify after execute and attach a real verdict. */
  verifyAfterExecute: boolean;
  /**
   * Host should prefer D5 `peer/verify` / cross-model verify when routing
   * on verdict (coordinator-side). Does not force server verify alone.
   */
  preferCrossVerify: boolean;
  summary: string;
}

/**
 * Resolve a preset from an explicit value or `ENVOY_PEER_VERDICT_HONESTY`.
 * Unknown values fall back to `smoke` (placeholder verdicts).
 */
export function resolveVerdictHonestyPreset(
  raw?: string | undefined,
): VerdictHonestyResolved {
  const value = (raw ?? process.env["ENVOY_PEER_VERDICT_HONESTY"] ?? "smoke")
    .trim()
    .toLowerCase();
  if (
    value === "verify-after-execute" ||
    value === "verify_after_execute" ||
    value === "1"
  ) {
    return {
      preset: "verify-after-execute",
      verifyAfterExecute: true,
      preferCrossVerify: false,
      summary:
        "Peer verifyAfterExecute on — submit responses carry a real combined verdict.",
    };
  }
  if (value === "cross-verify" || value === "cross_verify" || value === "d5") {
    return {
      preset: "cross-verify",
      verifyAfterExecute: true,
      preferCrossVerify: true,
      summary:
        "Peer verifyAfterExecute on; host wireVerifyLayer also enables ENVOY_VERIFY_CROSS-equivalent cross-model verify when a verifier model is available.",
    };
  }
  return {
    preset: "smoke",
    verifyAfterExecute: false,
    preferCrossVerify: false,
    summary:
      "Smoke mode — peer may synthesize placeholder pass verdicts; do not trust verdict for routing.",
  };
}
