import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/index.js";
import type { LimitResult, Policy } from "../../src/index.js";
import { fakeClock } from "../helpers/clock.js";

const setup = (start = 0) => {
  const clock = fakeClock(start);
  const store = new MemoryStore({ clock });
  const hit = (key: string, policy: Policy, cost = 1): Promise<LimitResult> =>
    store.consume(key, policy, cost);
  return { clock, store, hit };
};

describe("fixed window", () => {
  const policy: Policy = { algorithm: "fixed-window", limit: 5, windowMs: 1000 };

  it("admits exactly `limit` per window and reports remaining", async () => {
    const { hit } = setup(10_000);
    for (let i = 1; i <= 5; i++) {
      expect(await hit("k", policy)).toEqual({
        allowed: true,
        limit: 5,
        remaining: 5 - i,
        resetMs: 1000,
        retryAfterMs: 0,
      });
    }
    expect(await hit("k", policy)).toEqual({
      allowed: false,
      limit: 5,
      remaining: 0,
      resetMs: 1000,
      retryAfterMs: 1000,
    });
  });

  it("aligns windows to multiples of windowMs and resets at the boundary", async () => {
    const { hit, clock } = setup(10_250);
    for (let i = 0; i < 5; i++) await hit("k", policy);
    clock.set(10_999);
    expect(await hit("k", policy)).toMatchObject({ allowed: false, retryAfterMs: 1 });
    clock.set(11_000);
    expect(await hit("k", policy)).toMatchObject({ allowed: true, remaining: 4, resetMs: 1000 });
  });

  it("admits up to 2x the limit across a window boundary (documented property)", async () => {
    const { hit, clock } = setup(10_000);
    clock.set(10_999);
    let admitted = 0;
    for (let i = 0; i < 5; i++) if ((await hit("k", policy)).allowed) admitted++;
    clock.set(11_000);
    for (let i = 0; i < 5; i++) if ((await hit("k", policy)).allowed) admitted++;
    expect(admitted).toBe(10);
  });

  it("denies a request that exceeds the remaining capacity without consuming", async () => {
    const { hit } = setup();
    expect(await hit("k", policy, 3)).toMatchObject({ allowed: true, remaining: 2 });
    expect(await hit("k", policy, 3)).toMatchObject({ allowed: false, remaining: 2 });
    expect(await hit("k", policy, 2)).toMatchObject({ allowed: true, remaining: 0 });
  });

  it("skips idle windows", async () => {
    const { hit, clock } = setup();
    for (let i = 0; i < 5; i++) await hit("k", policy);
    clock.advance(10_000);
    expect(await hit("k", policy)).toMatchObject({ allowed: true, remaining: 4 });
  });
});

describe("sliding log", () => {
  const policy: Policy = { algorithm: "sliding-log", limit: 3, windowMs: 1000 };

  it("is exact: entries expire individually", async () => {
    const { hit, clock } = setup(5000);
    expect((await hit("k", policy)).allowed).toBe(true); // 5000
    clock.advance(100);
    expect((await hit("k", policy)).allowed).toBe(true); // 5100
    clock.advance(100);
    expect(await hit("k", policy)).toMatchObject({ allowed: true, remaining: 0, resetMs: 1000 }); // 5200
    clock.advance(100);
    expect(await hit("k", policy)).toEqual({
      allowed: false,
      limit: 3,
      remaining: 0,
      resetMs: 900,
      retryAfterMs: 700,
    });
    clock.set(5999);
    expect(await hit("k", policy)).toMatchObject({ allowed: false, retryAfterMs: 1 });
    clock.set(6000); // the entry at 5000 has just left the window
    expect(await hit("k", policy)).toMatchObject({ allowed: true, remaining: 0 });
    clock.set(6100);
    expect(await hit("k", policy)).toMatchObject({ allowed: true });
  });

  it("never admits more than `limit` in any window, even across a fixed boundary", async () => {
    const { hit, clock } = setup(0);
    clock.set(999);
    let admitted = 0;
    for (let i = 0; i < 10; i++) if ((await hit("k", policy)).allowed) admitted++;
    clock.set(1000);
    for (let i = 0; i < 10; i++) if ((await hit("k", policy)).allowed) admitted++;
    expect(admitted).toBe(3);
  });

  it("stores one entry per unit of cost and computes retry from the right entry", async () => {
    const p: Policy = { algorithm: "sliding-log", limit: 5, windowMs: 1000 };
    const { hit, clock } = setup(0);
    await hit("k", p, 2); // t=0
    clock.set(100);
    await hit("k", p, 2); // t=100
    clock.set(200);
    // needs 2 units freed -> both entries at t=0 -> retry at t=1000
    expect(await hit("k", p, 3)).toMatchObject({ allowed: false, remaining: 1, retryAfterMs: 800 });
    clock.set(1000);
    expect(await hit("k", p, 3)).toMatchObject({ allowed: true, remaining: 0 });
  });
});

