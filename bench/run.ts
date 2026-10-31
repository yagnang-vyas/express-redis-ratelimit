// Micro-benchmark for the stores. Results depend entirely on your hardware, Redis version,
// network and load, so none are published; run it where you intend to deploy.
//
//   npm run bench
//   REDIS_URL=redis://127.0.0.1:6379 CONCURRENCY=64 DURATION_MS=3000 npm run bench
import { performance } from "node:perf_hooks";
import { Redis } from "ioredis";
import { MemoryStore, RedisStore, type Algorithm, type Policy, type Store } from "../src/index.js";

const DURATION_MS = Number(process.env.DURATION_MS ?? 2000);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 32);
const KEYS = Number(process.env.KEYS ?? 1000);
if (![DURATION_MS, CONCURRENCY, KEYS].every((n) => Number.isInteger(n) && n > 0)) {
  throw new Error("DURATION_MS, CONCURRENCY and KEYS must be positive integers");
}

const algorithms: Algorithm[] = ["fixed-window", "sliding-log", "sliding-window", "gcra"];
// A generous limit so most requests are admitted, which is the more expensive path.
const policyFor = (algorithm: Algorithm): Policy => ({ algorithm, limit: 1000, windowMs: 60_000 });

async function measure(store: Store, policy: Policy): Promise<{ ops: number; seconds: number }> {
  let ops = 0;
  const start = performance.now();
  const deadline = start + DURATION_MS;
  const worker = async (id: number): Promise<void> => {
    let i = id;
    while (performance.now() < deadline) {
      await store.consume(`bench-${i % KEYS}`, policy, 1);
      ops++;
      i += CONCURRENCY;
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, (_, id) => worker(id)));
  return { ops, seconds: (performance.now() - start) / 1000 };
}

async function run(name: string, store: Store): Promise<void> {
  console.log(`\n${name}  (concurrency ${CONCURRENCY}, ${KEYS} keys, ${DURATION_MS} ms each)`);
  for (const algorithm of algorithms) {
    const { ops, seconds } = await measure(store, policyFor(algorithm));
    console.log(`  ${algorithm.padEnd(15)} ${Math.round(ops / seconds).toLocaleString()} ops/s`);
  }
}

console.log("Hardware-dependent numbers: compare algorithms on YOUR setup, not across machines.");
await run("MemoryStore", new MemoryStore({ maxKeys: KEYS * 2 }));

const url = process.env.REDIS_URL;
if (url) {
  const redis = new Redis(url);
  const prefix = `bench:${String(Date.now())}:`;
  try {
    await run("RedisStore", new RedisStore(redis, { prefix }));
  } finally {
    let cursor = "0";
    do {
      const [next, keys] = await redis.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 1000);
      cursor = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== "0");
    await redis.quit();
  }
} else {
  console.log("\nSet REDIS_URL to benchmark RedisStore as well.");
}
