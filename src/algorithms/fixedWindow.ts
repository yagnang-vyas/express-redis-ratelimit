import type { ResolvedPolicy } from "../validate.js";
import { floorDiv } from "./math.js";
import type { Step } from "./types.js";

/** Window index and the units consumed in it. */
export interface FixedWindowState {
  readonly w: number;
  readonly c: number;
}

export function fixedWindow(
  state: FixedWindowState | undefined,
  policy: ResolvedPolicy,
  cost: number,
  now: number,
): Step<FixedWindowState> {
  const { limit, windowMs } = policy;
  const index = floorDiv(now, windowMs);
  const used = state?.w === index ? state.c : 0;
  const untilEnd = (index + 1) * windowMs - now;

  if (used + cost <= limit) {
    const c = used + cost;
    return {
      result: {
        allowed: true,
        limit,
        remaining: limit - c,
        resetMs: untilEnd,
        retryAfterMs: 0,
      },
      state: { w: index, c },
      ttlMs: untilEnd,
    };
  }
  return {
    result: {
      allowed: false,
      limit,
      remaining: limit - used,
      resetMs: untilEnd,
      retryAfterMs: untilEnd,
    },
    state: null,
    ttlMs: null,
  };
}
