import { pathToFileURL } from "node:url";
import { Redis } from "ioredis";
import { MemoryStore, RedisStore, type Store } from "../src/index.js";

/**
 * Uses Redis when REDIS_URL is set (so several copies of an example share one limit),
 * otherwise falls back to the in-memory store for a zero-setup run.
 */
export function createStore(): Store {
  const url = process.env.REDIS_URL;
  if (!url) {
    console.log("REDIS_URL not set: using MemoryStore (limits are per process)");
    return new MemoryStore();
  }
  return new RedisStore(new Redis(url, { maxRetriesPerRequest: 1 }), { prefix: "example:" });
}

/** True when the module is the entry point, so examples can be imported without listening. */
export function isMain(moduleUrl: string): boolean {
  const entry = process.argv[1];
  return entry !== undefined && moduleUrl === pathToFileURL(entry).href;
}
