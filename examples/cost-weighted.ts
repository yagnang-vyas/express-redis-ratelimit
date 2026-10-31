// Expensive endpoints cost more of the same budget. A client may spend 100 units per minute:
// 100 cheap reads, or 20 searches, or any mix.
//   npx tsx examples/cost-weighted.ts
import express from "express";
import { rateLimit } from "../src/index.js";
import { createStore, isMain } from "./shared.js";

export const app = express();
app.set("trust proxy", 1);

app.use(
  rateLimit({
    store: createStore(),
    policy: { algorithm: "sliding-log", limit: 100, windowMs: 60_000 },
    cost: (req) => (req.path.startsWith("/search") ? 5 : 1),
    // Sliding log is exact: a denied search never consumes part of the budget.
    onLimited: (_req, res, result) => {
      res.status(429).json({
        error: "slow_down",
        retryInSeconds: Math.ceil(result.retryAfterMs / 1000),
        remaining: result.remaining,
      });
    },
  }),
);

app.get("/items", (_req, res) => {
  res.json([]);
});
app.get("/search", (_req, res) => {
  res.json({ results: [] });
});

if (isMain(import.meta.url)) {
  app.listen(3002, () => {
    console.log("listening on http://localhost:3002");
  });
}
