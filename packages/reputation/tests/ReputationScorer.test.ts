import { Redis } from '@upstash/redis';
import { ReputationScorer } from '../src/ReputationScorer';
import { ReputationScore } from '../src/types';

type EvalArguments = [number, number, string, number, number];
type ReputationState = Record<string, number | string>;

function createRedisMock(): {
  redis: Redis;
  evalMock: jest.Mock<Promise<unknown[]>, [string, string[], EvalArguments]>;
  state: ReputationState;
  recentEndpoints: string[];
} {
  const state: ReputationState = {};
  const recentEndpoints: string[] = [];
  const evalMock = jest.fn<Promise<unknown[]>, [string, string[], EvalArguments]>(
    async (_script, _keys, [isError, now, endpoint, alpha, timingCap]) => {
      const updateCount = Number(state.update_count ?? 0);
      let errorRate = Number(state.error_rate ?? 0);
      let timingVariance = Number(state.timing_variance ?? 0);
      let timingMean = Number(state.timing_mean ?? 0);
      const lastRequestTs = state.last_request_ts === undefined
        ? undefined
        : Number(state.last_request_ts);

      if (updateCount === 0) {
        errorRate = isError;
      } else {
        errorRate = ((1 - alpha) * errorRate) + (alpha * isError);
      }

      recentEndpoints.unshift(endpoint);
      recentEndpoints.splice(5);
      const sequenceScore = new Set(recentEndpoints).size / recentEndpoints.length;

      if (lastRequestTs !== undefined) {
        const interval = Math.max(0, now - lastRequestTs);
        if (timingMean === 0 && updateCount === 1) {
          timingMean = interval;
          timingVariance = 0;
        } else {
          const delta = interval - timingMean;
          timingMean += alpha * delta;
          timingVariance = (1 - alpha) * (timingVariance + (alpha * delta * delta));
        }
      }

      let timingScore = 1.0;
      if (updateCount > 2) {
        timingScore = Math.min(1, Math.sqrt(timingVariance) / timingCap);
      }
      const overall = 100 * (
        (0.5 * (1 - errorRate)) + (0.25 * timingScore) + (0.25 * sequenceScore)
      );
      const nextCount = updateCount + 1;

      Object.assign(state, {
        score: overall,
        error_rate: errorRate,
        timing_variance: timingVariance,
        sequence_score: sequenceScore,
        updated_at: now,
        last_request_ts: now,
        timing_mean: timingMean,
        update_count: nextCount,
      });

      return [overall, errorRate, timingVariance, sequenceScore, now, nextCount];
    }
  );
  const hgetallMock = jest.fn(async () => state);
  const redis = {
    eval: evalMock,
    hgetall: hgetallMock,
  } as unknown as Redis;

  return { redis, evalMock, state, recentEndpoints };
}

describe('ReputationScorer', () => {
  test('updates the rolling error-rate EWMA for a sequence of outcomes', async () => {
    const { redis } = createRedisMock();
    const scorer = new ReputationScorer(redis);

    await scorer.recordOutcome('key-1', '/search', { statusCode: 200, timestamp: 1_000 });
    await scorer.recordOutcome('key-1', '/search', { statusCode: 500, timestamp: 2_000 });
    const result = await scorer.recordOutcome('key-1', '/search', { statusCode: 400, timestamp: 3_000 });

    // α = 0.2: 0 -> 0.2 -> (0.8 * 0.2) + (0.2 * 1) = 0.36
    expect(result.errorRate).toBeCloseTo(0.36);
    expect(result.updateCount).toBe(3);
  });

  test('updates inter-request timing variance with an O(1)-memory EWMA', async () => {
    const { redis } = createRedisMock();
    const scorer = new ReputationScorer(redis);

    await scorer.recordOutcome('key-2', '/search', { statusCode: 200, timestamp: 0 });
    await scorer.recordOutcome('key-2', '/search', { statusCode: 200, timestamp: 1_000 });
    const result = await scorer.recordOutcome('key-2', '/search', { statusCode: 200, timestamp: 3_000 });

    // Mean starts at 1000ms. For a 2000ms sample, EWMA variance is
    // (1 - 0.2) * (0 + 0.2 * 1000²) = 160000ms².
    expect(result.timingVariance).toBeCloseTo(160_000);
  });

  test('uses one EVAL per concurrent update without losing either update', async () => {
    const { redis, evalMock, state } = createRedisMock();
    const scorer = new ReputationScorer(redis);

    const [first, second] = await Promise.all([
      scorer.recordOutcome('key-3', '/search', { statusCode: 200, timestamp: 1_000 }),
      scorer.recordOutcome('key-3', '/search', { statusCode: 500, timestamp: 1_100 }),
    ]);

    expect(evalMock).toHaveBeenCalledTimes(2);
    expect(evalMock.mock.calls[0][1]).toHaveLength(2);
    expect(evalMock.mock.calls[0][0]).toContain("redis.call('HMGET'");
    expect(evalMock.mock.calls[0][0]).toContain("redis.call('HMSET'");
    expect(evalMock.mock.calls[0][0]).toContain("redis.call('LPUSH'");
    expect(evalMock.mock.calls[0][0]).toContain("redis.call('LTRIM'");
    expect(first.updateCount).toBe(1);
    expect(second.updateCount).toBe(2);
    expect(state.update_count).toBe(2);
  });

  test('treats an alternating endpoint loop as low diversity', async () => {
    const { redis, recentEndpoints } = createRedisMock();
    const scorer = new ReputationScorer(redis);
    const endpoints = ['/a', '/b', '/a', '/b', '/a', '/b'];
    let result: ReputationScore | undefined;

    for (let index = 0; index < endpoints.length; index += 1) {
      result = await scorer.recordOutcome('key-4', endpoints[index], {
        statusCode: 200,
        timestamp: 1_000 + index * 100,
      });
    }

    expect(recentEndpoints).toEqual(['/b', '/a', '/b', '/a', '/b']);
    expect(result?.sequenceScore).toBeCloseTo(0.4);
    expect(result?.sequenceScore).toBeLessThan(0.5);
  });
});
