import { randomUUID } from "node:crypto";
import { Redis, type RedisOptions } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";

export const redisUrl = process.env.REDIS_URL;
const requireRedis = process.env.RATELIMIT_REQUIRE_REDIS === "1";

/**
 * Runs the suite only when REDIS_URL is set. With RATELIMIT_REQUIRE_REDIS=1 (CI) a missing
 * REDIS_URL fails instead of silently skipping.
 */
export function describeRedis(name: string, body: (url: string) => void): void {
  if (redisUrl) {
    describe(name, () => {
      body(redisUrl);
    });
  } else if (requireRedis) {
    describe(name, () => {
      it("REDIS_URL is set (RATELIMIT_REQUIRE_REDIS=1)", () => {
        expect(redisUrl, "REDIS_URL must be set when RATELIMIT_REQUIRE_REDIS=1").toBeTruthy();
      });
    });
  } else {
    describe.skip(name, () => {
      it("skipped: REDIS_URL not set", () => undefined);
    });
  }
}

export const newPrefix = (): string => `rltest:${randomUUID()}:`;

export function connect(url: string, options: RedisOptions = {}): Redis {
  // ioredis option types predate exactOptionalPropertyTypes, hence the cast.
  return new Redis(url, { maxRetriesPerRequest: 1, ...options } as never);
}

/** Deletes every key under `prefix` and closes the given clients after the suite. */
export function cleanupAfterAll(prefix: string, ...clients: Redis[]): void {
  afterAll(async () => {
    const [first] = clients;
    if (first) {
      let cursor = "0";
      do {
        const [next, keys] = await first.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 500);
        cursor = next;
        if (keys.length > 0) await first.del(...keys);
      } while (cursor !== "0");
    }
    await Promise.all(clients.map((c) => c.quit().catch(() => undefined)));
  });
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
