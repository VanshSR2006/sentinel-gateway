import { Redis } from '@upstash/redis';
import {
  AnomalyDetectionResult,
  AnomalyDetector as AnomalyDetectorContract,
  AnomalyDetectorConfig,
  AnomalyFeatureName,
  AnomalyFeatures,
  AnomalyTrigger,
} from './types';

const DEFAULT_CONFIG: Required<AnomalyDetectorConfig> = {
  alpha: 0.2,
  zScoreThreshold: 3,
  minimumSamples: 5,
  requestRateStandardDeviationFloor: 1,
  errorRateStandardDeviationFloor: 0.1,
  eventLimit: 100,
  eventTtlMs: 86_400_000,
};

/**
 * Explainable per-client anomaly detector. A single Lua EVAL evaluates the
 * pre-update EWMA baseline, updates it, and records a compact anomaly event.
 */
export class EwmaAnomalyDetector implements AnomalyDetectorContract {
  private readonly redis: Redis;
  private readonly config: Required<AnomalyDetectorConfig>;

  constructor(redis: Redis, config: AnomalyDetectorConfig = {}) {
    this.redis = redis;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  async detectAnomaly(
    apiKeyId: string,
    features: AnomalyFeatures
  ): Promise<AnomalyDetectionResult> {
    const now = features.timestamp ?? Date.now();
    const errorRate = features.errorRate;
    const requestRate = features.requestRate;

    if (!Number.isFinite(now) || !Number.isFinite(errorRate) || errorRate < 0 || errorRate > 1
      || (requestRate !== undefined && (!Number.isFinite(requestRate) || requestRate < 0))) {
      return this.fallback('timestamp, errorRate, and requestRate must be finite valid values.');
    }

    const statsKey = `anomaly:${apiKeyId}:stats`;
    const eventsKey = `anomaly:${apiKeyId}:events`;
    const requestRateArgument = requestRate === undefined ? -1 : requestRate;
    const luaScript = `
      local statsKey = KEYS[1]
      local eventsKey = KEYS[2]
      local now = tonumber(ARGV[1])
      local suppliedRequestRate = tonumber(ARGV[2])
      local errorRate = tonumber(ARGV[3])
      local alpha = tonumber(ARGV[4])
      local threshold = tonumber(ARGV[5])
      local minimumSamples = tonumber(ARGV[6])
      local rateStdFloor = tonumber(ARGV[7])
      local errorStdFloor = tonumber(ARGV[8])
      local eventLimit = tonumber(ARGV[9])
      local eventTtlMs = tonumber(ARGV[10])

      local state = redis.call('HMGET', statsKey,
        'request_rate_mean', 'request_rate_variance',
        'error_rate_mean', 'error_rate_variance',
        'last_request_ts', 'sample_count')
      local rateMean = tonumber(state[1]) or 0
      local rateVariance = tonumber(state[2]) or 0
      local errorMean = tonumber(state[3]) or 0
      local errorVariance = tonumber(state[4]) or 0
      local lastRequestTs = tonumber(state[5])
      local sampleCount = tonumber(state[6]) or 0

      local requestRate = suppliedRequestRate
      if requestRate < 0 then
        if lastRequestTs then
          local intervalMs = now - lastRequestTs
          if intervalMs <= 0 then intervalMs = 1 end
          requestRate = 1000 / intervalMs
        else
          requestRate = 0
        end
      end

      local triggers = {}
      if sampleCount >= minimumSamples then
        local rateStd = math.max(math.sqrt(math.max(rateVariance, 0)), rateStdFloor)
        local rateZ = (requestRate - rateMean) / rateStd
        if math.abs(rateZ) > threshold then
          table.insert(triggers, {'request_rate', requestRate, rateMean, rateZ})
        end

        local errorStd = math.max(math.sqrt(math.max(errorVariance, 0)), errorStdFloor)
        local errorZ = (errorRate - errorMean) / errorStd
        if math.abs(errorZ) > threshold then
          table.insert(triggers, {'error_rate', errorRate, errorMean, errorZ})
        end
      end

      if sampleCount == 0 then
        rateMean = requestRate
        rateVariance = 0
        errorMean = errorRate
        errorVariance = 0
      else
        local rateDelta = requestRate - rateMean
        rateMean = rateMean + (alpha * rateDelta)
        rateVariance = (1 - alpha) * (rateVariance + (alpha * rateDelta * rateDelta))
        local errorDelta = errorRate - errorMean
        errorMean = errorMean + (alpha * errorDelta)
        errorVariance = (1 - alpha) * (errorVariance + (alpha * errorDelta * errorDelta))
      end

      local nextSampleCount = sampleCount + 1
      redis.call('HMSET', statsKey,
        'request_rate_mean', rateMean,
        'request_rate_variance', rateVariance,
        'error_rate_mean', errorMean,
        'error_rate_variance', errorVariance,
        'last_request_ts', now,
        'sample_count', nextSampleCount)

      if #triggers > 0 then
        redis.call('LPUSH', eventsKey, cjson.encode({timestamp = now, triggers = triggers}))
        redis.call('LTRIM', eventsKey, 0, eventLimit - 1)
        redis.call('PEXPIRE', eventsKey, eventTtlMs)
      end

      local result = {requestRate, errorRate, nextSampleCount, #triggers}
      for _, trigger in ipairs(triggers) do
        table.insert(result, trigger[1])
        table.insert(result, trigger[2])
        table.insert(result, trigger[3])
        table.insert(result, trigger[4])
      end
      return result
    `;

    try {
      const response = await this.redis.eval<unknown[], [
        number, number, number, number, number, number, number, number, number, number
      ]>(luaScript, [statsKey, eventsKey], [
        now,
        requestRateArgument,
        errorRate,
        this.config.alpha,
        this.config.zScoreThreshold,
        this.config.minimumSamples,
        this.config.requestRateStandardDeviationFloor,
        this.config.errorRateStandardDeviationFloor,
        this.config.eventLimit,
        this.config.eventTtlMs,
      ]);
      return this.fromEvalResponse(response);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('Error running anomaly-detection Lua script:', error);
      return this.fallback(`Redis error: ${message}`);
    }
  }

  private fromEvalResponse(response: unknown[]): AnomalyDetectionResult {
    const requestRate = this.asNumber(response[0], 0);
    const errorRate = this.asNumber(response[1], 0);
    const sampleCount = this.asNumber(response[2], 0);
    const triggerCount = this.asNumber(response[3], 0);
    const triggers: AnomalyTrigger[] = [];

    for (let index = 0; index < triggerCount; index += 1) {
      const offset = 4 + index * 4;
      const feature = response[offset] === 'error_rate' ? 'error_rate' : 'request_rate';
      const value = this.asNumber(response[offset + 1], 0);
      const baseline = this.asNumber(response[offset + 2], 0);
      const zScore = this.asNumber(response[offset + 3], 0);
      triggers.push({ feature, value, baseline, zScore, description: this.describe(feature, value, baseline, zScore) });
    }

    return { flagged: triggers.length > 0, requestRate, errorRate, sampleCount, triggers };
  }

  private describe(feature: AnomalyFeatureName, value: number, baseline: number, zScore: number): string {
    const label = feature === 'request_rate' ? 'request_rate' : 'error_rate';
    const suffix = feature === 'request_rate' ? '/s' : '';
    return `${label}: ${value.toFixed(2)}${suffix} vs baseline ${baseline.toFixed(2)}${suffix}, z=${zScore.toFixed(2)}`;
  }

  private asNumber(value: unknown, fallback: number): number {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return fallback;
  }

  private fallback(reason: string): AnomalyDetectionResult {
    return { flagged: false, requestRate: 0, errorRate: 0, sampleCount: 0, triggers: [], reason };
  }
}
