// One limit for everything: 100 requests per minute per client address, smoothed by GCRA.
//   npx tsx examples/basic.ts            (MemoryStore)
//   REDIS_URL=redis://127.0.0.1:6379 npx tsx examples/basic.ts
import express from "express";
import { rateLimit } from "../src/index.js";
import { createStore, isMain } from "./shared.js";

export const app = express();

// Behind a load balancer, tell Express how many proxies to trust so req.ip is the real client.
// app.set("trust proxy", 1);

app.use(
  rateLimit({
    store: createStore(),
    policy: { algorithm: "gcra", limit: 100, windowMs: 60_000, burst: 20 },
  }),
);

app.get("/", (_req, res) => {
  res.json({ hello: "world" });
});

if (isMain(import.meta.url)) {
  app.listen(3000, () => {
    console.log("listening on http://localhost:3000");
  });
}