describe("sliding window counter", () => {
  const policy: Policy = { algorithm: "sliding-window", limit: 10, windowMs: 1000 };

  it("weights the previous window by its remaining overlap", async () => {
    const { hit, clock } = setup(0);
    for (let i = 0; i < 10; i++) await hit("k", policy);
    clock.set(1500); // half of the previous window still overlaps: estimate 5
    expect(await hit("k", policy)).toMatchObject({ allowed: true, remaining: 4 });
    for (let i = 0; i < 4; i++) expect((await hit("k", policy)).allowed).toBe(true);
    expect((await hit("k", policy)).allowed).toBe(false);
  });

  it("computes an exact retry when the previous window blocks", async () => {
    const { hit, clock } = setup(0);
    for (let i = 0; i < 10; i++) await hit("k", policy);
    clock.set(1000);
    expect(await hit("k", policy)).toMatchObject({ allowed: false, retryAfterMs: 100 });
    clock.set(1099);
    expect(await hit("k", policy)).toMatchObject({ allowed: false, retryAfterMs: 1 });
    clock.set(1100);
    expect(await hit("k", policy)).toMatchObject({ allowed: true });
  });

  it("computes the retry through the next window when the current count blocks", async () => {
    const { hit, clock } = setup(0);
    for (let i = 0; i < 10; i++) await hit("k", policy);
    clock.set(500);
    const denied = await hit("k", policy);
    expect(denied).toMatchObject({ allowed: false, remaining: 0, resetMs: 1500 });
    expect(denied.retryAfterMs).toBe(600);
    clock.set(1099);
    expect((await hit("k", policy)).allowed).toBe(false);
    clock.set(1100);
    expect((await hit("k", policy)).allowed).toBe(true);
  });

  it("forgets everything after two idle windows", async () => {
    const { hit, clock } = setup(0);
    for (let i = 0; i < 10; i++) await hit("k", policy);
    clock.set(2000);
    expect(await hit("k", policy)).toMatchObject({ allowed: true, remaining: 9 });
  });

  it("reports resetMs for previous-window-only weight", async () => {
    const { hit, clock } = setup(0);
    for (let i = 0; i < 10; i++) await hit("k", policy);
    clock.set(1000);
    const denied = await hit("k", policy);
    expect(denied.resetMs).toBe(1000);
    expect(denied.remaining).toBe(0);
  });
});

describe("gcra", () => {
  it("spaces requests evenly when burst is 1 and reports exact retryAfterMs", async () => {
    const policy: Policy = { algorithm: "gcra", limit: 10, windowMs: 1000, burst: 1 };
    const { hit, clock } = setup(1_000_000);
    expect(await hit("k", policy)).toEqual({
      allowed: true,
      limit: 10,
      remaining: 0,
      resetMs: 100,
      retryAfterMs: 0,
    });
    expect(await hit("k", policy)).toMatchObject({
      allowed: false,
      retryAfterMs: 100,
      resetMs: 100,
    });
    clock.advance(99);
    expect(await hit("k", policy)).toMatchObject({ allowed: false, retryAfterMs: 1 });
    clock.advance(1);
    expect(await hit("k", policy)).toMatchObject({ allowed: true });
  });

  it("allows a burst, then refills at limit/windowMs", async () => {
    const policy: Policy = { algorithm: "gcra", limit: 10, windowMs: 1000, burst: 5 };
    const { hit, clock } = setup(0);
    for (let i = 4; i >= 0; i--) {
      expect(await hit("k", policy)).toMatchObject({ allowed: true, remaining: i });
    }
    expect(await hit("k", policy)).toMatchObject({ allowed: false, retryAfterMs: 100 });
    clock.advance(100);
    expect((await hit("k", policy)).allowed).toBe(true);
    expect((await hit("k", policy)).allowed).toBe(false);
    clock.advance(250); // 2.5 units refilled
    expect((await hit("k", policy)).allowed).toBe(true);
    expect((await hit("k", policy)).allowed).toBe(true);
    expect((await hit("k", policy)).allowed).toBe(false);
  });

  it("defaults burst to the limit", async () => {
    const policy: Policy = { algorithm: "gcra", limit: 4, windowMs: 1000 };
    const { hit } = setup(0);
    for (let i = 0; i < 4; i++) expect((await hit("k", policy)).allowed).toBe(true);
    expect(await hit("k", policy)).toMatchObject({ allowed: false, retryAfterMs: 250 });
  });

  it("handles fractional emission intervals without drift", async () => {
    // 3 requests per 1000 ms: T = 333.33.. ms. After 3 steady-state requests exactly 1000 ms pass.
    const policy: Policy = { algorithm: "gcra", limit: 3, windowMs: 1000, burst: 1 };
    const { hit, clock } = setup(0);
    let admitted = 0;
    for (let t = 0; t < 30_000; t++) {
      clock.set(t);
      if ((await hit("k", policy)).allowed) admitted++;
    }
    expect(admitted).toBe(90);
  });

  it("denies a cost above the remaining capacity without consuming and gives exact retry", async () => {
    const policy: Policy = { algorithm: "gcra", limit: 10, windowMs: 1000, burst: 5 };
    const { hit, clock } = setup(0);
    await hit("k", policy, 3); // debt 3 units, 2 left
    const denied = await hit("k", policy, 4);
    expect(denied).toMatchObject({ allowed: false, remaining: 2, retryAfterMs: 200 });
    clock.advance(199);
    expect((await hit("k", policy, 4)).allowed).toBe(false);
    clock.advance(1);
    expect((await hit("k", policy, 4)).allowed).toBe(true);
  });

  it("never grants credit when the clock steps backwards", async () => {
    const policy: Policy = { algorithm: "gcra", limit: 10, windowMs: 1000, burst: 1 };
    const { hit, clock } = setup(5000);
    await hit("k", policy);
    clock.set(1000);
    expect(await hit("k", policy)).toMatchObject({ allowed: false });
  });
});
