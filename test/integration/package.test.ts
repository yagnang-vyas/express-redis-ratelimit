import { execFileSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { ensureBuilt, root } from "../helpers/build.js";

const run = (args: string[]): string =>
  execFileSync(process.execPath, args, { cwd: root, encoding: "utf8" }).trim();

describe("built package", () => {
  beforeAll(() => {
    ensureBuilt();
  }, 120_000);

  const expected = [
    "MemoryStore",
    "RedisStore",
    "StoreError",
    "StoreTimeoutError",
    "ValidationError",
    "rateLimit",
  ];

  it("loads via require()", () => {
    const out = run([
      "-e",
      "const m=require('@yagnang-vyas/express-redis-ratelimit');console.log(Object.keys(m).sort().join(','))",
    ]);
    for (const name of expected) expect(out.split(",")).toContain(name);
  });

  it("loads via import()", () => {
    const out = run([
      "--input-type=module",
      "-e",
      "import * as m from '@yagnang-vyas/express-redis-ratelimit';console.log(Object.keys(m).sort().join(','))",
    ]);
    for (const name of expected) expect(out.split(",")).toContain(name);
  });
});
