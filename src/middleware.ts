import type { NextFunction, Request, RequestHandler, Response } from "express";
import { StoreTimeoutError, ValidationError } from "./errors.js";
import { HEADER_MODES, rateLimitHeaders, retryAfterSeconds, type HeaderMode } from "./headers.js";
import { hashKey } from "./keys.js";
import type { LimitResult, Policy, Store } from "./types.js";
import { assertValidCost, assertValidKey, resolvePolicy } from "./validate.js";

type MaybePromise<T> = T | Promise<T>;

export interface Logger {
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

export interface RateLimitOptions {
  store: Store;
  policy: Policy;
  /** Identifies the caller. Default: `req.ip` (see the `trust proxy` note in the README). */
  key?: (req: Request) => MaybePromise<string>;
  /** Units consumed by this request. Default 1. */
  cost?: (req: Request) => MaybePromise<number>;
  /** Return true to bypass limiting for this request. */
  skip?: (req: Request) => MaybePromise<boolean>;
  /** Which rate limit headers to send. Default `"draft"`. */
  headers?: HeaderMode;
  /** Builds the response for a denied request. Default: 429 with a JSON error body. */
  onLimited?: (req: Request, res: Response, result: LimitResult) => void;
  /** What to do when the store errors or times out. Default `"open"`. */
  failMode?: "open" | "closed";
  /** Give up on the store after this many milliseconds. Default 200. */
  storeTimeoutMs?: number;
  /** Receives warnings and store errors. Default `console`. */
  logger?: Logger;
}

const isFunction = (v: unknown): boolean => typeof v === "function";

function validateOptions(options: RateLimitOptions): void {
  // Callers may be untyped JavaScript, so treat the input as untrusted.
  const o = options as unknown as Record<string, unknown> | null;
  if (typeof o !== "object" || o === null) {
    throw new ValidationError("rateLimit() requires an options object");
  }
  const store = o.store as Partial<Store> | undefined;
  if (typeof store?.consume !== "function") {
    throw new ValidationError("options.store must be a Store (an object with a consume() method)");
  }
  for (const name of ["key", "cost", "skip", "onLimited"]) {
    if (o[name] !== undefined && !isFunction(o[name])) {
      throw new ValidationError(`options.${name} must be a function`);
    }
  }
  if (o.headers !== undefined && !HEADER_MODES.includes(o.headers as HeaderMode)) {
    throw new ValidationError(`options.headers must be one of "draft", "legacy", "both" or false`);
  }
  if (o.failMode !== undefined && o.failMode !== "open" && o.failMode !== "closed") {
    throw new ValidationError(`options.failMode must be "open" or "closed"`);
  }
  const timeout = o.storeTimeoutMs;
  if (timeout !== undefined && (!Number.isSafeInteger(timeout) || (timeout as number) < 1)) {
    throw new ValidationError("options.storeTimeoutMs must be an integer >= 1");
  }
  const logger = o.logger as Partial<Logger> | undefined;
  if (logger !== undefined && (!isFunction(logger.warn) || !isFunction(logger.error))) {
    throw new ValidationError("options.logger must have warn() and error() methods");
  }
}

/** Rejects with a StoreTimeoutError if `work` takes longer than `ms`. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new StoreTimeoutError(`rate limit store did not respond within ${ms}ms`));
    }, ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        // The store's own failure is passed through unchanged (it is normally a StoreError).
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** Express middleware that rate limits requests using the given store and policy. */
export function rateLimit(options: RateLimitOptions): RequestHandler {
  validateOptions(options);
  const policy = resolvePolicy(options.policy);
  const {
    store,
    key: keyFn,
    cost: costFn,
    skip,
    headers = "draft",
    failMode = "open",
    storeTimeoutMs = 200,
    logger = console,
  } = options;
  const onLimited = options.onLimited ?? defaultOnLimited;
  let warnedAboutProxy = false;

  const resolveKey = async (req: Request): Promise<string> => {
    if (keyFn) return keyFn(req);
    if (!warnedAboutProxy && !req.app.get("trust proxy")) {
      warnedAboutProxy = true;
      logger.warn(
        "express-redis-ratelimit: keying on req.ip but the Express 'trust proxy' setting is unset. " +
          "Behind a load balancer or reverse proxy every client shares the proxy's address. " +
          "Set app.set('trust proxy', ...) or provide a custom `key` function.",
      );
    }
    return req.ip ?? req.socket.remoteAddress ?? "";
  };

  const handle = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (skip && (await skip(req))) {
      next();
      return;
    }
    const rawKey = await resolveKey(req);
    assertValidKey(rawKey);
    const cost = costFn ? await costFn(req) : 1;
    assertValidCost(cost, policy);

    let result: LimitResult;
    try {
      const call = store.consume(hashKey(rawKey), options.policy, cost);
      result = await withTimeout(call, storeTimeoutMs);
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      logger.error(
        `express-redis-ratelimit: store failed (${failMode === "open" ? "failing open" : "failing closed"})`,
        error,
      );
      if (failMode === "open") {
        next();
        return;
      }
      res.status(503).json({ error: { code: "rate_limit_unavailable" } });
      return;
    }

    res.locals.rateLimit = result;
    if (headers !== false) {
      for (const [name, value] of Object.entries(
        rateLimitHeaders(headers, policy, result, Date.now()),
      )) {
        res.setHeader(name, value);
      }
    }
    if (result.allowed) {
      next();
      return;
    }
    if (headers !== false) res.setHeader("Retry-After", String(retryAfterSeconds(result)));
    onLimited(req, res, result);
  };

  return (req, res, next) => {
    handle(req, res, next).catch(next);
  };
}

function defaultOnLimited(_req: Request, res: Response, result: LimitResult): void {
  res.status(429).json({
    error: { code: "rate_limited", retryAfterSeconds: retryAfterSeconds(result) },
  });
}
