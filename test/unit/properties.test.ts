import { describe, expect, it } from "vitest";
import { evaluate, type AlgorithmState } from "../../src/algorithms/index.js";
import type { Algorithm, Policy } from "../../src/index.js";
import { resolvePolicy } from "../../src/validate.js";

// mulberry32: small deterministic PRNG so failures are reproducible.
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const policies: Policy[] = [
  { algorithm: "fixed-window", limit: 7, windowMs: 1000 },
  { algorithm: "sliding-log", limit: 7, windowMs: 1000 },
  { algorithm: "sliding-window", limit: 7, windowMs: 1000 },
  { algorithm: "sliding-window", limit: 100, windowMs: 977 },
  { algorithm: "gcra", limit: 7, windowMs: 1000, burst: 3 },
  { algorithm: "gcra", limit: 13, windowMs: 997 },
  { algorithm: "gcra", limit: 1000, windowMs: 1, burst: 1 },
];

describe.each(policies)("randomised properties: $algorithm $limit/$windowMs", (raw) => {
  const policy = resolvePolicy(raw);
  const maxCost = policy.algorithm === "gcra" ? policy.burst : policy.limit;
  const label = (a: Algorithm) => a;

  it("a denial changes nothing, and retryAfterMs is exact", () => {
    const rand = prng(label(policy.algorithm).length * 7919 + policy.limit);
    let state: AlgorithmState | undefined;
    let now = 1_000_000;
    let denials = 0;
    for (let i = 0; i < 4000; i++) {
      now += Math.floor(rand() * rand() * policy.windowMs * 0.4 * (7 / policy.limit));
      const cost = 1 + Math.floor(rand() * Math.min(maxCost, Math.max(4, policy.limit / 10)));
      const step = evaluate(policy, state, cost, now);
      expect(step.result.remaining).toBeGreaterThanOrEqual(0);
      expect(step.result.remaining).toBeLessThanOrEqual(policy.limit);
      if (step.result.allowed) {
        expect(step.state).not.toBeNull();
        expect(step.result.retryAfterMs).toBe(0);
        state = step.state ?? undefined;
        continue;
      }
      denials++;
      expect(step.state).toBeNull();
      const retry = step.result.retryAfterMs;
      expect(retry).toBeGreaterThanOrEqual(1);
      // Re-evaluating at the same instant gives the identical denial (nothing was consumed).
      expect(evaluate(policy, state, cost, now).result).toEqual(step.result);
      // Exact: denied one millisecond early, admitted exactly at the stated time.
      if (retry > 1)
        expect(evaluate(policy, state, cost, now + retry - 1).result.allowed).toBe(false);
      expect(evaluate(policy, state, cost, now + retry).result.allowed).toBe(true);
    }
    expect(denials).toBeGreaterThan(50);
  });

  it("resetMs is the time after which the key has no influence", () => {
    const rand = prng(policy.limit * 31 + 5);
    let state: AlgorithmState | undefined;
    let now = 5_000_000;
    for (let i = 0; i < 500; i++) {
      now += Math.floor(rand() * policy.windowMs * 0.2);
      const step = evaluate(policy, state, 1, now);
      if (step.state) state = step.state;
      const reset = step.result.resetMs;
      // After resetMs, the next full-cost request sees an idle key: remaining equals the maximum.
      const idle = evaluate(policy, undefined, 1, now + reset);
      const later = evaluate(policy, state, 1, now + reset);
      expect(later.result.remaining).toBe(idle.result.remaining);
    }
  });
});

describe("admission bounds", () => {
  it("sliding log never admits more than limit in any window", () => {
    const policy = resolvePolicy({ algorithm: "sliding-log", limit: 5, windowMs: 100 });
    const rand = prng(1);
    let state: AlgorithmState | undefined;
    const admitted: number[] = [];
    let now = 0;
    for (let i = 0; i < 3000; i++) {
      now += Math.floor(rand() * 30);
      const step = evaluate(policy, state, 1, now);
      if (step.state) state = step.state;
      if (step.result.allowed) admitted.push(now);
      const inWindow = admitted.filter((t) => t > now - 100).length;
      expect(inWindow).toBeLessThanOrEqual(5);
    }
  });

  it("gcra admits at most burst + rate * elapsed in any span", () => {
    const policy = resolvePolicy({ algorithm: "gcra", limit: 10, windowMs: 1000, burst: 4 });
    const rand = prng(2);
    let state: AlgorithmState | undefined;
    let now = 0;
    let admittedUnits = 0;
    for (let i = 0; i < 5000; i++) {
      now += Math.floor(rand() * 60);
      const cost = 1 + Math.floor(rand() * 4);
      const step = evaluate(policy, state, cost, now);
      if (step.state) state = step.state;
      if (step.result.allowed) admittedUnits += cost;
      expect(admittedUnits).toBeLessThanOrEqual(4 + (10 * now) / 1000);
    }
  });
});
