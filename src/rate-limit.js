import { AppError } from './errors.js';

/**
 * Token bucket: each client has up to `capacity` tokens, one request costs one
 * token, and tokens refill continuously. Allows short bursts, caps the average.
 */
export class TokenBucketLimiter {
  #buckets = new Map();

  constructor({ capacity, refillPerMinute, now = Date.now }) {
    this.capacity = capacity;
    this.refillPerMs = refillPerMinute / 60_000;
    this.now = now;
  }

  take(id) {
    const now = this.now();
    const bucket = this.#buckets.get(id) ?? { tokens: this.capacity, at: now };
    bucket.tokens = Math.min(this.capacity, bucket.tokens + (now - bucket.at) * this.refillPerMs);
    bucket.at = now;
    this.#buckets.set(id, bucket);

    const allowed = bucket.tokens >= 1;
    if (allowed) bucket.tokens -= 1;
    return {
      allowed,
      remaining: Math.floor(bucket.tokens),
      retryAfterSeconds: allowed ? 0 : Math.ceil((1 - bucket.tokens) / this.refillPerMs / 1000),
    };
  }

  /** A bucket idle long enough to be full again is the same as no bucket: drop it. */
  sweep() {
    const fullAfterMs = this.capacity / this.refillPerMs;
    for (const [id, bucket] of this.#buckets) {
      if (this.now() - bucket.at >= fullAfterMs) this.#buckets.delete(id);
    }
  }

  get size() {
    return this.#buckets.size;
  }
}

/** Runs before requireApiKey, so guessing API keys is limited too (by IP). */
export function rateLimit(limiter) {
  setInterval(() => limiter.sweep(), 60_000).unref();
  return (req, res, next) => {
    const result = limiter.take(req.clientId ? `client:${req.clientId}` : `ip:${req.ip}`);
    res.set('RateLimit-Limit', String(limiter.capacity));
    res.set('RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      res.set('Retry-After', String(result.retryAfterSeconds));
      throw new AppError(429, 'rate_limited', `Too many write requests. Retry in ${result.retryAfterSeconds}s`);
    }
    next();
  };
}
