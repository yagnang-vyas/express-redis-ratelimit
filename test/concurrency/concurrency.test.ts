import type { Redis } from "ioredis";
import { beforeAll, describe, expect, it } from "vitest";
import { RedisStore, type LimitResult, type Policy } from "../../src/index.js";
import { cleanupAfterAll, connect, describeRedis, newPrefix } from "../helpers/redis.js";

const CLIENTS = 4;
const REQUESTS = 400;
const LIMIT = 50;
const REPETITIONS = 20;
// Long enough that real time cannot change a decision inside one repetition (see `stable`).
const WINDOW_MS = 600_000;

const policies: Policy[] = [
  { algorithm: "fixed-window", limit: LIMIT, windowMs: WINDOW_MS },
  { algorithm: "sliding-log", limit: LIMIT, windowMs: WINDOW_MS },
  { algorithm: "sliding-window", limit: LIMIT, windowMs: WINDOW_MS },
  { algorithm: "gcra", limit: LIMIT, windowMs: WINDOW_MS, burst: LIMIT },
];

describeRedis("concurrency guarantees (real Redis)", (url) => {
  const prefix = newPrefix();
  let clients: Redis[];
  let stores: RedisStore[];
  let seq = 0;

  beforeAll(() => {
    clients = Array.from({ length: CLIENTS }, () => connect(url));
    stores = clients.map((c) => new RedisStore(c, { prefix }));
    cleanupAfterAll(prefix, ...clients);
  });

  const windowIndex = async (): Promise<number> => {
    const [s] = await (clients[0] as Redis).time();
    return Math.floor(Number(s) / (WINDOW_MS / 1000));
  };

  /**
   * Runs `attempt` and repeats it on a fresh key if a wall-clock window boundary passed while it
   * ran. Boundaries only matter to the aligned algorithms, and are far rarer than one per
   * thousand runs; the assertions inside `attempt` are never relaxed.
   */
  const stable = async <T>(attempt: (key: string) => Promise<T>): Promise<T> => {
    for (let i = 0; i < 5; i++) {
      const before = await windowIndex();
      const out = await attempt(`k${seq++}`);
      if ((await windowIndex()) === before) return out;
    }
    throw new Error("a window boundary kept passing during the test");
  };

  const fire = (key: string, policy: Policy, cost: (i: number) => number): Promise<LimitResult[]> =>
    Promise.all(
      Array.from({ length: REQUESTS }, (_, i) =>
        (stores[i % CLIENTS] as RedisStore).consume(key, policy, cost(i)),
      ),
    );

  describe.each(policies)("$algorithm", (policy) => {
    it(`admits exactly ${LIMIT} of ${REQUESTS} concurrent requests, ${REPETITIONS} times`, async () => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        const results = await stable((key) => fire(key, policy, () => 1));
        const allowed = results.filter((r) => r.allowed);
        expect(allowed, `repetition ${rep}`).toHaveLength(LIMIT);
        // Each admitted request saw a distinct remaining value: nobody shared a slot.
        expect(new Set(allowed.map((r) => r.remaining)).size).toBe(LIMIT);
        expect(Math.min(...allowed.map((r) => r.remaining))).toBe(0);
        expect(Math.max(...allowed.map((r) => r.remaining))).toBe(LIMIT - 1);
        for (const r of results.filter((x) => !x.allowed)) {
          expect(r.remaining).toBe(0);
          expect(r.retryAfterMs).toBeGreaterThan(0);
        }
      }
    });

    it("never over-admits with mixed costs and never leaves room a denied request could use", async () => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        let state = 0x9e3779b9 + rep;
        const costs = Array.from({ length: REQUESTS }, () => {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
          return 1 + (state % 5);
        });
        const results = await stable((key) => fire(key, policy, (i) => costs[i] as number));
        const spent = results.reduce(
          (sum, r, i) => sum + (r.allowed ? (costs[i] as number) : 0),
          0,
        );
        expect(spent, `repetition ${rep}`).toBeLessThanOrEqual(LIMIT);
        // Remaining capacity only shrinks, so what is left at the end is smaller than the
        // cheapest request that was ever denied: a denial never wasted usable capacity.
        const deniedCosts = results.flatMap((r, i) => (r.allowed ? [] : [costs[i] as number]));
        expect(deniedCosts.length).toBeGreaterThan(0);
        expect(LIMIT - spent).toBeLessThan(Math.min(...deniedCosts));
      }
    });

    it("keeps concurrent keys independent", async () => {
      const keys = Array.from({ length: 10 }, () => `m${seq++}`);
      const outcomes = await stable(async () =>
        Promise.all(keys.map((key) => fire(key, policy, () => 1))),
      );
      for (const results of outcomes) {
        expect(results.filter((r) => r.allowed)).toHaveLength(LIMIT);
      }
    });
  });

  it("serialises all four algorithms running at once on separate keys", async () => {
    const outcomes = await stable(async (key) =>
      Promise.all(policies.map((p) => fire(key, p, () => 1))),
    );
    for (const results of outcomes) {
      expect(results.filter((r) => r.allowed)).toHaveLength(LIMIT);
    }
  });

  it("harness sensitivity: a naive GET-then-SET limiter is caught over-admitting", async () => {
    // Proves these tests can fail: the non-atomic pattern the library exists to replace admits
    // far more than the limit under the same load.
    const key = `${prefix}naive:${seq++}`;
    const results = await Promise.all(
      Array.from({ length: REQUESTS }, async (_, i) => {
        const client = clients[i % CLIENTS] as Redis;
        const used = Number((await client.get(key)) ?? 0);
        if (used + 1 > LIMIT) return false;
        await client.set(key, used + 1);
        return true;
      }),
    );
    expect(results.filter(Boolean).length).toBeGreaterThan(LIMIT);
  });
});
