import { randomInt } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";

// Examples are documentation, so they must keep working. They use MemoryStore when REDIS_URL is
// unset and RedisStore otherwise; either way a fresh process starts with a full budget, except
// that Redis keeps state between runs, so these tests only assert on behaviour that holds for a
// key the tests choose themselves.
// Redis (when REDIS_URL is set) keeps state between runs, so every test uses an unseen key.
const randomIp = (): string => `198.51.${randomInt(256)}.${randomInt(1, 255)}`;

describe("examples", () => {
  it("basic: serves requests and sends draft headers", async () => {
    const { app } = await import("../../examples/basic.js");
    const res = await request(app).get("/").set("X-Forwarded-For", "192.0.2.1");
    expect(res.status).toBe(200);
    expect(res.headers["ratelimit-policy"]).toBe('"default";q=100;w=60');
  });

  it("per-user: exempts /healthz and limits per user", async () => {
    const { app } = await import("../../examples/per-user.js");
    const health = await request(app).get("/healthz");
    expect(health.status).toBe(200);
    expect(health.headers["x-ratelimit-limit"]).toBeUndefined();
    const user = `example-user-${randomInt(1e9)}`;
    const res = await request(app).get("/me").set("x-user-id", user);
    expect(res.body).toEqual({ user });
    expect(res.headers["x-ratelimit-limit"]).toBe("60");
    expect(res.headers["ratelimit"]).toBeDefined();
  });

  it("cost-weighted: searches cost five units", async () => {
    const { app } = await import("../../examples/cost-weighted.js");
    const cheap = await request(app)
      .get("/items")
      .set("X-Forwarded-For", `192.0.2.${Date.now() % 250}`);
    const ip = randomIp();
    const search = await request(app).get("/search").set("X-Forwarded-For", ip);
    const after = await request(app).get("/items").set("X-Forwarded-For", ip);
    expect(cheap.status).toBe(200);
    expect(search.status).toBe(200);
    const remaining = (r: request.Response) =>
      Number(/r=(\d+)/.exec(String(r.headers["ratelimit"]))?.[1]);
    expect(remaining(search) - remaining(after)).toBe(1);
    expect(remaining(search)).toBe(95);
  });
});
