import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import { Redis } from "ioredis";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MemoryStore,
  RedisStore,
  StoreError,
  ValidationError,
  rateLimit,
  type LimitResult,
  type Policy,
  type RateLimitOptions,
  type Store,
} from "../../src/index.js";
import { fakeClock } from "../helpers/clock.js";
import { cleanupAfterAll, connect, describeRedis, newPrefix } from "../helpers/redis.js";

const policy: Policy = { algorithm: "fixed-window", limit: 3, windowMs: 60_000 };
const logger = () => ({ warn: vi.fn(), error: vi.fn() });

function appWith(
  options: Partial<RateLimitOptions> & { store: Store },
  configure?: (app: Express) => void,
): Express {
  const app = express();
  configure?.(app);
  app.use(rateLimit({ policy, logger: logger(), key: () => "user-1", ...options }));
  app.get("/", (_req, res) => {
    res.send("ok");
  });
  const onError: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    res.status(500).json({ name: (err as Error).name, message: (err as Error).message });
  };
  app.use(onError);
  return app;
}

// Aligned to a 60 s window boundary so a fresh window reports exactly 60 s remaining.
const START = 1_000_000_020_000;
const memory = () => new MemoryStore({ clock: fakeClock(START) });

describe("headers", () => {
  it("sends the IETF draft fields by default", async () => {
    const app = appWith({ store: memory() });
    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.headers["ratelimit-policy"]).toBe('"default";q=3;w=60');
    expect(res.headers["ratelimit"]).toMatch(/^"default";r=2;t=\d+$/);
    expect(res.headers["x-ratelimit-limit"]).toBeUndefined();
    const t = Number(/t=(\d+)/.exec(String(res.headers["ratelimit"]))?.[1]);
    expect(t).toBeGreaterThan(0);
    expect(t).toBeLessThanOrEqual(60);
  });

  it("sends legacy X-RateLimit-* headers", async () => {
    const before = Math.floor(Date.now() / 1000);
    const app = appWith({ store: memory(), headers: "legacy" });
    const res = await request(app).get("/");
    expect(res.headers["x-ratelimit-limit"]).toBe("3");
    expect(res.headers["x-ratelimit-remaining"]).toBe("2");
    const reset = Number(res.headers["x-ratelimit-reset"]);
    expect(reset).toBeGreaterThanOrEqual(before);
    expect(reset).toBeLessThanOrEqual(before + 61);
    expect(res.headers["ratelimit"]).toBeUndefined();
  });

  it("sends both sets, or none", async () => {
    const both = await request(appWith({ store: memory(), headers: "both" })).get("/");
    expect(both.headers["ratelimit"]).toBeDefined();
    expect(both.headers["x-ratelimit-remaining"]).toBe("2");
    const none = await request(appWith({ store: memory(), headers: false })).get("/");
    for (const h of ["ratelimit", "ratelimit-policy", "x-ratelimit-limit", "retry-after"]) {
      expect(none.headers[h]).toBeUndefined();
    }
  });

  it("does not leak rate limit headers in 'none' mode on a 429 either", async () => {
    const app = appWith({ store: memory(), headers: false });
    for (let i = 0; i < 3; i++) await request(app).get("/");
    const res = await request(app).get("/");
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBeUndefined();
  });
});

