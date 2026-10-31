# Specification

This document defines the behaviour that `MemoryStore` and `RedisStore` must share. The pure
functions in `src/algorithms/` and the Lua scripts in `src/lua/` implement it twice; the parity
tests keep the two aligned.

## 1. Model

- Time is an integer number of milliseconds. `MemoryStore` reads an injectable clock; the Lua scripts
  read `redis.call('TIME')`, so client clocks never matter.
- A **policy** is `{ algorithm, limit, windowMs, burst? }`. `limit` and `windowMs` are integers
  > = 1 and `limit * windowMs <= 2^50`, which keeps every intermediate product an exactly
  > representable integer in a double (Lua numbers are doubles too).
- A request has an integer **cost** in `1..limit`. For GCRA the upper bound is `burst`.
- `consume(key, policy, cost)` either admits the request and consumes `cost` units, or denies it and
  changes **nothing**. A request whose cost exceeds the remaining capacity is denied; it never
  consumes partial capacity.
- Every call returns `{ allowed, limit, remaining, resetMs, retryAfterMs }`:
  - `remaining`: integer units still available after this call (never negative).
  - `resetMs`: milliseconds until the key is fully replenished and holds no state (0 when idle).
  - `retryAfterMs`: 0 when allowed; otherwise the exact (rounded up) milliseconds until a request
    of the same cost would be admitted, assuming no other requests arrive.
- Idle keys disappear: every script sets an expiry no earlier than the moment the state stops
  influencing decisions.

## 2. Algorithms

Let `W = windowMs`, `L = limit`, `now` = current time in ms.

### 2.1 Fixed window

State: window index `w` and count `c`. Window `i` covers `[i*W, (i+1)*W)`.

- Current index `i = floor(now / W)`. If the stored `w != i`, the count is 0.
- Allow iff `c + cost <= L`; then `c += cost`. `remaining = L - c`.
- `resetMs = (i+1)*W - now`. `retryAfterMs` (denied) = `(i+1)*W - now`.
- Expiry: `PEXPIRE` to the window end (set when the window starts).
- Known property: up to `2L` requests can be admitted across a window boundary. This is tested.

### 2.2 Sliding log

State: a multiset of admission timestamps, one entry per unit of cost.

- Entries with `ts <= now - W` are discarded. Count `n` = remaining entries.
- Allow iff `n + cost <= L`; then `cost` entries with `ts = now` are added.
- `remaining = L - n'`. `resetMs = max(ts) + W - now` (0 if empty).
- Denied: `need = n + cost - L`; `retryAfterMs = ts_need + W - now` where `ts_need` is the `need`-th
  oldest timestamp.
- Exact; memory is O(L) per key.
- Redis encoding: sorted set, score = ts, member = `"<ts>:<k>"`, where `k` is bumped until
  `ZADD NX` inserts, so entries from the same millisecond never collide.

### 2.3 Sliding window counter

State: window index `w`, current count `c`, previous count `p`.

- Normalise to the current index `i = floor(now / W)`: if `w == i` use `(p, c)`; if `w == i-1` use
  `(c, 0)`; otherwise `(0, 0)`. Let `e = now - i*W` (elapsed in window).
- Estimated usage is `p * (W - e) / W + c`. All comparisons are done multiplied by `W` so only
  integers are involved: allow iff `p*(W-e) + (c+cost)*W <= L*W`.
- On allow `c += cost`. `remaining = floor((L*W - p*(W-e)) / W) - c` (floored, so it errs low).
- `resetMs`: if `c > 0`, `(i+1)*W - now + W`; else if `p > 0`, `(i+1)*W - now`; else 0.
- Denied `retryAfterMs`: if `L - c - cost >= 0` (the current window can still make room), let
  `m = floor((L-c-cost) * W / p)`, `eReq = W - m`, and the answer is `i*W + eReq - now`. Otherwise
  the earliest admission is in the next window where the previous count is `c`: `m2 = floor((L-cost) * W / c)`,
  and the answer is `(i+1)*W - now + (W - m2)`.
- Approximate: it assumes the previous window's requests were spread uniformly. Constant memory
  (one hash with three fields).

### 2.4 GCRA

