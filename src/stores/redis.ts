import type { Cluster, Redis } from "ioredis";
import fixedWindowScript from "../lua/fixed_window.lua";
import gcraScript from "../lua/gcra.lua";
import slidingLogScript from "../lua/sliding_log.lua";
import slidingWindowScript from "../lua/sliding_window.lua";
import { StoreError } from "../errors.js";
import type { Algorithm, LimitResult, Policy, Store } from "../types.js";
import { assertValidCost, assertValidKey, resolvePolicy } from "../validate.js";

export interface RedisStoreOptions {
  /** Prepended to every Redis key. Default `"rl:"`. */
  prefix?: string;
}

type ScriptFn = (...args: (string | number)[]) => Promise<unknown>;

const SCRIPTS: Record<Algorithm, { command: string; lua: string }> = {
  "fixed-window": { command: "erlFixedWindow", lua: fixedWindowScript },
  "sliding-log": { command: "erlSlidingLog", lua: slidingLogScript },
  "sliding-window": { command: "erlSlidingWindow", lua: slidingWindowScript },
  gcra: { command: "erlGcra", lua: gcraScript },
};
const ALGORITHMS = Object.keys(SCRIPTS) as Algorithm[];

/** Clients that already have the scripts registered (defineCommand is idempotent but not free). */
const registered = new WeakSet<object>();

/**
 * Redis-backed store. Every decision is a single Lua script touching one key, so concurrent
 * requests from any number of processes are serialised by Redis, and "now" comes from the Redis
 * server clock (`TIME`), never from the caller.
 *
 * Keys are `<prefix><algorithm>:<key>`; algorithms are namespaced so one key can never mix state
 * shapes. Works with an ioredis `Redis` or `Cluster` client.
 */
export class RedisStore implements Store {
  private readonly redis: Redis | Cluster;
  private readonly prefix: string;

  constructor(redis: Redis | Cluster, options: RedisStoreOptions = {}) {
    const { prefix = "rl:" } = options;
    if (typeof (redis as Partial<Redis> | null)?.defineCommand !== "function") {
      throw new TypeError("redis must be an ioredis client");
    }
    if (typeof prefix !== "string") throw new TypeError("prefix must be a string");
    this.redis = redis;
    this.prefix = prefix;
    if (!registered.has(redis)) {
      for (const { command, lua } of Object.values(SCRIPTS)) {
        redis.defineCommand(command, { numberOfKeys: 1, lua });
      }
      registered.add(redis);
    }
  }

  async consume(key: string, policy: Policy, cost: number): Promise<LimitResult> {
    assertValidKey(key);
    const resolved = resolvePolicy(policy);
    assertValidCost(cost, resolved);

    const { command } = SCRIPTS[resolved.algorithm];
    const run = (this.redis as unknown as Record<string, ScriptFn>)[command] as ScriptFn;
    const args: (string | number)[] = [
      this.keyFor(resolved.algorithm, key),
      resolved.limit,
      resolved.windowMs,
      cost,
    ];
    if (resolved.algorithm === "gcra") args.push(resolved.burst);

    let reply: unknown;
    try {
      reply = await run.apply(this.redis, args);
    } catch (error) {
      throw new StoreError(`Redis ${resolved.algorithm} script failed: ${messageOf(error)}`, {
        cause: error,
      });
    }
    return parseReply(reply, resolved.limit);
  }

  async reset(key: string): Promise<void> {
    assertValidKey(key);
    try {
      // One DEL per key: the algorithm namespaces may hash to different Cluster slots.
      await Promise.all(ALGORITHMS.map((a) => this.redis.del(this.keyFor(a, key))));
    } catch (error) {
      throw new StoreError(`Redis reset failed: ${messageOf(error)}`, { cause: error });
    }
  }

  private keyFor(algorithm: Algorithm, key: string): string {
    return `${this.prefix}${algorithm}:${key}`;
  }
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function parseReply(reply: unknown, limit: number): LimitResult {
  if (
    !Array.isArray(reply) ||
    reply.length !== 4 ||
    !reply.every((v) => typeof v === "number" && Number.isFinite(v))
  ) {
    throw new StoreError(`Unexpected reply from rate limit script: ${JSON.stringify(reply)}`);
  }
  const [allowed, remaining, resetMs, retryAfterMs] = reply as [number, number, number, number];
  return { allowed: allowed === 1, limit, remaining, resetMs, retryAfterMs };
}