describe("limiting", () => {
  it("answers 429 with a JSON body and Retry-After once the limit is reached", async () => {
    const app = appWith({ store: memory() });
    for (let i = 0; i < 3; i++) expect((await request(app).get("/")).status).toBe(200);
    const res = await request(app).get("/");
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: { code: "rate_limited", retryAfterSeconds: 60 } });
    expect(res.headers["retry-after"]).toBe("60");
    expect(res.headers["ratelimit"]).toBe('"default";r=0;t=60');
    expect(res.headers["ratelimit-policy"]).toBe('"default";q=3;w=60');
  });

  it("rounds Retry-After up and never reports 0", async () => {
    const clock = fakeClock(START);
    const app = appWith({
      store: new MemoryStore({ clock }),
      policy: { algorithm: "fixed-window", limit: 1, windowMs: 1000 },
    });
    await request(app).get("/");
    clock.advance(1); // 999 ms left in the window
    const res = await request(app).get("/");
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("1");
  });

  it("uses a custom onLimited handler", async () => {
    const app = appWith({
      store: memory(),
      onLimited: (_req, res, result) => {
        res
          .status(418)
          .json({ retryAfterMs: result.retryAfterMs, via: res.getHeader("Retry-After") });
      },
    });
    for (let i = 0; i < 3; i++) await request(app).get("/");
    const res = await request(app).get("/");
    expect(res.status).toBe(418);
    expect(res.body).toEqual({ retryAfterMs: 60_000, via: "60" });
  });

  it("supports skip, custom keys and costs (sync and async)", async () => {
    const app = appWith({
      store: memory(),
      key: (req) => Promise.resolve(req.get("x-user") ?? "anon"),
      cost: (req) => Promise.resolve(Number(req.get("x-cost") ?? 1)),
      skip: (req) => req.get("x-admin") === "1",
    });
    const as = (user: string, cost = 1) =>
      request(app).get("/").set("x-user", user).set("x-cost", String(cost));
    expect((await as("a", 2)).headers["ratelimit"]).toMatch(/r=1;/);
    expect((await as("a", 2)).status).toBe(429); // 2 + 2 > 3, and the denial consumed nothing
    expect((await as("a", 1)).status).toBe(200);
    expect((await as("b", 3)).status).toBe(200); // separate key
    for (let i = 0; i < 5; i++) {
      const res = await request(app).get("/").set("x-user", "a").set("x-admin", "1");
      expect(res.status).toBe(200);
      expect(res.headers["ratelimit"]).toBeUndefined();
    }
  });

  it("exposes the decision as res.locals.rateLimit", async () => {
    let seen: LimitResult | undefined;
    const peek = express();
    peek.use(rateLimit({ store: memory(), policy, key: () => "u", logger: logger() }));
    peek.get("/", (_req, res) => {
      seen = res.locals.rateLimit as LimitResult;
      res.end();
    });
    await request(peek).get("/");
    expect(seen).toMatchObject({ allowed: true, remaining: 2, limit: 3 });
  });
});

describe("key privacy", () => {
  it("hashes keys before they reach the store", async () => {
    const seen: string[] = [];
    const spy: Store = {
      consume: (key) => {
        seen.push(key);
        return Promise.resolve({
          allowed: true,
          limit: 3,
          remaining: 2,
          resetMs: 1000,
          retryAfterMs: 0,
        });
      },
      reset: () => Promise.resolve(),
    };
    const app = appWith({ store: spy, key: () => "203.0.113.7" });
    await request(app).get("/");
    await request(app).get("/");
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(seen[0]).toBe(seen[1]);
    expect(seen[0]).not.toContain("203.0.113.7");
  });
});

