import { describe, expect, it } from "vitest";
import { ceilDiv, floorDiv } from "../../src/algorithms/math.js";

describe("exact integer division", () => {
  it("matches BigInt for small and near-limit operands", () => {
    const cases: [number, number][] = [
      [0, 5],
      [7, 7],
      [8, 7],
      [6, 7],
      [2 ** 50 - 1, 3],
      [2 ** 52 - 1, 7],
      [2 ** 53 - 1, 7],
      [2 ** 53 - 1, 94906267],
      [2 ** 53 - 2, 2 ** 26 + 1],
      [123456789012345, 987654321],
    ];
    for (const [a, b] of cases) {
      const floor = BigInt(a) / BigInt(b);
      const ceil = (BigInt(a) + BigInt(b) - 1n) / BigInt(b);
      expect(BigInt(floorDiv(a, b))).toBe(floor);
      expect(BigInt(ceilDiv(a, b))).toBe(ceil);
    }
  });

  it("matches BigInt on a pseudo-random sweep", () => {
    let seed = 12345;
    const next = () => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed;
    };
    for (let i = 0; i < 20000; i++) {
      const a = next() * 2 ** 21 + (next() & 0x1fffff);
      const b = (next() % 100000) + 1;
      expect(BigInt(floorDiv(a, b))).toBe(BigInt(a) / BigInt(b));
    }
  });
});
