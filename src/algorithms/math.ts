/**
 * Integer division helpers for non-negative integers below 2^53.
 *
 * `Math.floor(a / b)` and `Math.ceil(a / b)` are exact in that range: a quotient that is not an
 * integer sits at least `1/b` from the nearest integer `k`, while half a double ulp at `k` is
 * `k * 2^-53`, and `k * b <= a < 2^53` means the gap always exceeds the rounding error. The Lua
 * scripts rely on the same argument. The policy bound `limit * windowMs <= 2^50` keeps every
 * dividend far below 2^53.
 */
export const floorDiv = (a: number, b: number): number => Math.floor(a / b);

export const ceilDiv = (a: number, b: number): number => Math.ceil(a / b);
