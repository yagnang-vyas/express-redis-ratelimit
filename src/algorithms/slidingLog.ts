import type { ResolvedPolicy } from "../validate.js";
import type { Step } from "./types.js";

/** Admission timestamps in ascending order, one entry per unit of cost. */
export type SlidingLogState = readonly number[];

export function slidingLog(
  state: SlidingLogState | undefined,
  policy: ResolvedPolicy,
  cost: number,
  now: number,
): Step<SlidingLogState> {
  const { limit, windowMs } = policy;
  // An entry is live while ts > now - windowMs.
  const cutoff = now - windowMs;
  let start = 0;
  const all = state ?? [];
  while (start < all.length && (all[start] as number) <= cutoff) start += 1;
  const live = start === 0 ? all : all.slice(start);
  const count = live.length;

  if (count + cost <= limit) {
    const next = live.concat(new Array<number>(cost).fill(now));
    return {
      result: {
        allowed: true,
        limit,
        remaining: limit - next.length,
        resetMs: windowMs,
        retryAfterMs: 0,
      },
      state: next,
      ttlMs: windowMs,
    };
  }
  const need = count + cost - limit;
  // `need` is in 1..count because cost <= limit, so both entries exist.
  const unblock = live[need - 1] as number;
  const newest = live[count - 1] as number;
  return {
    result: {
      allowed: false,
      limit,
      remaining: limit - count,
      resetMs: newest + windowMs - now,
      retryAfterMs: unblock + windowMs - now,
    },
    state: null,
    ttlMs: null,
  };
}
