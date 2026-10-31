import type { ResolvedPolicy } from "../validate.js";
import { floorDiv } from "./math.js";
import type { Step } from "./types.js";

/** Window index, current-window count and previous-window count. */
export interface SlidingWindowState {
  readonly w: number;
  readonly c: number;
  readonly p: number;
}

export function slidingWindow(
  state: SlidingWindowState | undefined,
  policy: ResolvedPolicy,
  cost: number,
  now: number,
): Step<SlidingWindowState> {
  const { limit, windowMs: W } = policy;
  const index = floorDiv(now, W);
  let p = 0;
  let c = 0;
  if (state?.w === index) {
    p = state.p;
    c = state.c;
  } else if (state?.w === index - 1) {
    p = state.c;
  }
  const elapsed = now - index * W;
  const untilEnd = W - elapsed;
  // Previous window's weighted contribution, scaled by W to stay in integers.
  const weighted = p * untilEnd;

  if (weighted + (c + cost) * W <= limit * W) {
    const next = c + cost;
    return {
      result: {
        allowed: true,
        limit,
        remaining: Math.max(0, floorDiv(limit * W - weighted, W) - next),
        resetMs: untilEnd + W,
        retryAfterMs: 0,
      },
      state: { w: index, c: next, p },
      ttlMs: 2 * W,
    };
  }

  const room = limit - c - cost;
  let retryAfterMs: number;
  if (room >= 0) {
    // (p > 0 here: otherwise the request would have been admitted.) The current window can make room once the previous window's weight decays enough.
    const decayed = floorDiv(room * W, p);
    retryAfterMs = untilEnd - decayed;
  } else {
    // Only the next window can admit this: there the current count becomes the previous one.
    const decayed = floorDiv((limit - cost) * W, c);
    retryAfterMs = untilEnd + (W - decayed);
  }
  let resetMs = 0;
  if (c > 0) resetMs = untilEnd + W;
  else if (p > 0) resetMs = untilEnd;
  return {
    result: {
      allowed: false,
      limit,
      remaining: Math.max(0, floorDiv(limit * W - weighted, W) - c),
      resetMs,
      retryAfterMs,
    },
    state: null,
    ttlMs: null,
  };
}
