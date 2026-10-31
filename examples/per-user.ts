// Limit by authenticated user, fall back to the client address, and exempt health checks.
//   npx tsx examples/per-user.ts
import express from "express";
import { rateLimit } from "../src/index.js";
import { createStore, isMain } from "./shared.js";

export const app = express();
app.set("trust proxy", 1);

app.use(
  rateLimit({
    store: createStore(),
    policy: { algorithm: "sliding-window", limit: 60, windowMs: 60_000 },
    // A real app would read the user from its session or token middleware.
    key: (req) => req.get("x-user-id") ?? req.ip ?? "unknown",
    skip: (req) => req.path === "/healthz",
    headers: "both",
    // Reject politely when the limiter's store is down instead of letting traffic through.
    failMode: "closed",
  }),
);

app.get("/healthz", (_req, res) => {
  res.send("ok");
});
app.get("/me", (req, res) => {
  res.json({ user: req.get("x-user-id") ?? "anonymous" });
});

if (isMain(import.meta.url)) {
  app.listen(3001, () => {
    console.log("listening on http://localhost:3001");
  });
}