The generic cell rate algorithm in its "debt" form. The emission interval is `T = W / L` ms. Rather
than store a fractional theoretical arrival time, the debt is stored in **ticks** of `1/L` ms, so
all arithmetic stays in exact integers:

- Debt `D` ticks at stored time `t0`. At `now`, `D(now) = max(0, D - L * max(0, now - t0))`.
- A request of cost `c` adds `c * W` ticks. Capacity is `B * W` ticks where `B = burst` (default `L`).
- Allow iff `D(now) + cost*W <= B*W`; then store `(D(now) + cost*W, now)`.
- `remaining = floor((B*W - D') / W)` where `D'` is the debt after this call (the current debt when
  denied).
- `resetMs = ceil(D' / L)`.
- Denied `retryAfterMs = ceil((D + cost*W - B*W) / L)`: the exact time for the debt to drain enough.
- Sustained rate is `L` per `W` ms; `burst` caps what an idle client can send at once. Constant
  memory (hash with two fields). If the clock steps backwards, no decay is applied for that call.
- Expiry: `PEXPIRE` to `max(1, ceil(D' / L))`; an expired key is equivalent to zero debt.

## 3. Redis scripts

- Registered with `ioredis.defineCommand`, which uses `EVALSHA` and falls back to `EVAL` on
  `NOSCRIPT`.
- Each script receives exactly one key (`KEYS[1]`), so it is Redis Cluster compatible by
  construction. Cluster itself is not covered by tests.
- Arguments are numbers as strings: `limit, windowMs, cost, burst`.
- Return value: `{ allowed (0|1), remaining, resetMs, retryAfterMs }`, all integers.
- Requires Redis >= 5 (script effects replication, `TIME` before writes). Tested on 7.4.

## 4. Middleware semantics

- Keys are hashed (SHA-256, first 32 hex characters) before they reach the store, so raw IPs and
  user IDs never become Redis key names. The store prefix is not hashed.
- A store error or a timeout (`storeTimeoutMs`) is handled by `failMode`:
  `open` (default) logs and calls `next()`; `closed` responds `503`.
- After a timeout the underlying store call may still complete and consume capacity. This is
  inherent to client-side timeouts and is documented.

### 4.1 Response headers

The draft is **draft-ietf-httpapi-ratelimit-headers-11** ("RateLimit header fields for HTTP",
23 May 2026, Internet-Draft, work in progress). Both fields are Structured Field Lists (RFC 9651) of
String items with parameters:

```
RateLimit-Policy: "default";q=100;w=60
RateLimit: "default";r=42;t=17
```

- `RateLimit-Policy`: `q` = quota (`limit`), `w` = window in whole seconds (`ceil(windowMs/1000)`).
- `RateLimit`: `r` = remaining quota, `t` = seconds until the quota is replenished
  (`ceil(resetMs/1000)`, a delta, not a timestamp).
- If a response carries both `RateLimit` and `Retry-After`, `Retry-After` takes precedence.
- Legacy mode: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (Unix seconds).
- `Retry-After` (delta seconds, rounded up, minimum 1) is sent on every `429` unless `headers` is
  `false`.

## 5. Decisions

Ambiguities in the brief, resolved conservatively:

1. **Fixed window state is a hash, not `key:{windowIndex}`.** The window index depends on Redis
   `TIME`, which a script cannot use to build a key name it was not given (declared keys must be known
   up front for Cluster). A hash `{w, c}` keeps one key per call. Storing `w` also avoids carrying a
   count into the next window if a key outlives its window by a millisecond.
2. **GCRA `burst` defaults to `limit`**, and must be in `1..limit`. `cost` for GCRA must be `<= burst`
   because a larger cost could never be admitted.
3. **Sliding log stores one entry per unit of cost.** Memory is O(limit) regardless of cost, and
   counting uses `ZCARD`.
4. **`cost > limit` throws a `ValidationError`** instead of returning a permanent denial.
5. **Fail-closed responds with `503`**, not `429`, because the client did nothing wrong.
6. **`headers: false` suppresses `Retry-After` too**, so a custom `onLimited` fully owns the response.
7. **Trust-proxy warning** is emitted once per middleware instance, on the first request that uses
   the default key (it cannot be known at construction because the app is not yet known).
8. **Parity tests** use windows long enough that real elapsed time cannot change a decision; time
   dependent fields are asserted within tolerances.
