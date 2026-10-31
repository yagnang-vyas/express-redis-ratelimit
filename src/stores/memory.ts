import { evaluate, type AlgorithmState } from "../algorithms/index.js";
import type { LimitResult, Policy, Store } from "../types.js";
import { assertValidCost, assertValidKey, resolvePolicy } from "../validate.js";

export interface MemoryStoreOptions {
  /** Millisecond clock. Defaults to `Date.now`; inject a fake in tests. */
  clock?: () => number;
  /** Maximum number of keys kept; the least recently used key is evicted first. Default 10,000. */
  maxKeys?: number;
}

interface Entry {
  state: AlgorithmState;
  expiresAt: number;
}

const ALGORITHMS = ["fixed-window", "sliding-log", "sliding-window", "gcra"] as const;

/**
 * In-process store with the same semantics as `RedisStore`. Suitable for tests, development and
 * single-instance deployments. State is per process and lost on restart.
 */
export class MemoryStore implements Store {
  private readonly clock: () => number;
  private readonly maxKeys: number;
  // Map iteration order is insertion order; re-inserting on access makes it an LRU list.
  private readonly entries = new Map<string, Entry>();

  constructor(options: MemoryStoreOptions = {}) {
    const { clock = Date.now, maxKeys = 10_000 } = options;
    if (typeof clock !== "function") throw new TypeError("clock must be a function");
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) {
      throw new TypeError(`maxKeys must be an integer >= 1; got ${String(maxKeys)}`);
    }
    this.clock = clock;
    this.maxKeys = maxKeys;
  }

  /** Number of keys currently held (including expired keys not yet touched). */
  get size(): number {
    return this.entries.size;
  }

  consume(key: string, policy: Policy, cost: number): Promise<LimitResult> {
    // The executor turns a synchronous throw (validation) into a rejection.
    return new Promise((resolve) => {
      resolve(this.consumeSync(key, policy, cost));
    });
  }

  reset(key: string): Promise<void> {
    return new Promise((resolve) => {
      assertValidKey(key);
      for (const algorithm of ALGORITHMS) this.entries.delete(`${algorithm}:${key}`);
      resolve();
    });
  }

  private consumeSync(key: string, policy: Policy, cost: number): LimitResult {
    assertValidKey(key);
    const resolved = resolvePolicy(policy);
    assertValidCost(cost, resolved);

    // Algorithms use separate namespaces so a key never mixes state shapes.
    const slot = `${resolved.algorithm}:${key}`;
    const now = this.clock();
    let entry = this.entries.get(slot);
    if (entry) {
      this.entries.delete(slot);
      if (now >= entry.expiresAt) entry = undefined;
    }

    const step = evaluate(resolved, entry?.state, cost, now);

    if (step.state !== null) {
      entry = { state: step.state, expiresAt: now + (step.ttlMs ?? 0) };
    }
    if (entry) {
      this.entries.set(slot, entry);
      while (this.entries.size > this.maxKeys) {
        const oldest = this.entries.keys().next();
        if (oldest.done) break;
        this.entries.delete(oldest.value);
      }
    }
    return step.result;
  }
}
