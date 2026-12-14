# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-14

First release.

### Added

- Four rate limiting algorithms: fixed window, sliding log, sliding window counter and GCRA, with
  identical semantics in `MemoryStore` and `RedisStore`.
- `RedisStore`: one atomic Lua script per decision, one key per call, server-side time via `TIME`,
  automatic key expiry, `EVALSHA` with `EVAL` fallback.
- `MemoryStore` with an injectable clock and an LRU key cap.
- `rateLimit()` Express middleware: custom key, cost and skip functions, `onLimited`, fail-open and
  fail-closed modes, store timeout, SHA-256 key hashing and a one-time `trust proxy` warning.
- Response headers following draft-ietf-httpapi-ratelimit-headers-11, legacy `X-RateLimit-*`
  headers, and `Retry-After`.
- ESM and CommonJS builds with type declarations.
- Unit, property, differential (Lua versus JavaScript), parity, expiry, clock-skew, concurrency,
  multi-process, middleware and package tests; CI with a Redis service on Node 22 and 24.
- Examples and a benchmark script.
