export interface IpRateLimiterOptions {
  readonly limit: number;
  readonly windowMs: number;
  readonly maxKeys?: number;
  readonly now?: () => number;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export interface IpRateLimiter {
  take(key: string): RateLimitResult;
  readonly size: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

const defaultMaxKeys = 10_000;

function assertPositiveInt(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid rate limiter ${name}.`);
  }
}

export function createIpRateLimiter(options: IpRateLimiterOptions): IpRateLimiter {
  const { limit, windowMs } = options;
  const maxKeys = options.maxKeys ?? defaultMaxKeys;
  const now = options.now ?? Date.now;
  assertPositiveInt(limit, 'limit');
  assertPositiveInt(windowMs, 'windowMs');
  assertPositiveInt(maxKeys, 'maxKeys');

  const buckets = new Map<string, Bucket>();

  const isExpired = (bucket: Bucket, currentTime: number): boolean =>
    currentTime >= bucket.resetAt || currentTime < bucket.resetAt - windowMs;

  const pruneExpired = (currentTime: number): void => {
    for (const [key, bucket] of buckets) {
      if (isExpired(bucket, currentTime)) {
        buckets.delete(key);
      }
    }
  };

  return {
    take(key: string): RateLimitResult {
      const currentTime = now();
      const existing = buckets.get(key);
      if (existing !== undefined) {
        buckets.delete(key);
        if (isExpired(existing, currentTime)) {
          buckets.set(key, { count: 1, resetAt: currentTime + windowMs });
          return { allowed: true, retryAfterSeconds: 0 };
        }
        buckets.set(key, existing);
        if (existing.count >= limit) {
          const remainingMs = Math.max(1, existing.resetAt - currentTime);
          return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
        }
        existing.count += 1;
        return { allowed: true, retryAfterSeconds: 0 };
      }
      if (buckets.size >= maxKeys) {
        pruneExpired(currentTime);
        if (buckets.size >= maxKeys) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) {
            buckets.delete(oldest);
          }
        }
      }
      buckets.set(key, { count: 1, resetAt: currentTime + windowMs });
      return { allowed: true, retryAfterSeconds: 0 };
    },
    get size(): number {
      return buckets.size;
    },
  };
}
