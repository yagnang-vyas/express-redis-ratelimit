import type { Redis } from "ioredis";
import { beforeAll, describe, expect, it } from "vitest";
import {
  MemoryStore,
  RedisStore,
  StoreError,
  ValidationError,
  type LimitResult,
  type Policy,
} from "../../src/index.js";
import { fakeClock } from "../helpers/clock.js";
import { cleanupAfterAll, connect, describeRedis, newPrefix, sleep } from "../helpers/redis.js";

const HOUR = 3_600_000;

describeRedis("RedisStore", (url) => {
  const prefix = newPrefix();
  let redis: Redis;
  let store: RedisStore;
  let n = 0;
  const key = () => `k${n++}`;

  beforeAll(() => {
    redis = connect(url);
    store = new RedisStore(redis, { prefix });
    cleanupAfterAll(prefix, redis);
  });

  const redisNow = async (): Promise<number> => {
    const [s, us] = await redis.time();
    return Number(s) * 1000 + Math.floor(Number(us) / 1000);
  };

  describe("basic behaviour per algorithm", () => {
    it("fixed window: admits exactly limit, denies without consuming", async () => {
      const p: Policy = { algorithm: "fixed-window", limit: 5, windowMs: HOUR };
      const k = key();
      expect(await store.consume(k, p, 3)).toMatchObject({ allowed: true, remaining: 2, limit: 5 });
      expect(await store.consume(k, p, 3)).toMatchObject({ allowed: false, remaining: 2 });
      expect(await store.consume(k, p, 2)).toMatchObject({ allowed: true, remaining: 0 });
      const denied = await store.consume(k, p, 1);
      expect(denied).toMatchObject({ allowed: false, remaining: 0 });
      expect(denied.retryAfterMs).toBeGreaterThan(0);
      expect(denied.retryAfterMs).toBeLessThanOrEqual(HOUR);
    });

    it("sliding log: admits exactly limit and reports retry from the right entry", async () => {
      const p: Policy = { algorithm: "sliding-log", limit: 5, windowMs: HOUR };
      const k = key();
      expect(await store.consume(k, p, 2)).toMatchObject({ allowed: true, remaining: 3 });
      expect(await store.consume(k, p, 2)).toMatchObject({ allowed: true, remaining: 1 });
      const denied = await store.consume(k, p, 3);
      expect(denied).toMatchObject({ allowed: false, remaining: 1 });
      expect(Math.abs(denied.retryAfterMs - HOUR)).toBeLessThan(2000);
    });

    it("sliding log: never loses entries admitted in the same millisecond", async () => {
      const p: Policy = { algorithm: "sliding-log", limit: 50, windowMs: HOUR };
      const k = key();
      const results = await Promise.all(Array.from({ length: 80 }, () => store.consume(k, p, 1)));
      expect(results.filter((r) => r.allowed)).toHaveLength(50);
      expect(await redis.zcard(`${prefix}sliding-log:${k}`)).toBe(50);
    });

    it("sliding window: admits exactly limit within a window", async () => {
      const p: Policy = { algorithm: "sliding-window", limit: 4, windowMs: HOUR };
      const k = key();
      for (let i = 3; i >= 0; i--) {
        expect(await store.consume(k, p, 1)).toMatchObject({ allowed: true, remaining: i });
      }
      expect(await store.consume(k, p, 1)).toMatchObject({ allowed: false, remaining: 0 });
    });

    it("gcra: honours burst and reports a near-exact retry", async () => {
      const p: Policy = { algorithm: "gcra", limit: 10, windowMs: HOUR, burst: 3 };
      const k = key();
      for (let i = 2; i >= 0; i--) {
        expect(await store.consume(k, p, 1)).toMatchObject({ allowed: true, remaining: i });
      }
      const denied = await store.consume(k, p, 1);
      expect(denied.allowed).toBe(false);
      expect(Math.abs(denied.retryAfterMs - HOUR / 10)).toBeLessThan(2000);
    });
  });

  describe("parity with MemoryStore", () => {
    const algorithms: Policy[] = [
      { algorithm: "fixed-window", limit: 10, windowMs: HOUR },
      { algorithm: "sliding-log", limit: 10, windowMs: HOUR },
      { algorithm: "sliding-window", limit: 10, windowMs: HOUR },
      { algorithm: "gcra", limit: 10, windowMs: HOUR, burst: 6 },
    ];
    const costs = [1, 3, 2, 5, 1, 1, 4, 2, 2, 1, 3, 6, 1, 1, 1, 2, 5, 1];

    it.each(algorithms)("$algorithm: identical decisions for a scripted sequence", async (p) => {
      // Fixed and sliding windows are aligned to the wall clock. If the sequence straddles an
      // hour boundary the comparison is meaningless, so retry on a fresh key.
      for (let attempt = 0; attempt < 3; attempt++) {
        const k = key();
        const start = await redisNow();
        const mem = new MemoryStore({ clock: fakeClock(start) });
        const pairs: [LimitResult, LimitResult][] = [];
        for (const cost of costs) {
          pairs.push([await mem.consume(k, p, cost), await store.consume(k, p, cost)]);
        }
        if (Math.floor((await redisNow()) / HOUR) !== Math.floor(start / HOUR)) continue;
        for (const [m, r] of pairs) {
          expect(r.allowed).toBe(m.allowed);
          expect(r.remaining).toBe(m.remaining);
          expect(r.limit).toBe(m.limit);
          expect(Math.abs(r.resetMs - m.resetMs)).toBeLessThan(5000);
          expect(Math.abs(r.retryAfterMs - m.retryAfterMs)).toBeLessThan(5000);
        }
        expect(pairs.some(([m]) => !m.allowed)).toBe(true);
        expect(pairs.some(([m]) => m.allowed)).toBe(true);
        return;
      }
      throw new Error("sequence kept straddling an hour boundary");
    });
  });

  describe("expiry", () => {
    // [policy, upper bound of the TTL in ms]. Windows are generous so a slow, loaded machine
    // cannot let the key expire between the call and the PTTL.
    const short: [Policy, number][] = [
      [{ algorithm: "fixed-window", limit: 3, windowMs: 1000 }, 1000],
      [{ algorithm: "sliding-log", limit: 3, windowMs: 600 }, 600],
      [{ algorithm: "sliding-window", limit: 3, windowMs: 500 }, 1000],
      [{ algorithm: "gcra", limit: 2, windowMs: 2000, burst: 2 }, 1000],
    ];

    it.each(short)("%j sets a TTL and the idle key disappears", async (p, maxTtl) => {
      let k = key();
      let first = await store.consume(k, p, 1);
      // A fixed window's TTL is the time left in an aligned window, which can be tiny. Start
      // from a key that was created early enough in its window.
      for (let i = 0; p.algorithm === "fixed-window" && first.resetMs < 600 && i < 50; i++) {
        k = key();
        first = await store.consume(k, p, 1);
      }
      const redisKey = `${prefix}${p.algorithm}:${k}`;
      const ttl = await redis.pttl(redisKey);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(maxTtl);
      await sleep(maxTtl + 200);
      expect(await redis.exists(redisKey)).toBe(0);
    });

    it("a denied request does not extend the TTL", async () => {
      // Sliding log is not wall-clock aligned, so no window boundary can fall inside the test.
      const p: Policy = { algorithm: "sliding-log", limit: 1, windowMs: 5000 };
      const k = key();
      const redisKey = `${prefix}sliding-log:${k}`;
      await store.consume(k, p, 1);
      const before = await redis.pttl(redisKey);
      await sleep(50);
      expect((await store.consume(k, p, 1)).allowed).toBe(false);
      expect(await redis.pttl(redisKey)).toBeLessThan(before);
    });

    it("a new window starts with a fresh count after the key expires", async () => {
      const p: Policy = { algorithm: "fixed-window", limit: 1, windowMs: 300 };
      const k = key();
      expect((await store.consume(k, p, 1)).allowed).toBe(true);
      await sleep(350);
      expect((await store.consume(k, p, 1)).allowed).toBe(true);
    });
  });

  describe("clock skew", () => {
    it("ignores the client clock: +1h on Date.now changes nothing", async () => {
      const windowMs = 600_000;
      const policies: Policy[] = [
        { algorithm: "fixed-window", limit: 3, windowMs },
        { algorithm: "sliding-log", limit: 3, windowMs },
        { algorithm: "sliding-window", limit: 3, windowMs },
        { algorithm: "gcra", limit: 3, windowMs, burst: 3 },
      ];
      const original = Date.now;
      const real = original.bind(Date);
      for (const p of policies) {
        // Retry on a fresh key if a wall-clock window boundary passes while the sequence runs.
        let verified = false;
        for (let attempt = 0; attempt < 3 && !verified; attempt++) {
          const k = key();
          const before = Math.floor((await redisNow()) / windowMs);
          const out: LimitResult[] = [];
          Date.now = () => real() + HOUR;
          try {
            for (let i = 0; i < 5; i++) out.push(await store.consume(k, p, 1));
          } finally {
            Date.now = original;
          }
          if (Math.floor((await redisNow()) / windowMs) !== before) continue;
          expect(out.map((r) => r.allowed)).toEqual([true, true, true, false, false]);
          expect(out[3]?.retryAfterMs).toBeGreaterThan(0);
          expect(out[3]?.retryAfterMs).toBeLessThanOrEqual(2 * windowMs);
          expect(out[3]?.resetMs).toBeLessThanOrEqual(2 * windowMs);
          const ttl = await redis.pttl(`${prefix}${p.algorithm}:${k}`);
          expect(ttl).toBeGreaterThan(0);
          expect(ttl).toBeLessThanOrEqual(2 * windowMs);
          verified = true;
        }
        expect(verified, `${p.algorithm}: a window boundary kept passing`).toBe(true);
      }
    });
  });

  describe("operations", () => {
    it("recovers from a flushed script cache (EVALSHA falls back to EVAL)", async () => {
      const p: Policy = { algorithm: "gcra", limit: 5, windowMs: HOUR };
      await store.consume(key(), p, 1);
      await redis.script("FLUSH");
      expect((await store.consume(key(), p, 1)).allowed).toBe(true);
    });

    it("reset clears every algorithm for the key", async () => {
      const k = key();
      const policies: Policy[] = [
        { algorithm: "fixed-window", limit: 1, windowMs: HOUR },
        { algorithm: "sliding-log", limit: 1, windowMs: HOUR },
        { algorithm: "sliding-window", limit: 1, windowMs: HOUR },
        { algorithm: "gcra", limit: 1, windowMs: HOUR },
      ];
      for (const p of policies) await store.consume(k, p, 1);
      for (const p of policies) expect((await store.consume(k, p, 1)).allowed).toBe(false);
      await store.reset(k);
      for (const p of policies) expect((await store.consume(k, p, 1)).allowed).toBe(true);
    });

    it("isolates prefixes and algorithms", async () => {
      const other = new RedisStore(redis, { prefix: `${prefix}other:` });
      const p: Policy = { algorithm: "fixed-window", limit: 1, windowMs: HOUR };
      const k = key();
      expect((await store.consume(k, p, 1)).allowed).toBe(true);
      expect((await other.consume(k, p, 1)).allowed).toBe(true);
      expect((await store.consume(k, { ...p, algorithm: "sliding-log" }, 1)).allowed).toBe(true);
    });

    it("can be constructed repeatedly on one client", () => {
      expect(() => new RedisStore(redis, { prefix })).not.toThrow();
    });

    it("uses ioredis keyPrefix transparently", async () => {
      const scoped = connect(url, { keyPrefix: "scoped:" });
      try {
        const s = new RedisStore(scoped, { prefix });
        const p: Policy = { algorithm: "gcra", limit: 2, windowMs: HOUR };
        const k = key();
        expect((await s.consume(k, p, 1)).allowed).toBe(true);
        expect(await redis.exists(`scoped:${prefix}gcra:${k}`)).toBe(1);
        await redis.del(`scoped:${prefix}gcra:${k}`);
      } finally {
        await scoped.quit();
      }
    });
  });

  describe("errors", () => {
    it("rejects invalid input with a ValidationError before touching Redis", async () => {
      const p: Policy = { algorithm: "fixed-window", limit: 2, windowMs: HOUR };
      await expect(store.consume("", p, 1)).rejects.toBeInstanceOf(ValidationError);
      await expect(store.consume("a", p, 3)).rejects.toBeInstanceOf(ValidationError);
      await expect(store.consume("a", { ...p, limit: 0 }, 1)).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(store.reset("")).rejects.toBeInstanceOf(ValidationError);
    });

    it("wraps connection failures in a StoreError", async () => {
      const dead = connect("redis://127.0.0.1:1", {
        lazyConnect: true,
        retryStrategy: () => null,
        maxRetriesPerRequest: 0,
        enableOfflineQueue: false,
      });
      const s = new RedisStore(dead);
      const p: Policy = { algorithm: "gcra", limit: 2, windowMs: HOUR };
      const error = await s.consume("a", p, 1).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StoreError);
      expect((error as StoreError).cause).toBeInstanceOf(Error);
      await expect(s.reset("a")).rejects.toBeInstanceOf(StoreError);
      dead.disconnect();
    });

    it("rejects a malformed script reply", async () => {
      const fake = {
        defineCommand: () => undefined,
        erlGcra: () => Promise.resolve("nope"),
      };
      const s = new RedisStore(fake as unknown as Redis);
      await expect(
        s.consume("a", { algorithm: "gcra", limit: 2, windowMs: 1000 }, 1),
      ).rejects.toThrow(/Unexpected reply/);
    });

    it("validates constructor arguments", () => {
      expect(() => new RedisStore({} as unknown as Redis)).toThrow(TypeError);
      expect(() => new RedisStore(redis, { prefix: 5 as unknown as string })).toThrow(/prefix/);
    });
  });

  describe("script argument validation", () => {
    it("scripts independently reject invalid arguments", async () => {
      const raw = redis as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const call = (cmd: string, ...args: unknown[]) => raw[cmd]?.(`${prefix}raw`, ...args);
      await expect(call("erlFixedWindow", 5, 1000, 6)).rejects.toThrow(/invalid arguments/);
      await expect(call("erlSlidingLog", 5, 1000, 0)).rejects.toThrow(/invalid arguments/);
      await expect(call("erlSlidingWindow", 5, 0, 1)).rejects.toThrow(/invalid arguments/);
      await expect(call("erlGcra", 5, 1000, 1, 6)).rejects.toThrow(/invalid arguments/);
      await expect(call("erlGcra", 5, 1000, 4, 3)).rejects.toThrow(/invalid arguments/);
    });
  });
});
