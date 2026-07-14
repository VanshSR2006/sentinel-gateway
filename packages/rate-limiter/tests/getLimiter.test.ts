import { Redis } from '@upstash/redis';
import { getLimiter } from '../src/getLimiter';
import { TokenBucketRateLimiter } from '../src/TokenBucket';
import { SlidingWindowLogRateLimiter } from '../src/SlidingWindowLog';
import { SlidingWindowCounterRateLimiter } from '../src/SlidingWindowCounter';

describe('getLimiter', () => {
  const mockRedis = {} as Redis;

  test('returns TokenBucketRateLimiter for token_bucket', () => {
    const limiter = getLimiter('token_bucket', mockRedis);
    expect(limiter).toBeInstanceOf(TokenBucketRateLimiter);
  });

  test('returns SlidingWindowLogRateLimiter for sliding_window_log', () => {
    const limiter = getLimiter('sliding_window_log', mockRedis);
    expect(limiter).toBeInstanceOf(SlidingWindowLogRateLimiter);
  });

  test('returns SlidingWindowCounterRateLimiter for sliding_window_counter', () => {
    const limiter = getLimiter('sliding_window_counter', mockRedis);
    expect(limiter).toBeInstanceOf(SlidingWindowCounterRateLimiter);
  });

  test('defaults to SlidingWindowCounterRateLimiter for unrecognized strategy', () => {
    const limiter = getLimiter('unknown_strategy', mockRedis);
    expect(limiter).toBeInstanceOf(SlidingWindowCounterRateLimiter);
  });
});
