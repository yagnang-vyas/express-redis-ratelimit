import type { ResolvedPolicy } from "../validate.js";
import { fixedWindow, type FixedWindowState } from "./fixedWindow.js";
import { gcra, type GcraState } from "./gcra.js";
import { slidingLog, type SlidingLogState } from "./slidingLog.js";
import { slidingWindow, type SlidingWindowState } from "./slidingWindow.js";
import type { Step } from "./types.js";

export type { Step } from "./types.js";
export { fixedWindow, gcra, slidingLog, slidingWindow };
export type { FixedWindowState, GcraState, SlidingLogState, SlidingWindowState };

export type AlgorithmState = FixedWindowState | SlidingLogState | SlidingWindowState | GcraState;

/**
 * Evaluates one request. `state` must have been produced by the same algorithm
 * (or be `undefined` for an unseen key); the stores namespace keys per algorithm to guarantee it.
 */
export function evaluate(
  policy: ResolvedPolicy,
  state: AlgorithmState | undefined,
  cost: number,
  now: number,
): Step<AlgorithmState> {
  switch (policy.algorithm) {
    case "fixed-window":
      return fixedWindow(state as FixedWindowState | undefined, policy, cost, now);
    case "sliding-log":
      return slidingLog(state as SlidingLogState | undefined, policy, cost, now);
    case "sliding-window":
      return slidingWindow(state as SlidingWindowState | undefined, policy, cost, now);
    case "gcra":
      return gcra(state as GcraState | undefined, policy, cost, now);
  }
}
