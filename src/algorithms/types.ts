import type { LimitResult } from "../types.js";

/**
 * Outcome of evaluating one request against a key's state.
 * `state` is the state to persist, or `null` to leave the stored state untouched (denials).
 * `ttlMs` is the new expiry for the key, or `null` to keep the existing one.
 */
export interface Step<S> {
  readonly result: LimitResult;
  readonly state: S | null;
  readonly ttlMs: number | null;
}
