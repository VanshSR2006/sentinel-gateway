import { Redis } from '@upstash/redis';
import { Decision, RateLimiter } from './types';

export class TokenBucketRateLimiter implements RateLimiter {
  private redis: Redis;

  constructor(redis: Redis) {
    this.redis = redis;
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

    const luaScript = `
      local key = KEYS[1]
      local limit = tonumber(ARGV[1])
      local windowMs = tonumber(ARGV[2])
      local cost = tonumber(ARGV[3])
      local now = tonumber(ARGV[4])

      local state = redis.call('HMGET', key, 'tokens', 'last_refill_ts')
      local tokens = tonumber(state[1])
      local last_refill_ts = tonumber(state[2])

      if not tokens or not last_refill_ts then
          tokens = limit
          last_refill_ts = now
      else
          local elapsed = now - last_refill_ts
          if elapsed > 0 then
              local refill = elapsed * (limit / windowMs)
              tokens = math.min(limit, tokens + refill)
              last_refill_ts = now
          end
      end

      local allowed = false
      local retry_after_ms = 0
      if tokens >= cost then
          tokens = tokens - cost
          allowed = true
      else
          retry_after_ms = math.ceil((cost - tokens) * (windowMs / limit))
      end

      redis.call('HMSET', key, 'tokens', tokens, 'last_refill_ts', last_refill_ts)
      local ttl = math.ceil((windowMs * 2) / 1000)
      redis.call('EXPIRE', key, ttl)

      local remaining = math.floor(tokens)
      local allowed_num = allowed and 1 or 0

      return {allowed_num, remaining, retry_after_ms}
    `;

    try {
      const response = await this.redis.eval<unknown[], [number, number, number, number]>(
        luaScript,
        [key],
        [limit, windowMs, cost, now]
      );

      const [allowedNum, remaining, retryAfterMs] = response;

      return {
        allowed: allowedNum === 1,
        tokensRemaining: remaining,
        tokensLimit: limit,
        retryAfterMs: allowedNum === 1 ? undefined : retryAfterMs,
      };
    } catch (error: any) {
      console.error('Error running Token Bucket Lua script:', error);
      // In case of Redis connection failure, we fall back to fail-open (allowing the request)
      // by default so rate limiter downtime doesn't disrupt public traffic.
      // High-security endpoints can choose fail-closed by passing failOpen = false.
      return {
        allowed: failOpen,
        tokensRemaining: 0,
        tokensLimit: limit,
        reason: `Redis error: ${error.message}`,
      };
    }
  }
}
