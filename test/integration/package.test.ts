import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const run = (args: string[]): string =>
  execFileSync(process.execPath, args, { cwd: root, encoding: "utf8" }).trim();

describe("built package", () => {
  beforeAll(() => {
    if (!existsSync(join(root, "dist", "index.cjs"))) {
      execFileSync("npm", ["run", "build"], { cwd: root, stdio: "ignore" });
    }
  }, 120_000);

  const expected = [
    "MemoryStore",
    "RedisStore",
    "StoreError",
    "StoreTimeoutError",
    "ValidationError",
  ];

  it("loads via require()", () => {
    const out = run([
      "-e",
      "const m=require('express-redis-ratelimit');console.log(Object.keys(m).sort().join(','))",
    ]);
    for (const name of expected) expect(out.split(",")).toContain(name);
  });

  it("loads via import()", () => {
    const out = run([
      "--input-type=module",
      "-e",
      "import * as m from 'express-redis-ratelimit';console.log(Object.keys(m).sort().join(','))",
    ]);
    for (const name of expected) expect(out.split(",")).toContain(name);
  });
});
