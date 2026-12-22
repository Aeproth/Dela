interface RateBucket {
  timestamps: number[];
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface RateLimitRule {
  maxRequests: number;
  windowMs: number;
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, RateBucket>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {}

  public peek(key: string, now = Date.now()): RateLimitResult {
    const cutoff = now - this.windowMs;
    const bucket = this.buckets.get(key);
    if (!bucket) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);
    if (bucket.timestamps.length >= this.maxRequests) {
      const oldest = bucket.timestamps[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + this.windowMs - now) / 1000),
      );
      return { allowed: false, retryAfterSeconds };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  public record(key: string, now = Date.now()): void {
    const cutoff = now - this.windowMs;
    const bucket = this.buckets.get(key) ?? { timestamps: [] };
    bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);
    bucket.timestamps.push(now);
    this.buckets.set(key, bucket);

    // Opportunistic cleanup so memory stays bounded
    if (this.buckets.size > 10_000) {
      for (const [bucketKey, b] of this.buckets) {
        if (b.timestamps.every((ts) => ts <= cutoff)) {
          this.buckets.delete(bucketKey);
        }
      }
    }
  }

  public count(key: string, now = Date.now()): number {
    const cutoff = now - this.windowMs;
    const bucket = this.buckets.get(key);
    if (!bucket) return 0;
    bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);
    if (bucket.timestamps.length === 0) {
      this.buckets.delete(key);
      return 0;
    }
    return bucket.timestamps.length;
  }

  public reset(key: string): void {
    this.buckets.delete(key);
  }

  public check(key: string): RateLimitResult {
    const now = Date.now();
    const preview = this.peek(key, now);
    if (!preview.allowed) {
      return preview;
    }
    this.record(key, now);
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

/**
 * Evaluates multiple sliding-window rules (e.g. short burst + sustained window) atomically:
 * if any rule rejects, no slot is consumed in any other window.
 */
export class MultiWindowRateLimiter {
  private readonly limiters: SlidingWindowRateLimiter[];

  constructor(rules: RateLimitRule[]) {
    this.limiters = rules.map(
      (rule) => new SlidingWindowRateLimiter(rule.maxRequests, rule.windowMs),
    );
  }

  public check(key: string): RateLimitResult {
    const now = Date.now();
    let maxRetryAfter = 0;

    for (const limiter of this.limiters) {
      const res = limiter.peek(key, now);
      if (!res.allowed) {
        maxRetryAfter = Math.max(maxRetryAfter, res.retryAfterSeconds);
      }
    }

    if (maxRetryAfter > 0) {
      return { allowed: false, retryAfterSeconds: maxRetryAfter };
    }

    for (const limiter of this.limiters) {
      limiter.record(key, now);
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }
}
