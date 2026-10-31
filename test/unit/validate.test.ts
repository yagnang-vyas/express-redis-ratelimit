import { describe, expect, it } from "vitest";
import { StoreError, StoreTimeoutError, ValidationError } from "../../src/index.js";
import { assertValidCost, assertValidKey, resolvePolicy } from "../../src/validate.js";
import type { Policy } from "../../src/types.js";

const base: Policy = { algorithm: "fixed-window", limit: 10, windowMs: 1000 };

describe("resolvePolicy", () => {
  it("fills burst with limit", () => {
    expect(resolvePolicy({ algorithm: "gcra", limit: 10, windowMs: 1000 }).burst).toBe(10);
    expect(resolvePolicy({ algorithm: "gcra", limit: 10, windowMs: 1000, burst: 3 }).burst).toBe(3);
  });

  it.each([
    [{ ...base, algorithm: "nope" }, /algorithm/],
    [{ ...base, limit: 0 }, /limit/],
    [{ ...base, limit: 1.5 }, /limit/],
    [{ ...base, limit: Number.NaN }, /limit/],
    [{ ...base, windowMs: 0 }, /windowMs/],
    [{ ...base, windowMs: -5 }, /windowMs/],
    [{ ...base, windowMs: Infinity }, /windowMs/],
    [{ ...base, limit: 2 ** 30, windowMs: 2 ** 30 }, /2\^50/],
    [{ ...base, burst: 2 }, /only supported by the gcra/],
    [{ algorithm: "gcra", limit: 10, windowMs: 1000, burst: 11 }, /burst/],
    [{ algorithm: "gcra", limit: 10, windowMs: 1000, burst: 0 }, /burst/],
    [null, /object/],
  ])("rejects %j", (policy, message) => {
    expect(() => resolvePolicy(policy as unknown as Policy)).toThrow(ValidationError);
    expect(() => resolvePolicy(policy as unknown as Policy)).toThrow(message);
  });
});

describe("assertValidCost", () => {
  const fixed = resolvePolicy(base);
  const gcra = resolvePolicy({ algorithm: "gcra", limit: 10, windowMs: 1000, burst: 4 });

  it("accepts integers within the limit", () => {
    expect(() => {
      assertValidCost(1, fixed);
    }).not.toThrow();
    expect(() => {
      assertValidCost(10, fixed);
    }).not.toThrow();
    expect(() => {
      assertValidCost(4, gcra);
    }).not.toThrow();
  });

  it.each([0, -1, 1.5, Number.NaN, "1", null, undefined, 11])("rejects %j", (cost) => {
    expect(() => {
      assertValidCost(cost, fixed);
    }).toThrow(ValidationError);
  });

  it("rejects a cost above the burst for gcra", () => {
    expect(() => {
      assertValidCost(5, gcra);
    }).toThrow(/maximum admissible cost \(4\)/);
  });
});

describe("assertValidKey", () => {
  it("requires a non-empty string", () => {
    expect(() => {
      assertValidKey("a");
    }).not.toThrow();
    expect(() => {
      assertValidKey("");
    }).toThrow(ValidationError);
    expect(() => {
      assertValidKey(5);
    }).toThrow(ValidationError);
  });
});

describe("errors", () => {
  it("has a useful hierarchy", () => {
    expect(new ValidationError("x")).toBeInstanceOf(TypeError);
    expect(new StoreTimeoutError("x")).toBeInstanceOf(StoreError);
    expect(new StoreTimeoutError("x").name).toBe("StoreTimeoutError");
    expect(new StoreError("x").name).toBe("StoreError");
  });
});
