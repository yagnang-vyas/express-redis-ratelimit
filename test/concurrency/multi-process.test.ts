import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import type { Policy } from "../../src/index.js";
import { ensureBuilt, root } from "../helpers/build.js";
import { cleanupAfterAll, connect, describeRedis, newPrefix } from "../helpers/redis.js";

// Each child is a separate Node.js process with its own Redis connection, running the built
// package: the closest local stand-in for several application instances behind a load balancer.
const CHILD = `
import { Redis } from "ioredis";
import { RedisStore } from "@yagnang-vyas/express-redis-ratelimit";
const { url, prefix, key, policy, requests } = JSON.parse(process.argv[1]);
const redis = new Redis(url);
const store = new RedisStore(redis, { prefix });
const results = await Promise.all(
  Array.from({ length: requests }, () => store.consume(key, policy, 1)),
);
await redis.quit();
console.log(JSON.stringify(results.filter((r) => r.allowed).length));
`;

const run = (payload: object): Promise<number> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", CHILD, JSON.stringify(payload)],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(JSON.parse(out) as number);
      else reject(new Error(`child exited ${String(code)}: ${err}`));
    });
  });

const policies: Policy[] = [
  { algorithm: "fixed-window", limit: 50, windowMs: 600_000 },
  { algorithm: "sliding-log", limit: 50, windowMs: 600_000 },
  { algorithm: "sliding-window", limit: 50, windowMs: 600_000 },
  { algorithm: "gcra", limit: 50, windowMs: 600_000 },
];

describeRedis("multiple processes share one limit", (url) => {
  const prefix = newPrefix();
  const probe = connect(url);
  cleanupAfterAll(prefix, probe);
  beforeAll(() => {
    ensureBuilt();
  }, 120_000);

  it.each(policies)("$algorithm: 4 processes x 100 requests admit exactly 50", async (policy) => {
    const windowIndex = async (): Promise<number> => {
      const [s] = await probe.time();
      return Math.floor(Number(s) / (policy.windowMs / 1000));
    };
    for (let rep = 0; rep < 3; rep++) {
      // Aligned algorithms see a fresh window if a boundary passes mid-run; redo on a new key.
      let admitted: number | undefined;
      for (let attempt = 0; attempt < 5 && admitted === undefined; attempt++) {
        const key = `proc-${policy.algorithm}-${rep}-${attempt}-${randomUUID()}`;
        const before = await windowIndex();
        const counts = await Promise.all(
          Array.from({ length: 4 }, () => run({ url, prefix, key, policy, requests: 100 })),
        );
        if ((await windowIndex()) === before) admitted = counts.reduce((a, b) => a + b, 0);
      }
      expect(admitted, `repetition ${rep}`).toBe(50);
    }
  });
});
