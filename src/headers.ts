import type { LimitResult, Policy } from "./types.js";

/**
 * `draft`: IETF `RateLimit` and `RateLimit-Policy` (draft-ietf-httpapi-ratelimit-headers-11).
 * `legacy`: `X-RateLimit-*`. `both`: the two sets. `false`: no rate limit headers at all.
 */
export type HeaderMode = "draft" | "legacy" | "both" | false;

export const HEADER_MODES: readonly HeaderMode[] = ["draft", "legacy", "both", false];

/** Name of the quota policy item in the structured field values. */
const POLICY_NAME = "default";

const seconds = (ms: number): number => Math.ceil(ms / 1000);

export function rateLimitHeaders(
  mode: HeaderMode,
  policy: Pick<Policy, "limit" | "windowMs">,
  result: LimitResult,
  nowMs: number,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (mode === "draft" || mode === "both") {
    // Structured Field Lists of String items (RFC 9651); `w` and `t` are whole seconds.
    headers["RateLimit-Policy"] =
      `"${POLICY_NAME}";q=${policy.limit};w=${Math.max(1, seconds(policy.windowMs))}`;
    headers["RateLimit"] = `"${POLICY_NAME}";r=${result.remaining};t=${seconds(result.resetMs)}`;
  }
  if (mode === "legacy" || mode === "both") {
    headers["X-RateLimit-Limit"] = String(policy.limit);
    headers["X-RateLimit-Remaining"] = String(result.remaining);
    // Unix timestamp (seconds) at which the quota is fully replenished.
    headers["X-RateLimit-Reset"] = String(seconds(nowMs + result.resetMs));
  }
  return headers;
}

/** `Retry-After` in delta-seconds, rounded up, at least 1. */
export function retryAfterSeconds(result: LimitResult): number {
  return Math.max(1, seconds(result.retryAfterMs));
}