describe("store failures", () => {
  const broken: Store = {
    consume: () => Promise.reject(new StoreError("boom")),
    reset: () => Promise.resolve(),
  };
  const slow = (ms: number, outcome: "ok" | "fail"): Store => ({
    consume: () =>
      new Promise((resolve, reject) => {
        setTimeout(() => {
          if (outcome === "ok") {
            resolve({ allowed: false, limit: 1, remaining: 0, resetMs: 1, retryAfterMs: 1 });
          } else reject(new StoreError("late failure"));
        }, ms);
      }),
    reset: () => Promise.resolve(),
  });

  it("fails open by default: logs and lets the request through", async () => {
    const log = logger();
    const app = appWith({ store: broken, logger: log });
    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.headers["ratelimit"]).toBeUndefined();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(String(log.error.mock.calls[0]?.[0])).toContain("failing open");
  });

  it("fails closed with 503 when asked to", async () => {
    const log = logger();
    const app = appWith({ store: broken, failMode: "closed", logger: log });
    const res = await request(app).get("/");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: { code: "rate_limit_unavailable" } });
    expect(String(log.error.mock.calls[0]?.[0])).toContain("failing closed");
  });

  it("times out a slow store (open and closed), ignoring a late result or failure", async () => {
    const log = logger();
    const started = Date.now();
    const open = await request(
      appWith({ store: slow(400, "ok"), storeTimeoutMs: 50, logger: log }),
    ).get("/");
    expect(open.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(350);
    const closed = await request(
      appWith({ store: slow(300, "fail"), storeTimeoutMs: 50, failMode: "closed", logger: log }),
    ).get("/");
    expect(closed.status).toBe(503);
    expect(log.error.mock.calls[0]?.[1]).toMatchObject({ name: "StoreTimeoutError" });
    // Let the slow stores settle; an unhandled rejection would fail the run.
    await new Promise((r) => setTimeout(r, 450));
  });

  describe("unreachable Redis (nothing listens on port 1)", () => {
    const clients: Redis[] = [];
    afterEach(() => {
      for (const c of clients.splice(0)) c.disconnect();
    });
    const dead = (options: object = {}): RedisStore => {
      const c = new Redis({
        host: "127.0.0.1",
        port: 1,
        lazyConnect: true,
        retryStrategy: () => 100,
        maxRetriesPerRequest: null,
        ...options,
      });
      c.on("error", () => undefined);
      clients.push(c);
      return new RedisStore(c);
    };

    it("fails open when commands queue forever (storeTimeoutMs bounds the wait)", async () => {
      const app = appWith({ store: dead(), storeTimeoutMs: 100 });
      const res = await request(app).get("/");
      expect(res.status).toBe(200);
    });

    it("fails closed when commands queue forever", async () => {
      const app = appWith({ store: dead(), storeTimeoutMs: 100, failMode: "closed" });
      expect((await request(app).get("/")).status).toBe(503);
    });

    it("fails fast when the client rejects immediately", async () => {
      const app = appWith({
        store: dead({ enableOfflineQueue: false }),
        failMode: "closed",
        storeTimeoutMs: 5000,
      });
      const started = Date.now();
      expect((await request(app).get("/")).status).toBe(503);
      expect(Date.now() - started).toBeLessThan(2000);
    });
  });
});

