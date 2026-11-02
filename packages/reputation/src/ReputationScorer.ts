import { Redis } from '@upstash/redis';
import { Outcome, ReputationScore, ReputationTracker } from './types';

const EWMA_ALPHA = 0.2;
const TIMING_STANDARD_DEVIATION_CAP_MS = 1_000;

/**
 * Tracks explainable client-behaviour components in a single Redis hash per API key.
 * Every mutation is one Lua EVAL so concurrent gateway instances cannot lose an update.
 */
export class ReputationScorer implements ReputationTracker {
  private readonly redis: Redis;

  constructor(redis: Redis) {
    this.redis = redis;
  }

  async recordOutcome(
    apiKeyId: string,
    endpoint: string,
    outcome: Outcome
  ): Promise<ReputationScore> {
    const now = outcome.timestamp ?? Date.now();
    const statusCode = outcome.statusCode;

    if (!Number.isFinite(now) || !Number.isInteger(statusCode)) {
      return this.fallback(now, 'Outcome timestamp and statusCode must be finite numbers.');
    }

    const key = `reputation:${apiKeyId}`;
    const recentEndpointsKey = `${key}:recent_endpoints`;
    const isError = statusCode >= 400 && statusCode <= 599 ? 1 : 0;
    const luaScript = `
      local key = KEYS[1]
      local recentEndpointsKey = KEYS[2]
      local isError = tonumber(ARGV[1])
      local now = tonumber(ARGV[2])
      local endpoint = ARGV[3]
      local alpha = tonumber(ARGV[4])
      local timingCap = tonumber(ARGV[5])

      local state = redis.call('HMGET', key,
        'score', 'error_rate', 'timing_variance', 'sequence_score', 'updated_at',
        'last_request_ts', 'timing_mean', 'update_count')

      local errorRate = tonumber(state[2]) or 0
      local timingVariance = tonumber(state[3]) or 0
      local sequenceScore = tonumber(state[4]) or 1
      local lastRequestTs = tonumber(state[6])
      local timingMean = tonumber(state[7])
      local updateCount = tonumber(state[8]) or 0

      if updateCount == 0 then
        errorRate = isError
      else
        errorRate = ((1 - alpha) * errorRate) + (alpha * isError)
      end

      redis.call('LPUSH', recentEndpointsKey, endpoint)
      redis.call('LTRIM', recentEndpointsKey, 0, 4)
      local recentEndpoints = redis.call('LRANGE', recentEndpointsKey, 0, -1)
      local uniqueEndpoints = {}
      local uniqueCount = 0
      for _, recentEndpoint in ipairs(recentEndpoints) do
        if not uniqueEndpoints[recentEndpoint] then
          uniqueEndpoints[recentEndpoint] = true
          uniqueCount = uniqueCount + 1
        end
      end
      sequenceScore = uniqueCount / #recentEndpoints

      if lastRequestTs then
        local interval = now - lastRequestTs
        if interval < 0 then interval = 0 end
        if updateCount == 1 then
          timingMean = interval
          timingVariance = 0
        else
          local delta = interval - timingMean
          timingMean = timingMean + (alpha * delta)
          timingVariance = (1 - alpha) * (timingVariance + (alpha * delta * delta))
        end
      end

      local timingScore = 1.0
      if updateCount > 2 then
        timingScore = math.min(1, math.sqrt(timingVariance) / timingCap)
      end
      local score = 100 * (
        (0.5 * (1 - errorRate)) +
        (0.25 * timingScore) +
        (0.25 * sequenceScore)
      )
      if score < 0 then score = 0 end
      if score > 100 then score = 100 end

      updateCount = updateCount + 1
      redis.call('HMSET', key,
        'score', score,
        'error_rate', errorRate,
        'timing_variance', timingVariance,
        'sequence_score', sequenceScore,
        'updated_at', now,
        'last_request_ts', now,
        'timing_mean', timingMean or 0,
        'update_count', updateCount)

      return {score, errorRate, timingVariance, sequenceScore, now, updateCount}
    `;

    try {
      const response = await this.redis.eval<unknown[], [number, number, string, number, number]>(
        luaScript,
        [key, recentEndpointsKey],
        [isError, now, endpoint, EWMA_ALPHA, TIMING_STANDARD_DEVIATION_CAP_MS]
      );

      return this.fromEvalResponse(response, now);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('Error running reputation Lua script:', error);
      return this.fallback(now, `Redis error: ${message}`);
    }
  }

  async getReputationScore(apiKeyId: string): Promise<ReputationScore> {
    const now = Date.now();

    try {
      const state = await this.redis.hgetall<Record<string, unknown>>(`reputation:${apiKeyId}`);
      if (!state) {
        return this.fallback(now);
      }

      return {
        overall: this.asNumber(state.score, 100),
        errorRate: this.asNumber(state.error_rate, 0),
        timingVariance: this.asNumber(state.timing_variance, 0),
        sequenceScore: this.asNumber(state.sequence_score, 1),
        updatedAt: this.asNumber(state.updated_at, now),
        updateCount: this.asNumber(state.update_count, 0),
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('Error reading reputation score:', error);
      return this.fallback(now, `Redis error: ${message}`);
    }
  }

  private fromEvalResponse(response: unknown[], fallbackTimestamp: number): ReputationScore {
    return {
      overall: this.asNumber(response[0], 100),
      errorRate: this.asNumber(response[1], 0),
      timingVariance: this.asNumber(response[2], 0),
      sequenceScore: this.asNumber(response[3], 1),
      updatedAt: this.asNumber(response[4], fallbackTimestamp),
      updateCount: this.asNumber(response[5], 0),
    };
  }

  private asNumber(value: unknown, fallback: number): number {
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

  private fallback(updatedAt: number, reason?: string): ReputationScore {
    return {
      overall: 100,
      errorRate: 0,
      timingVariance: 0,
      sequenceScore: 1,
      updatedAt,
      updateCount: 0,
      reason,
    };
  }
}
