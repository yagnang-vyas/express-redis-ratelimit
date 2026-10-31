import { ValidationError } from "./errors.js";
import type { Algorithm, Policy } from "./types.js";

const ALGORITHMS: readonly Algorithm[] = ["fixed-window", "sliding-log", "sliding-window", "gcra"];

/** Keeps every intermediate product in the algorithms exactly representable as a double. */
const MAX_LIMIT_TIMES_WINDOW = 2 ** 50;

export interface ResolvedPolicy {
  readonly algorithm: Algorithm;
  readonly limit: number;
  readonly windowMs: number;
  /** Equals `limit` for algorithms other than GCRA unless set explicitly. */
  readonly burst: number;
}

const display = (v: unknown): string => (typeof v === "string" ? JSON.stringify(v) : String(v));

const isPositiveInt = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 1;

/** Validates a policy and returns a normalised copy. */
export function resolvePolicy(input: Policy): ResolvedPolicy {
  // Callers may be untyped JavaScript, so treat the input as untrusted.
  const policy = input as Partial<Record<keyof Policy, unknown>> | null;
  if (typeof policy !== "object" || policy === null) {
    throw new ValidationError("policy must be an object");
  }
  const { algorithm, limit, windowMs, burst } = policy;
  if (typeof algorithm !== "string" || !ALGORITHMS.includes(algorithm as Algorithm)) {
    throw new ValidationError(
      `policy.algorithm must be one of ${ALGORITHMS.join(", ")}; got ${display(algorithm)}`,
    );
  }
  if (!isPositiveInt(limit)) {
    throw new ValidationError(`policy.limit must be an integer >= 1; got ${display(limit)}`);
  }
  if (!isPositiveInt(windowMs)) {
    throw new ValidationError(`policy.windowMs must be an integer >= 1; got ${display(windowMs)}`);
  }
  if (limit * windowMs > MAX_LIMIT_TIMES_WINDOW) {
    throw new ValidationError("policy.limit * policy.windowMs must not exceed 2^50");
  }
  if (burst !== undefined) {
    if (algorithm !== "gcra") {
      throw new ValidationError("policy.burst is only supported by the gcra algorithm");
    }
    if (!isPositiveInt(burst) || burst > limit) {
      throw new ValidationError(
        `policy.burst must be an integer between 1 and policy.limit (${limit}); got ${display(burst)}`,
      );
    }
  }
  return {
    algorithm: algorithm as Algorithm,
    limit,
    windowMs,
    burst: burst ?? limit,
  };
}

/**
 * Validates a request cost against a resolved policy. A cost that can never be
 * admitted (above the limit, or above the burst for GCRA) is rejected up front
 * rather than denied forever.
 */
export function assertValidCost(cost: unknown, policy: ResolvedPolicy): asserts cost is number {
  if (!isPositiveInt(cost)) {
    throw new ValidationError(`cost must be an integer >= 1; got ${display(cost)}`);
  }
  const max = policy.algorithm === "gcra" ? policy.burst : policy.limit;
  if (cost > max) {
    throw new ValidationError(
      `cost (${cost}) exceeds the maximum admissible cost (${max}) for this policy`,
    );
  }
}

export function assertValidKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || key.length === 0) {
    throw new ValidationError("key must be a non-empty string");
  }
}