describe("trust proxy warning", () => {
  it("warns once when keying on req.ip without 'trust proxy'", async () => {
    const log = logger();
    const app = express();
    app.use(rateLimit({ store: memory(), policy, logger: log }));
    app.get("/", (_req, res) => res.send("ok"));
    await request(app).get("/");
    await request(app).get("/");
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(String(log.warn.mock.calls[0]?.[0])).toContain("trust proxy");
  });

  it("stays quiet when trust proxy is set, or a custom key is used", async () => {
    const log = logger();
    const trusted = express();
    trusted.set("trust proxy", 1);
    trusted.use(rateLimit({ store: memory(), policy, logger: log }));
    trusted.get("/", (_req, res) => res.send("ok"));
    const res = await request(trusted).get("/").set("X-Forwarded-For", "198.51.100.9");
    expect(res.status).toBe(200);
    await request(appWith({ store: memory(), logger: log })).get("/");
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("keys on the forwarded client address when trust proxy is set", async () => {
    const app = express();
    app.set("trust proxy", 1);
    app.use(rateLimit({ store: memory(), policy: { ...policy, limit: 1 }, logger: logger() }));
    app.get("/", (_req, res) => res.send("ok"));
    const from = (ip: string) => request(app).get("/").set("X-Forwarded-For", ip);
    expect((await from("198.51.100.1")).status).toBe(200);
    expect((await from("198.51.100.1")).status).toBe(429);
    expect((await from("198.51.100.2")).status).toBe(200);
  });
});

describe("programming errors", () => {
  it("forwards an invalid key or cost to the error handler", async () => {
    const badKey = await request(appWith({ store: memory(), key: () => "" })).get("/");
    expect(badKey.status).toBe(500);
    expect(badKey.body).toMatchObject({ name: "ValidationError" });
    const badCost = await request(appWith({ store: memory(), cost: () => 0 })).get("/");
    expect(badCost.body).toMatchObject({ name: "ValidationError" });
    const tooBig = await request(appWith({ store: memory(), cost: () => 99 })).get("/");
    expect(tooBig.body).toMatchObject({ message: expect.stringContaining("exceeds") as unknown });
    const throwing = await request(
      appWith({
        store: memory(),
        key: () => {
          throw new Error("no user");
        },
      }),
    ).get("/");
    expect(throwing.body).toEqual({ name: "Error", message: "no user" });
  });

  it("does not turn a store ValidationError into fail-open", async () => {
    const store: Store = {
      consume: () => Promise.reject(new ValidationError("bad")),
      reset: () => Promise.resolve(),
    };
    const res = await request(appWith({ store })).get("/");
    expect(res.status).toBe(500);
  });
});

describe("option validation", () => {
  const base = { store: new MemoryStore(), policy } as RateLimitOptions;
  const bad = (patch: object) => () => rateLimit({ ...base, ...patch });

  it("throws clear TypeErrors at construction", () => {
    expect(() => rateLimit(null as never)).toThrow(ValidationError);
    expect(bad({ store: undefined })).toThrow(/options\.store/);
    expect(bad({ store: {} })).toThrow(/options\.store/);
    expect(bad({ policy: { ...policy, limit: 0 } })).toThrow(/limit/);
    expect(bad({ policy: { ...policy, windowMs: -1 } })).toThrow(/windowMs/);
    expect(bad({ policy: { algorithm: "gcra", limit: 5, windowMs: 1000, burst: 9 } })).toThrow(
      /burst/,
    );
    expect(bad({ policy: undefined })).toThrow(/policy/);
    expect(bad({ key: "ip" })).toThrow(/options\.key must be a function/);
    expect(bad({ cost: 1 })).toThrow(/options\.cost must be a function/);
    expect(bad({ skip: true })).toThrow(/options\.skip/);
    expect(bad({ onLimited: {} })).toThrow(/options\.onLimited/);
    expect(bad({ headers: "x" })).toThrow(/options\.headers/);
    expect(bad({ failMode: "maybe" })).toThrow(/options\.failMode/);
    expect(bad({ storeTimeoutMs: 0 })).toThrow(/storeTimeoutMs/);
    expect(bad({ storeTimeoutMs: 1.5 })).toThrow(/storeTimeoutMs/);
    expect(bad({ logger: { warn: 1 } })).toThrow(/options\.logger/);
    expect(bad({ policy: undefined })).toThrow(TypeError);
  });

  it("accepts a minimal valid configuration", () => {
    expect(rateLimit(base)).toBeTypeOf("function");
  });
});

describeRedis("middleware with RedisStore", (url) => {
  const prefix = newPrefix();
  it("enforces one limit across two app instances with separate connections", async () => {
    const a = connect(url);
    const b = connect(url);
    cleanupAfterAll(prefix, a, b);
    const build = (redis: Redis): RequestHandler =>
      rateLimit({
        store: new RedisStore(redis, { prefix }),
        policy: { algorithm: "gcra", limit: 5, windowMs: 3_600_000 },
        key: () => "shared-user",
        logger: logger(),
      });
    const apps = [a, b].map((r) => {
      const app = express();
      app.use(build(r));
      app.get("/", (_req, res) => res.send("ok"));
      return app;
    });
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      statuses.push((await request(apps[i % 2] as Express).get("/")).status);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
    const limited = await request(apps[0] as Express).get("/");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
  });
});
