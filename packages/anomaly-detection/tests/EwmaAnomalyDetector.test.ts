import { Redis } from '@upstash/redis';
import { EwmaAnomalyDetector } from '../src/AnomalyDetector';

type EvalArguments = [number, number, number, number, number, number, number, number, number, number];

interface DetectorState {
  requestRateMean: number;
  requestRateVariance: number;
  errorRateMean: number;
  errorRateVariance: number;
  sampleCount: number;
}

function createRedisMock(): { redis: Redis; evalMock: jest.Mock<Promise<unknown[]>, [string, string[], EvalArguments]> } {
  const state: DetectorState = {
    requestRateMean: 0,
    requestRateVariance: 0,
    errorRateMean: 0,
    errorRateVariance: 0,
    sampleCount: 0,
  };
  const evalMock = jest.fn<Promise<unknown[]>, [string, string[], EvalArguments]>(
    async (_script, _keys, [
      _now,
      requestRate,
      errorRate,
      alpha,
      threshold,
      minimumSamples,
      rateStdFloor,
      errorStdFloor,
    ]) => {
      const triggers: Array<[string, number, number, number]> = [];
      if (state.sampleCount >= minimumSamples) {
        const rateZ = (requestRate - state.requestRateMean) /
          Math.max(Math.sqrt(state.requestRateVariance), rateStdFloor);
        if (Math.abs(rateZ) > threshold) {
          triggers.push(['request_rate', requestRate, state.requestRateMean, rateZ]);
        }
        const errorZ = (errorRate - state.errorRateMean) /
          Math.max(Math.sqrt(state.errorRateVariance), errorStdFloor);
        if (Math.abs(errorZ) > threshold) {
          triggers.push(['error_rate', errorRate, state.errorRateMean, errorZ]);
        }
      }

      if (state.sampleCount === 0) {
        state.requestRateMean = requestRate;
        state.errorRateMean = errorRate;
      } else {
        const rateDelta = requestRate - state.requestRateMean;
        state.requestRateMean += alpha * rateDelta;
        state.requestRateVariance = (1 - alpha) * (
          state.requestRateVariance + alpha * rateDelta * rateDelta
        );
        const errorDelta = errorRate - state.errorRateMean;
        state.errorRateMean += alpha * errorDelta;
        state.errorRateVariance = (1 - alpha) * (
          state.errorRateVariance + alpha * errorDelta * errorDelta
        );
      }
      state.sampleCount += 1;
      return [requestRate, errorRate, state.sampleCount, triggers.length, ...triggers.flat()];
    }
  );
  return { redis: { eval: evalMock } as unknown as Redis, evalMock };
}

describe('EwmaAnomalyDetector', () => {
  test('keeps normal client traffic unflagged', async () => {
    const { redis, evalMock } = createRedisMock();
    const detector = new EwmaAnomalyDetector(redis);

    let result;
    for (const requestRate of [8, 9, 8, 9, 8, 9, 8]) {
      result = await detector.detectAnomaly('normal-client', { requestRate, errorRate: 0 });
    }

    expect(result?.flagged).toBe(false);
    expect(result?.triggers).toEqual([]);
    expect(evalMock).toHaveBeenCalledTimes(7);
    expect(evalMock.mock.calls[0][0]).toContain("redis.call('HMGET'");
    expect(evalMock.mock.calls[0][0]).toContain("redis.call('HMSET'");
    expect(evalMock.mock.calls[0][0]).toContain("redis.call('LPUSH'");
  });

  test('flags a sudden request-rate burst with an explainable named trigger', async () => {
    const { redis } = createRedisMock();
    const detector = new EwmaAnomalyDetector(redis);

    for (const requestRate of [8, 8, 8, 8, 8, 8]) {
      await detector.detectAnomaly('burst-client', { requestRate, errorRate: 0 });
    }
    const result = await detector.detectAnomaly('burst-client', { requestRate: 45, errorRate: 0 });

    expect(result.flagged).toBe(true);
    expect(result.triggers).toHaveLength(1);
    expect(result.triggers[0]).toMatchObject({
      feature: 'request_rate',
      value: 45,
      baseline: 8,
    });
    expect(result.triggers[0].zScore).toBeGreaterThan(3);
    expect(result.triggers[0].description).toContain('request_rate: 45.00/s vs baseline 8.00/s');
  });

  test('adapts to a gradual legitimate request-rate ramp without flagging it', async () => {
    const { redis } = createRedisMock();
    const detector = new EwmaAnomalyDetector(redis);

    const results = [];
    for (const requestRate of [8, 8, 8, 8, 8, 8, 9, 10, 11, 12, 13, 14, 15, 16]) {
      results.push(await detector.detectAnomaly('ramp-client', { requestRate, errorRate: 0 }));
    }

    expect(results.every((result) => !result.flagged)).toBe(true);
    expect(results.at(-1)?.sampleCount).toBe(14);
  });
});
