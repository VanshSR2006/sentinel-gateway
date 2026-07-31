import { Redis } from '@upstash/redis';
import { Decision, RateLimiter } from './types';

export class SlidingWindowLogRateLimiter implements RateLimiter {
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
    const key = `ratelimit:${apiKeyId}:${endpoint}:log`;
    const now = Date.now();
    const uniqueId = `${Math.random().toString(36).substring(2, 10)}`;

    const luaScript = `
      local key = KEYS[1]
      local limit = tonumber(ARGV[1])
      local windowMs = tonumber(ARGV[2])
      local cost = tonumber(ARGV[3])
      local now = tonumber(ARGV[4])
      local uniqueId = ARGV[5]
      local clearBefore = now - windowMs

      -- Remove expired logs older than the sliding window
      redis.call('ZREMRANGEBYSCORE', key, '-inf', clearBefore)

      -- Count remaining requests
      local currentCount = redis.call('ZCARD', key)

      local allowed = false
      if currentCount + cost <= limit then
          allowed = true
          for i = 1, cost do
              local member = tostring(now) .. ":" .. tostring(i) .. ":" .. uniqueId
              redis.call('ZADD', key, now, member)
          end
      end

      -- Set TTL on the sorted set to prevent memory leaks
      local ttl = math.ceil((windowMs * 2) / 1000)
      redis.call('EXPIRE', key, ttl)

      local remaining = limit - (currentCount + (allowed and cost or 0))
      if remaining < 0 then remaining = 0 end

      local retry_after_ms = 0
      if not allowed then
          if limit >= cost then
              local neededToSlideOut = currentCount + cost - limit
              local oldestEntries = redis.call('ZRANGE', key, 0, neededToSlideOut - 1, 'WITHSCORES')
              local index = neededToSlideOut * 2
              local targetScore = tonumber(oldestEntries[index])
              if targetScore then
                  retry_after_ms = math.ceil(targetScore + windowMs - now)
              else
                  retry_after_ms = windowMs
              end
          else
              retry_after_ms = -1
          end
      end

      local allowed_num = allowed and 1 or 0
      return {allowed_num, remaining, retry_after_ms}
    `;

    try {
      const response = await this.redis.eval<unknown[], [number, number, number, number, number]>(
        luaScript,
        [key],
        [limit, windowMs, cost, now, uniqueId]
      );

      const [allowedNum, remaining, retryAfterMs] = response;

      return {
        allowed: allowedNum === 1,
        tokensRemaining: remaining,
        tokensLimit: limit,
        retryAfterMs: allowedNum === 1 ? undefined : (retryAfterMs === -1 ? undefined : retryAfterMs),
      };
    } catch (error: any) {
      console.error('Error running Sliding Window Log Lua script:', error);
      return {
        allowed: failOpen,
        tokensRemaining: 0,
        tokensLimit: limit,
        reason: `Redis error: ${error.message}`,
      };
    }
  }
}
