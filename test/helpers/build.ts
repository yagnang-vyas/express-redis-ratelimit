import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Builds `dist/` once if it is missing, so tests that exercise the real package can run alone. */
export function ensureBuilt(): void {
  if (!existsSync(join(root, "dist", "index.cjs")) || !existsSync(join(root, "dist", "index.js"))) {
    execFileSync("npm", ["run", "build"], { cwd: root, stdio: "ignore" });
  }
}
