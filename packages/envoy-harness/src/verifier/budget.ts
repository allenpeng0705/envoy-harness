/**
 * R4.10 — verify session budget.
 *
 * Caps expensive cross-model / post-execute verifications per session
 * (or other host-scoped unit). When exhausted, callers skip verify and
 * surface an explicit reason (telemetry-friendly).
 */

export interface VerifyBudgetSkip {
  /** Machine-readable reason for hosts / telemetry. */
  reason: string;
  /** How many verifies were already consumed. */
  used: number;
  /** Configured maximum. */
  max: number;
}

export type VerifyBudgetDecision =
  | { allowed: true; used: number; remaining: number }
  | { allowed: false; skip: VerifyBudgetSkip };

export interface VerifySessionBudgetOptions {
  /**
   * Maximum successful verify consumptions. When `undefined` or
   * `Infinity`, never skips. When `0`, every verify is skipped.
   */
  maxVerificationsPerSession: number;
  /** Optional label included in skip reasons (default `"session"`). */
  scopeLabel?: string;
  /**
   * When set with {@link getRemainingUsd}, skip verify if remaining
   * session USD is below this floor (orchestration spend gate).
   */
  minRemainingUsd?: number;
  /** Live remaining USD (e.g. `maxCostUsd - costTracker.total().costUsd`). */
  getRemainingUsd?: () => number;
}

/**
 * Shared counter for local verifier, `verifyAfterExecute`, and D5
 * `peer/verify` paths.
 *
 * **Reservation model:** {@link tryReserve} atomically claims a slot
 * (`used++`) when allowing. Callers that abandon before verify should
 * {@link release}. {@link consume} is a no-op kept for call-site
 * compatibility (older tryReserve-then-consume patterns).
 */
export class VerifySessionBudget {
  private used = 0;
  private readonly max: number;
  private readonly scopeLabel: string;
  private minRemainingUsd: number | undefined;
  private getRemainingUsd: (() => number) | undefined;

  constructor(options: VerifySessionBudgetOptions) {
    this.max = options.maxVerificationsPerSession;
    this.scopeLabel = options.scopeLabel ?? "session";
    this.minRemainingUsd = options.minRemainingUsd;
    this.getRemainingUsd = options.getRemainingUsd;
  }

  /**
   * Bind a live USD floor (e.g. after Agent constructs costTracker).
   * Replaces any previous spend gate.
   */
  setSpendGate(minRemainingUsd: number, getRemainingUsd: () => number): void {
    this.minRemainingUsd = minRemainingUsd;
    this.getRemainingUsd = getRemainingUsd;
  }

  /** Verifies already consumed / reserved. */
  getUsed(): number {
    return this.used;
  }

  getMax(): number {
    return this.max;
  }

  remaining(): number {
    if (!Number.isFinite(this.max)) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.max - this.used);
  }

  /**
   * Atomically decide whether another verify may run. When allowed,
   * claims a slot immediately so concurrent callers cannot overshoot
   * {@link maxVerificationsPerSession}.
   */
  tryReserve(): VerifyBudgetDecision {
    if (
      this.minRemainingUsd !== undefined &&
      this.getRemainingUsd !== undefined
    ) {
      const remainingUsd = this.getRemainingUsd();
      if (
        Number.isFinite(remainingUsd) &&
        remainingUsd < this.minRemainingUsd
      ) {
        return {
          allowed: false,
          skip: {
            reason: `verify skipped for ${this.scopeLabel}: remaining USD $${remainingUsd.toFixed(4)} < floor $${this.minRemainingUsd}`,
            used: this.used,
            max: this.max,
          },
        };
      }
    }
    if (!Number.isFinite(this.max)) {
      this.used += 1;
      return {
        allowed: true,
        used: this.used,
        remaining: Number.POSITIVE_INFINITY,
      };
    }
    if (this.used >= this.max) {
      return {
        allowed: false,
        skip: {
          reason: `verify budget exhausted for ${this.scopeLabel} (used ${this.used}/${this.max})`,
          used: this.used,
          max: this.max,
        },
      };
    }
    this.used += 1;
    return {
      allowed: true,
      used: this.used,
      remaining: Math.max(0, this.max - this.used),
    };
  }

  /**
   * Compatibility no-op: slots are claimed in {@link tryReserve}.
   * Kept so existing `tryReserve` + `finally { consume() }` call sites
   * do not double-count.
   */
  consume(): void {
    // Slot already claimed by tryReserve / take.
  }

  /** Give back a slot claimed by {@link tryReserve} but not used. */
  release(): void {
    this.used = Math.max(0, this.used - 1);
  }

  /**
   * Reserve (and claim) in one step when the caller will definitely run
   * verify. Returns skip decision when budget is exhausted.
   */
  take(): VerifyBudgetDecision {
    return this.tryReserve();
  }
}
