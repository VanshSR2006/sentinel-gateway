import { TokenBucketRateLimiter } from '../src/TokenBucket';
import { Redis } from '@upstash/redis';

describe('TokenBucketRateLimiter', () => {
  let mockStorage: { [key: string]: { tokens: number; lastRefillTs: number } } = {};
  let mockRedis: jest.Mocked<Redis>;
  let limiter: TokenBucketRateLimiter;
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

        let state = mockStorage[key];
        let tokens: number;
        let lastRefillTs: number;

        if (!state) {
          tokens = limit;
          lastRefillTs = now;
        } else {
          tokens = state.tokens;
          lastRefillTs = state.lastRefillTs;
          const elapsed = now - lastRefillTs;
          if (elapsed > 0) {
            const refill = elapsed * (limit / windowMs);
            tokens = Math.min(limit, tokens + refill);
            lastRefillTs = now;
          }
        }

        let allowed = false;
        let retryAfterMs = 0;
        if (tokens >= cost) {
          tokens = tokens - cost;
          allowed = true;
        } else {
          retryAfterMs = Math.ceil((cost - tokens) * (windowMs / limit));
        }

        mockStorage[key] = { tokens, lastRefillTs };

        const remaining = Math.floor(tokens);
        const allowedNum = allowed ? 1 : 0;

        return [allowedNum, remaining, retryAfterMs];
      })
    } as unknown as jest.Mocked<Redis>;

    limiter = new TokenBucketRateLimiter(mockRedis);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('normal consumption - allows request and decreases tokens', async () => {
    const result1 = await limiter.checkLimit('key1', '/test', 5, 10000);
    expect(result1.allowed).toBe(true);
    expect(result1.tokensRemaining).toBe(4);
    expect(result1.tokensLimit).toBe(5);

    const result2 = await limiter.checkLimit('key1', '/test', 5, 10000);
    expect(result2.allowed).toBe(true);
    expect(result2.tokensRemaining).toBe(3);
  });

  test('burst rejection - rejects requests when bucket is empty', async () => {
    const limit = 3;
    const windowMs = 10000;

    await limiter.checkLimit('key2', '/test', limit, windowMs);
    await limiter.checkLimit('key2', '/test', limit, windowMs);
    const res3 = await limiter.checkLimit('key2', '/test', limit, windowMs);
    expect(res3.allowed).toBe(true);
    expect(res3.tokensRemaining).toBe(0);

    const res4 = await limiter.checkLimit('key2', '/test', limit, windowMs);
    expect(res4.allowed).toBe(false);
    expect(res4.tokensRemaining).toBe(0);
    expect(res4.retryAfterMs).toBe(3334); // (1 - 0) * (10000 / 3) = 3333.33 -> ceil is 3334 ms
  });

  test('refill timing - refilled tokens allow new requests over time', async () => {
    const limit = 10;
    const windowMs = 10000;

    for (let i = 0; i < 10; i++) {
      const res = await limiter.checkLimit('key3', '/test', limit, windowMs);
      expect(res.allowed).toBe(true);
    }
    
    const resEmpty = await limiter.checkLimit('key3', '/test', limit, windowMs);
    expect(resEmpty.allowed).toBe(false);

    nowTime += 3500;

    const res1 = await limiter.checkLimit('key3', '/test', limit, windowMs);
    expect(res1.allowed).toBe(true);
    expect(res1.tokensRemaining).toBe(2);

    const res2 = await limiter.checkLimit('key3', '/test', limit, windowMs);
    expect(res2.allowed).toBe(true);

    const res3 = await limiter.checkLimit('key3', '/test', limit, windowMs);
    expect(res3.allowed).toBe(true);

    const res4 = await limiter.checkLimit('key3', '/test', limit, windowMs);
    expect(res4.allowed).toBe(false);
  });

  test('custom cost requests', async () => {
    const limit = 10;
    const windowMs = 10000;

    const res1 = await limiter.checkLimit('key4', '/test', limit, windowMs, 5);
    expect(res1.allowed).toBe(true);
    expect(res1.tokensRemaining).toBe(5);

    const res2 = await limiter.checkLimit('key4', '/test', limit, windowMs, 6);
    expect(res2.allowed).toBe(false);
    expect(res2.retryAfterMs).toBe(1000);
  });

  test('fail-open / fail-closed on Redis error', async () => {
    // Force mockRedis.eval to throw an error
    mockRedis.eval.mockRejectedValueOnce(new Error('Redis connection lost'));

    // By default, it should fail open (allowed = true)
    const resDefault = await limiter.checkLimit('key5', '/test', 10, 10000);
    expect(resDefault.allowed).toBe(true);
    expect(resDefault.reason).toContain('Redis error');

    // Force mockRedis.eval to throw an error again
    mockRedis.eval.mockRejectedValueOnce(new Error('Redis connection lost'));

    // If failOpen = false is passed, it should fail closed (allowed = false)
    const resFailClosed = await limiter.checkLimit('key5', '/test', 10, 10000, 1, false);
    expect(resFailClosed.allowed).toBe(false);
    expect(resFailClosed.reason).toContain('Redis error');
  });
});
