import type { Redis } from "ioredis";
import { beforeAll, expect, it } from "vitest";
import { evaluate, type AlgorithmState } from "../../src/algorithms/index.js";
import type { Policy } from "../../src/index.js";
import { resolvePolicy } from "../../src/validate.js";
import {
  fixedWindowScript as fixedWindow,
  gcraScript as gcra,
  slidingLogScript as slidingLog,
  slidingWindowScript as slidingWindow,
} from "../../src/lua/scripts.js";
import { cleanupAfterAll, connect, describeRedis, newPrefix } from "../helpers/redis.js";

// The production scripts read time from Redis. To compare them with the JavaScript algorithms
// under a controlled clock, swap only the "now" line for an argument. The assertion below makes
// sure the swap really happened, so the rest of each script is byte-for-byte what runs in
// production.
const NOW_LINE = "local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)";
const withFakeClock = (src: string): string => {
  expect(src).toContain(NOW_LINE);
  return src.replace(NOW_LINE, "local now = tonumber(ARGV[5])");
};

const scripts = {
  "fixed-window": withFakeClock(fixedWindow),
  "sliding-log": withFakeClock(slidingLog),
  "sliding-window": withFakeClock(slidingWindow),
  gcra: withFakeClock(gcra),
};

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// Windows are long (>= 10 minutes) because the scripts set real Redis TTLs from the fake time.
const policies: Policy[] = [
  { algorithm: "fixed-window", limit: 7, windowMs: 600_000 },
  { algorithm: "fixed-window", limit: 100, windowMs: 600_007 },
  { algorithm: "sliding-log", limit: 7, windowMs: 600_000 },
  { algorithm: "sliding-log", limit: 40, windowMs: 600_013 },
  { algorithm: "sliding-window", limit: 7, windowMs: 600_000 },
  { algorithm: "sliding-window", limit: 100, windowMs: 977_001 },
  { algorithm: "gcra", limit: 7, windowMs: 600_000, burst: 3 },
  { algorithm: "gcra", limit: 13, windowMs: 997_003 },
  { algorithm: "gcra", limit: 100_000, windowMs: 3_600_000, burst: 50 },
  // Largest supported magnitudes (limit * windowMs close to 2^50): every intermediate product
  // must stay an exactly representable integer in a Lua double.
  { algorithm: "gcra", limit: 1_000_000, windowMs: 1_000_000_000, burst: 500_000 },
  { algorithm: "sliding-window", limit: 1_000_000, windowMs: 1_000_000_000 },
  { algorithm: "fixed-window", limit: 2 ** 24, windowMs: 2 ** 26 },
  { algorithm: "gcra", limit: 1, windowMs: 2 ** 50 },
];

describeRedis("Lua scripts vs JavaScript algorithms (controlled clock)", (url) => {
  const prefix = newPrefix();
  let redis: Redis;

  beforeAll(() => {
    redis = connect(url);
    cleanupAfterAll(prefix, redis);
  });

  it.each(policies)(
    "$algorithm $limit/$windowMs: identical results over a random sequence",
    async (raw) => {
      const policy = resolvePolicy(raw);
      const script = scripts[policy.algorithm];
      const key = `${prefix}${policy.algorithm}:${policy.limit}:${policy.windowMs}`;
      const rand = mulberry32(policy.limit * 131 + policy.windowMs);
      const maxCost = policy.algorithm === "gcra" ? policy.burst : policy.limit;
      const maxStep = Math.max(1, Math.floor(((policy.windowMs / policy.limit) * 3) / 2));

      let state: AlgorithmState | undefined;
      let now = 1_700_000_000_000 + Math.floor(rand() * 1e6);
      let denied = 0;
      let allowed = 0;
      for (let i = 0; i < 1500; i++) {
        // Mix tiny steps (same-millisecond bursts) with steps comparable to the emission interval.
        now += rand() < 0.35 ? 0 : Math.floor(rand() * maxStep);
        const cost = 1 + Math.floor(rand() * Math.min(maxCost, rand() < 0.8 ? 3 : maxCost));
        const expected = evaluate(policy, state, cost, now);
        const reply = (await redis.eval(
          script,
          1,
          key,
          policy.limit,
          policy.windowMs,
          cost,
          policy.burst,
          now,
        )) as number[];
        expect(reply, `step ${i} cost ${cost} now ${now}`).toEqual([
          expected.result.allowed ? 1 : 0,
          expected.result.remaining,
          expected.result.resetMs,
          expected.result.retryAfterMs,
        ]);
        if (expected.state) state = expected.state;
        if (expected.result.allowed) allowed++;
        else denied++;
      }
      expect(allowed).toBeGreaterThan(50);
      expect(denied).toBeGreaterThan(50);
      await redis.del(key);
    },
    60_000,
  );
});
