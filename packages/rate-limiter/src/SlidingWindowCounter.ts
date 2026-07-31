import { Redis } from '@upstash/redis';
import { Decision, RateLimiter } from './types';

/**
 * Sliding Window Counter Rate Limiter
 *
 * Algorithm: Divides time into fixed windows. To approximate the count for the
 * current sliding window, it weights the previous window's count by how much of
 * it still overlaps with the current window, then adds the current window's count.
 *
 * Effective count = (previous_count × overlap_ratio) + current_count
 *
 * Tradeoff vs. Sliding Window Log:
 *   - Memory:  O(1) — only 3 fields in a hash, regardless of request volume.
 *   - Accuracy: Slightly approximate at window boundaries due to weighted interpolation
 *               (assumes previous-window traffic was spread evenly). Maximum error is
 *               bounded to ≈ (limit / window) × 1 window-width at the boundary, which
 *               in practice is small and acceptable for most production use cases.
 *
 * Redis key: ratelimit:{apiKeyId}:{endpoint}:counter (Hash)
 * Fields: current, previous, window_start
 */
export class SlidingWindowCounterRateLimiter implements RateLimiter {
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
    const key = `ratelimit:${apiKeyId}:${endpoint}:counter`;
    const now = Date.now();

    const luaScript = `
      local key = KEYS[1]
      local limit = tonumber(ARGV[1])
      local windowMs = tonumber(ARGV[2])
      local cost = tonumber(ARGV[3])
      local now = tonumber(ARGV[4])

      local state = redis.call('HMGET', key, 'current', 'previous', 'window_start')
      local current = tonumber(state[1]) or 0
      local previous = tonumber(state[2]) or 0
      local window_start = tonumber(state[3]) or now

      local elapsed = now - window_start

      if elapsed >= windowMs then
          -- We have moved past the current window.
          if elapsed >= (windowMs * 2) then
              -- More than 2 windows have elapsed; the previous window is no longer
              -- relevant so we start fresh.
              previous = 0
          else
              -- The current window becomes the previous one, reset current.
              previous = current
          end
          current = 0
          window_start = now
      end

      -- Weighted interpolation: fraction of the window that has NOT elapsed yet
      -- tells us what fraction of the previous window still overlaps the sliding window.
      local overlap = (windowMs - elapsed) / windowMs
      if overlap < 0 then overlap = 0 end
      if overlap > 1 then overlap = 1 end

      -- Approximate count for the sliding window
      local effective_count = (previous * overlap) + current

      local allowed = false
      if effective_count + cost <= limit then
          allowed = true
          current = current + cost
          redis.call('HMSET', key,
              'current', current,
              'previous', previous,
              'window_start', window_start)
      end

      local ttl = math.ceil((windowMs * 2) / 1000)
      redis.call('EXPIRE', key, ttl)

      local remaining = limit - math.floor(effective_count + (allowed and cost or 0))
      if remaining < 0 then remaining = 0 end

      local retry_after_ms = 0
      if not allowed then
          -- Estimate how long until enough of the previous window slides out
          -- to accommodate 'cost' tokens.
          local excess = effective_count + cost - limit
          -- Each ms that passes reduces the previous-window contribution by
          -- previous / windowMs.  Solve for t: excess = (previous * (overlap - t/windowMs))
          if previous > 0 then
              retry_after_ms = math.ceil((excess / previous) * windowMs)
          else
              retry_after_ms = windowMs
          end
          if retry_after_ms > windowMs then
              retry_after_ms = windowMs
          end
      end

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
      console.error('Error running Sliding Window Counter Lua script:', error);
      // In case of Redis connection failure, we fall back to fail-open (allowing
      // the request) by default so rate limiter downtime doesn't disrupt public
      // traffic. High-security endpoints can choose fail-closed by passing
      // failOpen = false.
      return {
        allowed: failOpen,
        tokensRemaining: 0,
        tokensLimit: limit,
        reason: `Redis error: ${error.message}`,
      };
    }
  }
}
