import { Redis } from '@upstash/redis';
import { Decision, RateLimiter } from './types';

/**
 * DEMONSTRATION ONLY — not race-safe, used to prove why atomic Lua scripting is necessary.
 * Do not use in the actual gateway.
 */
export class NaiveTokenBucketRateLimiter implements RateLimiter {
  private readonly redis: Redis;
  private readonly raceDelayMs: number;

  constructor(redis: Redis, raceDelayMs: number = 10) {
    this.redis = redis;
    this.raceDelayMs = raceDelayMs;
  }

  async checkLimit(
    apiKeyId: string,
    endpoint: string,
    limit: number,
    windowMs: number,
    cost: number = 1,
    failOpen: boolean = true
  ): Promise<Decision> {
    const key = `ratelimit:${apiKeyId}:${endpoint}:tokens`;
    const now = Date.now();

    try {
      // This read and the writes below are intentionally separate Redis commands.
      // Concurrent gateway instances can observe the same state and all allow a request.
      const state = await this.redis.hmget<{
        tokens: number | string | null;
        last_refill_ts: number | string | null;
      }>(key, 'tokens', 'last_refill_ts');

      let tokens = this.toNumber(state?.tokens, limit);
      let lastRefillTs = this.toNumber(state?.last_refill_ts, now);

      const elapsed = now - lastRefillTs;
      if (elapsed > 0) {
        tokens = Math.min(limit, tokens + elapsed * (limit / windowMs));
        lastRefillTs = now;
      }

      const allowed = tokens >= cost;
      const retryAfterMs = allowed
        ? undefined
        : Math.ceil((cost - tokens) * (windowMs / limit));

      if (allowed) {
        tokens -= cost;
      }

      // Widens the otherwise timing-dependent read/write race for the demonstration.
      await this.pauseForRace();
      await this.redis.hmset(key, {
        tokens,
        last_refill_ts: lastRefillTs,
      });
      await this.redis.expire(key, Math.ceil((windowMs * 2) / 1000));

      return {
        allowed,
        tokensRemaining: Math.floor(tokens),
        tokensLimit: limit,
        retryAfterMs,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('Error running naive token bucket:', error);

      return {
        allowed: failOpen,
        tokensRemaining: 0,
        tokensLimit: limit,
        reason: `Redis error: ${message}`,
      };
    }
  }

  private toNumber(value: number | string | null | undefined, fallback: number): number {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }

    if (typeof value === 'string') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }

    return fallback;
  }

  private pauseForRace(): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, this.raceDelayMs);
    });
  }
}
