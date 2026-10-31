import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as scripts from "../../src/lua/scripts.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "lua");

describe("embedded Lua scripts", () => {
  it.each([
    ["fixedWindowScript", "fixed_window.lua"],
    ["slidingLogScript", "sliding_log.lua"],
    ["slidingWindowScript", "sliding_window.lua"],
    ["gcraScript", "gcra.lua"],
  ] as const)("%s matches %s (run `npm run gen:lua` if this fails)", (name, file) => {
    expect(scripts[name]).toBe(readFileSync(join(dir, file), "utf8"));
  });

  it("every script reads time from Redis and nothing else", () => {
    for (const source of Object.values(scripts)) {
      expect(source).toContain("redis.call('TIME')");
      expect(source).not.toMatch(/os\.time|os\.clock/);
    }
  });
});
