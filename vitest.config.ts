import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vitest/config";

// Mirrors tsup's `.lua` text loader so scripts import as strings in tests.
const luaAsText = (): Plugin => ({
  name: "lua-as-text",
  transform(_code, id) {
    if (!id.endsWith(".lua")) return null;
    return {
      code: `export default ${JSON.stringify(readFileSync(id, "utf8"))};`,
      map: null,
    };
  },
});

export default defineConfig({
  plugins: [luaAsText()],
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/index.ts", "src/types.ts", "src/**/*.d.ts"],
      reporter: ["text-summary", "text"],
      thresholds: { lines: 90, functions: 90, statements: 90, branches: 85 },
    },
  },
});
