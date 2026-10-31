/** The rate-limiting algorithms. See README "Choosing an algorithm" for trade-offs. */
export type Algorithm = "fixed-window" | "sliding-log" | "sliding-window" | "gcra";

export interface Policy {
  algorithm: Algorithm;
  /** Maximum cost admitted per window (integer >= 1). */
  limit: number;
  /** Window length in milliseconds (integer >= 1). */
  windowMs: number;
  /**
   * GCRA only: the largest total cost admitted at once from an idle state
   * (integer, 1..limit). Defaults to `limit`. The sustained rate is always
   * `limit / windowMs`.
   */
  burst?: number;
}

export interface LimitResult {
  /** Whether the request was admitted. A denied request consumes nothing. */
  allowed: boolean;
  /** The policy limit. */
  limit: number;
  /** Capacity left after this call (integer, never negative). */
  remaining: number;
  /** Milliseconds until the key is fully replenished (0 when idle). */
  resetMs: number;
  /** Milliseconds until a request of the same cost would be admitted (0 when allowed). */
  retryAfterMs: number;
}

export interface Store {
  /**
   * Atomically admit or deny a request of `cost` units for `key`.
   * Throws a `ValidationError` for an invalid policy or cost, and a `StoreError`
   * when the backing store fails.
   */
  consume(key: string, policy: Policy, cost: number): Promise<LimitResult>;
  /** Forget all state for `key`. */
  reset(key: string): Promise<void>;
}
