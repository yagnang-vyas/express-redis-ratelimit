import { describe, expect, it } from "vitest";
import { MemoryStore, ValidationError } from "../../src/index.js";
import type { Policy } from "../../src/index.js";
import { fakeClock } from "../helpers/clock.js";

const fixed: Policy = { algorithm: "fixed-window", limit: 2, windowMs: 1000 };

describe("MemoryStore", () => {
  it("keeps keys independent", async () => {
    const store = new MemoryStore({ clock: fakeClock(0) });
    await store.consume("a", fixed, 2);
    expect((await store.consume("a", fixed, 1)).allowed).toBe(false);
    expect((await store.consume("b", fixed, 1)).allowed).toBe(true);
  });

  it("keeps algorithms independent for the same key", async () => {
    const store = new MemoryStore({ clock: fakeClock(0) });
    await store.consume("a", fixed, 2);
    const gcra: Policy = { algorithm: "gcra", limit: 2, windowMs: 1000 };
    expect((await store.consume("a", gcra, 1)).allowed).toBe(true);
  });

  it("reset forgets state for every algorithm", async () => {
    const store = new MemoryStore({ clock: fakeClock(0) });
    const log: Policy = { algorithm: "sliding-log", limit: 1, windowMs: 1000 };
    await store.consume("a", fixed, 2);
    await store.consume("a", log, 1);
    expect(store.size).toBe(2);
    await store.reset("a");
    expect(store.size).toBe(0);
    expect((await store.consume("a", fixed, 2)).allowed).toBe(true);
    expect((await store.consume("a", log, 1)).allowed).toBe(true);
  });

  it("evicts the least recently used key beyond maxKeys", async () => {
    const store = new MemoryStore({ clock: fakeClock(0), maxKeys: 2 });
    await store.consume("a", fixed, 2);
    await store.consume("b", fixed, 2);
    await store.consume("a", fixed, 1); // touch a (denied) so b is now the oldest
    await store.consume("c", fixed, 2); // evicts b
    expect(store.size).toBe(2);
    expect((await store.consume("b", fixed, 1)).remaining).toBe(1); // b was forgotten
    expect((await store.consume("a", fixed, 1)).allowed).toBe(true); // a was evicted by b's insert
  });

  it("drops expired state on access", async () => {
    const clock = fakeClock(0);
    const store = new MemoryStore({ clock });
    const log: Policy = { algorithm: "sliding-log", limit: 3, windowMs: 100 };
    await store.consume("a", log, 3);
    clock.advance(100);
    expect(await store.consume("a", log, 3)).toMatchObject({ allowed: true, remaining: 0 });
  });

  it("denials do not extend the key's lifetime", async () => {
    const clock = fakeClock(0);
    const store = new MemoryStore({ clock, maxKeys: 5 });
    await store.consume("a", fixed, 2);
    clock.advance(900);
    await store.consume("a", fixed, 1);
    clock.set(1000);
    expect(await store.consume("a", fixed, 1)).toMatchObject({ allowed: true, remaining: 1 });
  });

  it("rejects invalid input with a ValidationError", async () => {
    const store = new MemoryStore({ clock: fakeClock(0) });
    await expect(store.consume("", fixed, 1)).rejects.toBeInstanceOf(ValidationError);
    await expect(store.consume("a", fixed, 0)).rejects.toBeInstanceOf(ValidationError);
    await expect(store.consume("a", fixed, 3)).rejects.toBeInstanceOf(ValidationError);
    await expect(store.consume("a", { ...fixed, limit: 0 }, 1)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(store.reset("")).rejects.toBeInstanceOf(ValidationError);
  });

  it("validates its options and defaults to Date.now", async () => {
    expect(() => new MemoryStore({ maxKeys: 0 })).toThrow(TypeError);
    expect(() => new MemoryStore({ maxKeys: 1.5 })).toThrow(/maxKeys/);
    expect(() => new MemoryStore({ clock: 5 as unknown as () => number })).toThrow(/clock/);
    const store = new MemoryStore();
    expect((await store.consume("a", fixed, 1)).allowed).toBe(true);
  });
});
