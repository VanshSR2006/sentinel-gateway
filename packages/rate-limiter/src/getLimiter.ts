import { Redis } from '@upstash/redis';
import { RateLimiter } from './types';
import { TokenBucketRateLimiter } from './TokenBucket';
import { SlidingWindowLogRateLimiter } from './SlidingWindowLog';
import { SlidingWindowCounterRateLimiter } from './SlidingWindowCounter';

export function getLimiter(strategyName: string, redis: Redis): RateLimiter {
  switch (strategyName) {
    case 'token_bucket':
      return new TokenBucketRateLimiter(redis);
    case 'sliding_window_log':
      return new SlidingWindowLogRateLimiter(redis);
    case 'sliding_window_counter':
      return new SlidingWindowCounterRateLimiter(redis);
    default:
      return new SlidingWindowCounterRateLimiter(redis);
  }
}
