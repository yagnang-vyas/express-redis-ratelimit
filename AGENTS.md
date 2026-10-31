# Working on express-redis-ratelimit

Correctness under concurrency is the product. Read `SPEC.md` before changing any algorithm: the
JavaScript implementations in `src/algorithms/` and the Lua scripts in `src/lua/` must stay
semantically identical, and the parity tests enforce that.

## Commands

| Command                       | What it does                                                            |
| ----------------------------- | ----------------------------------------------------------------------- |
| `npm run check`               | typecheck, lint, build, test (with coverage), publint, attw             |
| `npm test`                    | all tests; integration and concurrency tests need `REDIS_URL`           |
| `npm run build`               | tsup: ESM + CJS + declarations into `dist/` (the Lua files are inlined) |
| `npm run bench`               | benchmark script; numbers are hardware dependent and are not published  |
| `docker compose up -d --wait` | local Redis 7.4 bound to 127.0.0.1:6379                                 |

Run tests against Redis with `REDIS_URL=redis://127.0.0.1:6379 npm test`. Without `REDIS_URL`
the Redis tests are skipped; with `RATELIMIT_REQUIRE_REDIS=1` (set in CI) a missing `REDIS_URL` is a
failure instead.

## Rules

- Never weaken, skip or loosen a concurrency assertion or a coverage threshold to get green.
- Every Redis script touches exactly one key and takes "now" from `redis.call('TIME')`.
- A denied request must never consume capacity.
- Use only synthetic keys in tests, fixtures and examples.
- No runtime dependencies. `express` and `ioredis` are peer dependencies and are only imported as
  types.
- No performance numbers in the README.
- Conventional Commits.

## Layout

```
src/algorithms/   pure math shared by MemoryStore and documented in SPEC.md
src/lua/          the same algorithms as atomic Redis scripts (edit the .lua files, then
                  `npm run gen:lua`; scripts.ts is generated and checked in CI)
src/stores/       MemoryStore, RedisStore
src/middleware.ts Express adapter; headers.ts and keys.ts support it
test/unit         MemoryStore with a fake clock
test/integration  RedisStore, parity, expiry, clock skew, middleware, package
test/concurrency  multi-client races against real Redis
```
