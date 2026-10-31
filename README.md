# express-redis-ratelimit

Distributed rate limiting for Node.js and Express. Four algorithms, each implemented twice with identical semantics: as an atomic Redis Lua script and as an in-memory store for tests, development and single-instance apps.

The point of this library is to make the algorithms explicit and well tested: every Redis decision is one Lua script touching one key, "now" comes from the Redis server clock, and the test suite fires hundreds of concurrent requests from several clients and processes at a limit and asserts that **exactly** the limit is admitted.

- Four algorithms: fixed window, sliding log, sliding window counter, GCRA.
- Atomic: one `EVALSHA` per decision (with automatic `EVAL` fallback); no read-modify-write races.
- Immune to client clock skew: time is read inside Redis with `TIME`.
- `MemoryStore` with the same semantics and an injectable clock.
- Express middleware: custom keys, request costs, skip rules, IETF `RateLimit` headers (plus legacy `X-RateLimit-*`), custom 429 responses, fail-open or fail-closed.
- TypeScript types, ESM and CommonJS builds, no runtime dependencies (`express` and `ioredis` are peers).

> **Already happy with a mature library?** [`express-rate-limit`](https://github.com/express-rate-limit/express-rate-limit) (with `rate-limit-redis`) and [`rate-limiter-flexible`](https://github.com/animir/node-rate-limiter-flexible) are widely used and battle tested. This project exists to show the algorithms and their concurrency guarantees plainly. Use whichever fits; see [Prior art](#prior-art).

## Why distributed limiting needs atomicity

A limiter that runs `GET`, compares, then `SET` is correct on one instance and wrong on two. Concurrent requests all read the same count before any of them writes it back:

```mermaid
sequenceDiagram
    participant A as Instance A
    participant B as Instance B
    participant R as Redis
    Note over R: count = 49, limit = 50
    A->>R: GET count
    R-->>A: 49
    B->>R: GET count
    R-->>B: 49
    A->>R: SET count 50
    B->>R: SET count 50
    Note over A,B: both admitted: 51 requests went through a limit of 50
```

Here the whole decision runs inside one Lua script, which Redis executes without interleaving any other command:

```mermaid
sequenceDiagram
    participant A as Instance A
    participant B as Instance B
    participant R as Redis
    A->>R: EVALSHA script (check + increment)
    B->>R: EVALSHA script (check + increment)
    Note over R: scripts run one at a time
    R-->>A: allowed (50 of 50)
    R-->>B: denied
```

A second, quieter bug: using each application server's clock for window math means a server whose clock is off by a minute lets or blocks traffic it should not. The scripts call `redis.call('TIME')`, so all instances agree on "now".

## Install

The package is not published to npm. Install it from a clone:

```sh
git clone https://github.com/yagnang-vyas/express-redis-ratelimit.git
cd express-redis-ratelimit
npm ci
npm run build
npm pack            # creates express-redis-ratelimit-0.1.0.tgz
# then, in your application:
npm install /path/to/express-redis-ratelimit-0.1.0.tgz ioredis express
```

Requirements: Node.js 22 or newer, Express 5, ioredis 6, and Redis 5 or newer for `RedisStore` (developed against 7.0, CI runs 7.4). TypeScript users also need `@types/express`, because the middleware's types refer to Express's `Request` and `Response`.

## Quick start

```ts
import express from "express";
import { Redis } from "ioredis";
import { rateLimit, RedisStore } from "express-redis-ratelimit";

const redis = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: 1 });
const app = express();
app.set("trust proxy", 1); // if you run behind one reverse proxy / load balancer

app.use(
  rateLimit({
    store: new RedisStore(redis, { prefix: "rl:" }),
    policy: { algorithm: "gcra", limit: 100, windowMs: 60_000, burst: 20 },
    key: (req) => req.get("x-user-id") ?? req.ip ?? "unknown",
  }),
);

app.get("/", (_req, res) => res.send("ok"));
app.listen(3000);
```

For a single process (or tests), swap the store:

```ts
import { MemoryStore } from "express-redis-ratelimit";
rateLimit({
  store: new MemoryStore(),
  policy: { algorithm: "fixed-window", limit: 5, windowMs: 1000 },
});
```

More in [`examples/`](examples): `basic.ts`, `per-user.ts`, `cost-weighted.ts` (run with `npx tsx examples/basic.ts`; set `REDIS_URL` to use Redis).

## Choosing an algorithm

Let `L` be the limit and `W` the window.

| Algorithm        | Accuracy                                                       | Memory per key                       | Burst behaviour                                                         | Best for                                                     |
| ---------------- | -------------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------- | ------------------------------------------------------------ |
| `fixed-window`   | Exact within an aligned window; up to **2L** across a boundary | One small hash                       | Allows `L` at the end of a window and `L` more at the start of the next | Cheap quotas where a boundary burst is acceptable            |
| `sliding-log`    | Exact: never more than `L` in any `W`                          | **O(L)**: one entry per unit of cost | Never exceeds `L` per `W`; no smoothing                                 | Low limits where exactness matters (logins, password resets) |
| `sliding-window` | Approximate: assumes the previous window was evenly spread     | One small hash (3 fields)            | Smooths the boundary spike; can differ from exact by a fraction of `L`  | General API limits with big `L`                              |
| `gcra`           | Exact for its own model (sustained rate `L/W` plus `burst`)    | One small hash (2 fields)            | Configurable `burst`; refills continuously; exact `retryAfterMs`        | Smooth traffic shaping and precise `Retry-After`             |

Details and the exact formulas live in [SPEC.md](SPEC.md). Notes worth knowing:

- **Fixed window** is cheapest and simplest, and the 2x boundary burst is real; the test suite demonstrates it.
- **Sliding log** stores one sorted-set entry per unit of cost, so memory and per-call work grow with the limit. Do not use it for a limit of a million.
- **Sliding window counter** is approximate by design. Its `remaining` is rounded down.
- **GCRA** with `burst` less than `limit` shapes traffic; with the default `burst = limit` it behaves like a token bucket of capacity `limit` refilling at `limit / windowMs`, so a client that was idle can send `limit` requests at once and then about `limit` more over the next window.

Costs: a request has an integer `cost` of at least 1. A request whose cost exceeds what is left is denied and **consumes nothing**. A cost above the limit (above `burst` for GCRA) can never succeed, so it throws a `ValidationError` instead.

## Configuration reference

### `rateLimit(options)`

| Option           | Type                                     | Default    | Description                                                                  |
| ---------------- | ---------------------------------------- | ---------- | ---------------------------------------------------------------------------- |
| `store`          | `Store`                                  | required   | `RedisStore`, `MemoryStore` or your own implementation of `Store`.           |
| `policy`         | `Policy`                                 | required   | See below.                                                                   |
| `key`            | `(req) => string \| Promise<string>`     | `req.ip`   | Who is being limited. Hashed before it reaches the store.                    |
| `cost`           | `(req) => number \| Promise<number>`     | `1`        | Units consumed by this request.                                              |
| `skip`           | `(req) => boolean \| Promise<boolean>`   | never skip | Return `true` to bypass limiting (health checks, admins).                    |
| `headers`        | `"draft" \| "legacy" \| "both" \| false` | `"draft"`  | Which response headers to send. `false` sends none, including `Retry-After`. |
| `onLimited`      | `(req, res, result) => void`             | 429 JSON   | Builds the response for a denied request.                                    |
| `failMode`       | `"open" \| "closed"`                     | `"open"`   | Behaviour when the store errors or times out.                                |
| `storeTimeoutMs` | integer >= 1                             | `200`      | Give up on the store after this long.                                        |
| `logger`         | `{ warn(msg), error(msg, err?) }`        | `console`  | Receives the trust-proxy warning and store errors.                           |

Invalid options throw a `ValidationError` (a `TypeError`) when `rateLimit()` is called. The decision for each request is also available as `res.locals.rateLimit` (`{ allowed, limit, remaining, resetMs, retryAfterMs }`).

The default denied response is `429` with `{"error":{"code":"rate_limited","retryAfterSeconds":N}}`.

### `Policy`

| Field       | Description                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| `algorithm` | `"fixed-window" \| "sliding-log" \| "sliding-window" \| "gcra"`                                         |
| `limit`     | Integer >= 1. Units admitted per window (the sustained rate for GCRA is `limit / windowMs`).            |
| `windowMs`  | Integer >= 1. `limit * windowMs` must not exceed 2^50 so all arithmetic stays exact.                    |
| `burst`     | GCRA only. Integer from 1 to `limit`, default `limit`: the most that can be admitted at once when idle. |

### Stores

```ts
new RedisStore(redis /* ioredis Redis or Cluster */, { prefix: "rl:" });
new MemoryStore({ clock: Date.now, maxKeys: 10_000 });
```

`MemoryStore` keeps at most `maxKeys` keys, evicting the least recently used. Expired keys are dropped when touched or evicted; it starts no timers. Both stores implement:

```ts
interface Store {
  consume(key: string, policy: Policy, cost: number): Promise<LimitResult>;
  reset(key: string): Promise<void>;
}
```

`RedisStore` keys look like `<prefix><algorithm>:<key>`. Each algorithm has its own namespace so a key never mixes state shapes. Idle keys expire on their own: every script sets a TTL covering exactly as long as the state can influence a decision.

## Response headers

Default (`headers: "draft"`) follows **[draft-ietf-httpapi-ratelimit-headers-11](https://www.ietf.org/archive/id/draft-ietf-httpapi-ratelimit-headers-11.txt)** ("RateLimit header fields for HTTP", 23 May 2026). This is an Internet-Draft, a work in progress that may change; the library will track newer drafts in later releases. Both fields are Structured Field Lists of String items:

```
RateLimit-Policy: "default";q=100;w=60
RateLimit: "default";r=42;t=17
```

- `q`: quota (the policy `limit`); `w`: window in whole seconds (rounded up, at least 1).
- `r`: remaining quota; `t`: seconds until the quota is replenished (a delta, rounded up).
- On a `429`, `Retry-After` (delta-seconds, rounded up, at least 1) is also sent. Per the draft, `Retry-After` takes precedence when both are present.

`headers: "legacy"` sends `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (Unix time in seconds when the quota is fully replenished). `"both"` sends both sets.

For GCRA with a `burst` below `limit`, `r` is the remaining burst allowance; `q` stays the policy limit.

## `trust proxy` and choosing a key

The default key is `req.ip`. Behind a load balancer or reverse proxy, `req.ip` is the proxy's address unless Express is told how many proxies to trust, which means **every client shares one bucket**. Set it for your topology:

```ts
app.set("trust proxy", 1); // one proxy hop in front of the app
```

Do not set `trust proxy` to `true` on an app that is reachable directly: clients could then spoof `X-Forwarded-For` and pick their own key. If the default key is used and `trust proxy` is unset, the middleware logs a warning once (on the first request, since the app is not known earlier).

For authenticated APIs prefer a user or API key identifier. Note that a single IPv6 user commonly controls an entire `/64`, so keying on the raw IPv6 address is easy to evade; derive your own key (for example the `/64` prefix) if that matters to you.

## Fail-open vs fail-closed

When the store throws or does not answer within `storeTimeoutMs`:

- **`failMode: "open"`** (default): the error is logged and the request proceeds. Your API stays up during a Redis outage, but **limits are not enforced** until Redis returns.
- **`failMode: "closed"`**: the middleware responds `503` with `{"error":{"code":"rate_limit_unavailable"}}`. Abuse protection holds, but a Redis outage becomes an API outage.

Choose open for general APIs, closed for endpoints where unthrottled traffic is dangerous (login, SMS, payments). Configure ioredis so a dead connection fails promptly (for example `maxRetriesPerRequest: 1`, or `enableOfflineQueue: false`); `storeTimeoutMs` bounds the wait either way.

A timeout does not cancel the Redis command. If the command was already sent, it may still be counted after the request was let through or rejected.

## Key privacy

The middleware passes the SHA-256 digest (first 32 hex characters) of your key to the store, so raw IP addresses and user IDs never become Redis key names, appear in `MONITOR`, or show in key listings. The prefix is not hashed. A hash is not encryption: someone who can enumerate candidate values (all IPv4 addresses, say) can still test them. Treat the Redis instance as sensitive.

## Redis Cluster

Each call touches exactly one key (the sliding window uses a single hash with several fields), so the scripts are cluster-compatible by design and `RedisStore` accepts an ioredis `Cluster` client. Cluster mode is **not covered by the test suite**; verify it in your environment.

## Running the benchmark yourself

```sh
npm run bench                                       # MemoryStore only
REDIS_URL=redis://127.0.0.1:6379 npm run bench      # also RedisStore
CONCURRENCY=64 DURATION_MS=5000 KEYS=10000 npm run bench
```

Results depend on your hardware, Redis version, network latency and load, so this README publishes none. Run it where you intend to deploy, and compare algorithms on the same machine rather than numbers across machines.

## Development

```sh
docker compose up -d --wait        # Redis 7.4 on 127.0.0.1:6379 (or use any local Redis)
export REDIS_URL=redis://127.0.0.1:6379
npm ci
npm run check                      # typecheck, lint, build, tests with coverage, publint, attw
```

Without `REDIS_URL`, the Redis tests are skipped. CI sets `RATELIMIT_REQUIRE_REDIS=1`, which turns a missing `REDIS_URL` into a failure. The suite includes:

- unit tests for every algorithm with a fake clock, plus randomised property tests (a denial changes nothing; `retryAfterMs` is exact: denied one millisecond earlier, admitted at the stated time);
- a differential test running the real Lua scripts against the JavaScript algorithms under a controlled clock;
- parity, expiry and clock-skew tests against real Redis;
- concurrency tests: 4 clients fire 400 concurrent requests at a limit of 50, 20 times per algorithm, and exactly 50 must be admitted; the same with 4 separate Node.js processes;
- Express middleware tests with supertest, including unreachable and slow Redis;
- package tests importing the built package through `import` and `require`, `publint` and `@arethetypeswrong/cli`.

See [SPEC.md](SPEC.md) for the specification, the design decisions, and per-algorithm complexity, and [AGENTS.md](AGENTS.md) for contributor notes.

## Limitations

- **Fixed window** can admit up to 2x the limit across a boundary. **Sliding window** is an approximation. **Sliding log** uses memory proportional to the limit.
- `limit * windowMs` is capped at 2^50, and costs are integers.
- Changing a key's policy (limit, window or burst) while its state exists is not migrated: the old state is interpreted under the new numbers until it expires, which can briefly admit too much or too little. Use a new `prefix` (or `reset`) when you change a policy.
- Redis replication is asynchronous. After a failover, counters that had not replicated are lost, so a limit can be briefly exceeded. The scripts do not wait for replicas.
- Time comes from the Redis primary. If the primary's clock jumps, windows jump with it; GCRA never grants credit for a clock that steps backwards.
- `MemoryStore` is per process and forgets everything on restart.
- Tested with Express 5 and ioredis 6 only. Redis Cluster and Redis Sentinel are untested.
- Failing open means no limiting during a Redis outage (see above).

## Prior art

- [`express-rate-limit`](https://github.com/express-rate-limit/express-rate-limit) with [`rate-limit-redis`](https://github.com/express-rate-limit/rate-limit-redis): the de facto Express limiter.
- [`rate-limiter-flexible`](https://github.com/animir/node-rate-limiter-flexible): many stores and strategies, battle tested.
- Algorithm background: the generic cell rate algorithm (ITU-T I.371 / ATM Forum), and the sliding window counter approach popularised by Cloudflare's rate limiting write-ups.

If you need a feature-rich, long-supported library today, use one of those.

## Roadmap

- Fastify and Koa adapters.
- Tracking newer revisions of the IETF RateLimit headers draft as it moves toward an RFC.
- Verified Redis Cluster and Sentinel coverage in CI.
- Optional multi-quota policies (for example per-minute and per-day together).

## License

MIT. See [LICENSE](LICENSE).
