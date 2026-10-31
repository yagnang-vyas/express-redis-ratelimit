import type { ResolvedPolicy } from "../validate.js";
import { ceilDiv, floorDiv } from "./math.js";
import type { Step } from "./types.js";

/**
 * Outstanding debt in ticks of 1/limit ms, as of time `t` (ms).
 * Each request adds `cost * windowMs` ticks; time drains `limit` ticks per ms.
 */
export interface GcraState {
  readonly d: number;
  readonly t: number;
}

export function gcra(
  state: GcraState | undefined,
  policy: ResolvedPolicy,
  cost: number,
  now: number,
): Step<GcraState> {
  const { limit, windowMs, burst } = policy;
  const capacity = burst * windowMs;
  const price = cost * windowMs;

  let debt = 0;
  if (state) {
    // A clock that steps backwards never adds credit.
    const drained = Math.max(0, now - state.t) * limit;
    debt = drained >= state.d ? 0 : state.d - drained;
  }

  if (debt + price <= capacity) {
    const next = debt + price;
    const resetMs = ceilDiv(next, limit);
    return {
      result: {
        allowed: true,
        limit: policy.limit,
        remaining: floorDiv(capacity - next, windowMs),
        resetMs,
        retryAfterMs: 0,
      },
      state: { d: next, t: now },
      ttlMs: Math.max(1, resetMs),
    };
  }
  return {
    result: {
      allowed: false,
      limit: policy.limit,
      remaining: floorDiv(capacity - debt, windowMs),
      resetMs: ceilDiv(debt, limit),
      retryAfterMs: ceilDiv(debt + price - capacity, limit),
    },
    state: null,
    ttlMs: null,
  };
}
