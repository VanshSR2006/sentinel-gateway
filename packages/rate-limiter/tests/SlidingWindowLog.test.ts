import { SlidingWindowLogRateLimiter } from '../src/SlidingWindowLog';
import { Redis } from '@upstash/redis';

interface ZSetMember {
  member: string;
  score: number;
}

describe('SlidingWindowLogRateLimiter', () => {
  let mockStorage: { [key: string]: ZSetMember[] } = {};
  let mockRedis: jest.Mocked<Redis>;
  let limiter: SlidingWindowLogRateLimiter;
  let nowTime = 1000000;

  beforeEach(() => {
    mockStorage = {};
    nowTime = 1000000;
    jest.spyOn(Date, 'now').mockImplementation(() => nowTime);

    mockRedis = {
      eval: jest.fn(async (script: string, keys: string[], args: (string | number)[]) => {
        const key = keys[0];
        const limit = Number(args[0]);
        const windowMs = Number(args[1]);
        const cost = Number(args[2]);
        const now = Number(args[3]);
        const uniqueId = String(args[4]);
        const clearBefore = now - windowMs;

        if (!mockStorage[key]) {
          mockStorage[key] = [];
        }

        // ZREMRANGEBYSCORE
        mockStorage[key] = mockStorage[key].filter(item => item.score > clearBefore);

        // ZCARD
        const currentCount = mockStorage[key].length;

        let allowed = false;
        if (currentCount + cost <= limit) {
          allowed = true;
          // ZADD
          for (let i = 1; i <= cost; i++) {
            const member = `${now}:${i}:${uniqueId}`;
            mockStorage[key].push({ member, score: now });
          }
        }

        // Sort ZSET by score ascending (already naturally sorted since we push increasing 'now', but let's be explicit)
        mockStorage[key].sort((a, b) => a.score - b.score);

        const remaining = Math.max(0, limit - (currentCount + (allowed ? cost : 0)));

        let retryAfterMs = 0;
        if (!allowed) {
          if (limit >= cost) {
            const neededToSlideOut = currentCount + cost - limit;
            const oldestNeeded = mockStorage[key][neededToSlideOut - 1];
            if (oldestNeeded) {
              retryAfterMs = Math.ceil(oldestNeeded.score + windowMs - now);
            } else {
              retryAfterMs = windowMs;
            }
          } else {
            retryAfterMs = -1;
          }
        }

        const allowedNum = allowed ? 1 : 0;
        return [allowedNum, remaining, retryAfterMs];
      })
    } as unknown as jest.Mocked<Redis>;

    limiter = new SlidingWindowLogRateLimiter(mockRedis);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('exact accuracy at the window boundary', async () => {
    const limit = 3;
    const windowMs = 10000; // 10 seconds

    // 1st request at t = 1000 (nowTime = 1001000)
    nowTime = 1001000;
    let res = await limiter.checkLimit('key1', '/test', limit, windowMs);
    expect(res.allowed).toBe(true);

    // 2nd request at t = 2000
    nowTime = 1002000;
    res = await limiter.checkLimit('key1', '/test', limit, windowMs);
    expect(res.allowed).toBe(true);

    // 3rd request at t = 3000
    nowTime = 1003000;
    res = await limiter.checkLimit('key1', '/test', limit, windowMs);
    expect(res.allowed).toBe(true);

    // 4th request at t = 9000 -> should be rejected (3 requests already in [0, 10000] window)
    nowTime = 1009000;
    res = await limiter.checkLimit('key1', '/test', limit, windowMs);
    expect(res.allowed).toBe(false);
    // Oldest is at 1001000. It slides out at 1001000 + 10000 = 1011000.
    // Current is 1009000. So retryAfterMs = 1011000 - 1009000 = 2000 ms.
    expect(res.retryAfterMs).toBe(2000);

    // Advance time to t = 11001 (nowTime = 1011001)
    // Oldest request at t=1000 slides out. Inside window we now have t=2000, t=3000 (count = 2).
    nowTime = 1011001;
    res = await limiter.checkLimit('key1', '/test', limit, windowMs);
    expect(res.allowed).toBe(true); // allowed now!
    expect(res.tokensRemaining).toBe(0); // 2 previous + 1 current = 3. Remaining = 0.
  });

  test('memory growth as request volume increases', async () => {
    const limit = 10;
    const windowMs = 10000;
    const key = 'ratelimit:key2:/test:log';

    // Verify initial storage is empty
    expect(mockStorage[key]).toBeUndefined();

    // Make 1 request
    await limiter.checkLimit('key2', '/test', limit, windowMs);
    expect(mockStorage[key]).toHaveLength(1);

    // Make 4 more requests
    await limiter.checkLimit('key2', '/test', limit, windowMs);
    await limiter.checkLimit('key2', '/test', limit, windowMs);
    await limiter.checkLimit('key2', '/test', limit, windowMs);
    await limiter.checkLimit('key2', '/test', limit, windowMs);

    // In a sliding window log, every request consumes storage in Redis (ZSET).
    // The ZSET size increases linearly with the volume of requests.
    expect(mockStorage[key]).toHaveLength(5);
  });

  test('fail-open / fail-closed on Redis error', async () => {
    mockRedis.eval.mockRejectedValueOnce(new Error('Redis connection timed out'));

    // Default should fail open (allowed = true)
    const resDefault = await limiter.checkLimit('key3', '/test', 10, 10000);
    expect(resDefault.allowed).toBe(true);
    expect(resDefault.reason).toContain('Redis error');

    mockRedis.eval.mockRejectedValueOnce(new Error('Redis connection timed out'));

    // Configured failOpen = false should fail closed (allowed = false)
    const resFailClosed = await limiter.checkLimit('key3', '/test', 10, 10000, 1, false);
    expect(resFailClosed.allowed).toBe(false);
  });
});
