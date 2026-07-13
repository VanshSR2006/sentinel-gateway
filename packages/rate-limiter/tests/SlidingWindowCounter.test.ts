import { SlidingWindowCounterRateLimiter } from '../src/SlidingWindowCounter';
import { SlidingWindowLogRateLimiter } from '../src/SlidingWindowLog';
import { Redis } from '@upstash/redis';

// ─── Types ───────────────────────────────────────────────────────────────────
interface CounterState {
  current: number;
  previous: number;
  windowStart: number;
}

interface ZMember { score: number; member: string }

// ─── Counter mock ─────────────────────────────────────────────────────────────
// Re-implements the Lua logic so tests run without a real Redis.
function makeCounterMock(storage: { [k: string]: CounterState }): jest.Mocked<Redis> {
  return {
    eval: jest.fn(async (_s: string, keys: string[], args: (string | number)[]) => {
      const key = keys[0];
      const limit = Number(args[0]);
      const windowMs = Number(args[1]);
      const cost = Number(args[2]);
      const now = Number(args[3]);

      let s = storage[key] ?? { current: 0, previous: 0, windowStart: now };
      let { current, previous, windowStart } = s;

      const elapsed = now - windowStart;
      if (elapsed >= windowMs) {
        previous = elapsed >= windowMs * 2 ? 0 : current;
        current = 0;
        windowStart = now;
      }

      const overlap = Math.max(0, Math.min(1, (windowMs - elapsed) / windowMs));
      const effective = previous * overlap + current;

      let allowed = false;
      if (effective + cost <= limit) {
        allowed = true;
        current += cost;
        storage[key] = { current, previous, windowStart };
      }

      const remaining = Math.max(0, limit - Math.floor(effective + (allowed ? cost : 0)));
      let retryAfterMs = 0;
      if (!allowed) {
        const excess = effective + cost - limit;
        retryAfterMs = previous > 0
          ? Math.min(windowMs, Math.ceil((excess / previous) * windowMs))
          : windowMs;
      }
      return [allowed ? 1 : 0, remaining, retryAfterMs];
    }),
  } as unknown as jest.Mocked<Redis>;
}

// ─── Log mock ─────────────────────────────────────────────────────────────────
function makeLogMock(storage: { [k: string]: ZMember[] }): jest.Mocked<Redis> {
  return {
    eval: jest.fn(async (_s: string, keys: string[], args: (string | number)[]) => {
      const key = keys[0];
      const limit = Number(args[0]);
      const windowMs = Number(args[1]);
      const cost = Number(args[2]);
      const now = Number(args[3]);
      const uid = String(args[4]);
      const clearBefore = now - windowMs;

      if (!storage[key]) storage[key] = [];
      storage[key] = storage[key].filter(e => e.score > clearBefore);

      const count = storage[key].length;
      let allowed = false;
      if (count + cost <= limit) {
        allowed = true;
        for (let i = 1; i <= cost; i++) {
          storage[key].push({ score: now, member: `${now}:${i}:${uid}` });
        }
      }
      const remaining = Math.max(0, limit - (count + (allowed ? cost : 0)));
      let retryAfterMs = 0;
      if (!allowed && storage[key].length > 0) {
        storage[key].sort((a, b) => a.score - b.score);
        const needed = count + cost - limit;
        const oldest = storage[key][needed - 1];
        retryAfterMs = oldest ? Math.ceil(oldest.score + windowMs - now) : windowMs;
      }
      return [allowed ? 1 : 0, remaining, retryAfterMs];
    }),
  } as unknown as jest.Mocked<Redis>;
}

// ─── Tests ────────────────────────────────────────────────────────────────────
describe('SlidingWindowCounterRateLimiter', () => {
  let nowTime = 1_000_000;
  let counterStorage: { [k: string]: CounterState };
  let mockRedis: jest.Mocked<Redis>;
  let limiter: SlidingWindowCounterRateLimiter;

  beforeEach(() => {
    nowTime = 1_000_000;
    counterStorage = {};
    jest.spyOn(Date, 'now').mockImplementation(() => nowTime);
    mockRedis = makeCounterMock(counterStorage);
    limiter = new SlidingWindowCounterRateLimiter(mockRedis);
  });

  afterEach(() => jest.restoreAllMocks());

  // ── 1: basic limit enforcement ──────────────────────────────────────────────
  test('allows requests up to the limit within one window', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await limiter.checkLimit('k1', '/ep', 5, 10_000);
      expect(res.allowed).toBe(true);
    }
    const res = await limiter.checkLimit('k1', '/ep', 5, 10_000);
    expect(res.allowed).toBe(false);
    expect(res.tokensRemaining).toBe(0);
  });

  // ── 2: weighted interpolation at the boundary ──────────────────────────────
  test('weighted interpolation at the window boundary', async () => {
    // Fill W1 completely (window_start = 1 000 000).
    const limit = 10;
    const windowMs = 10_000;

    for (let i = 0; i < limit; i++) {
      const res = await limiter.checkLimit('k2', '/ep', limit, windowMs);
      expect(res.allowed).toBe(true);
    }

    // Trigger roll: advance 1 ms past W1 boundary.
    // elapsed = 10_001 > windowMs=10_000 → roll triggers:
    //   previous=10, current=0, windowStart=1_010_001.
    // Overlap computed with the pre-roll elapsed (10_001):
    //   overlap = (10_000 - 10_001) / 10_000 ≈ 0 (clamped to 0)
    //   effective = 10×0 + 0 = 0  →  1 request is allowed.
    nowTime = 1_010_001;
    const rollRes = await limiter.checkLimit('k2', '/ep', limit, windowMs);
    expect(rollRes.allowed).toBe(true); // window just rolled; almost nothing overlaps

    // Advance to midpoint of W2: window_start is 1_010_001.
    // elapsed = 1_015_001 - 1_010_001 = 5_000
    // overlap = (10_000 - 5_000) / 10_000 = 0.5
    // effective = 10×0.5 + 1(the roll-probe) = 6  →  4 slots free.
    nowTime = 1_015_001;

    for (let i = 0; i < 4; i++) {
      const res = await limiter.checkLimit('k2', '/ep', limit, windowMs);
      expect(res.allowed).toBe(true);
    }
    // After 4: effective = 10×0.5 + 5 = 10 → no room.
    const overflow = await limiter.checkLimit('k2', '/ep', limit, windowMs);
    expect(overflow.allowed).toBe(false);
  });

  // ── 3: approximation error vs sliding window log ────────────────────────────
  test('approximation error vs sliding window log', async () => {
    // Scenario:
    //   W1 window_start = 0.  All 'limit' requests land at t = 0.
    //   Trigger window roll at t = 10_001 → previous=10, current=0, window_start=10_001.
    //   Measure at t = 15_001: elapsed = 5_000, overlap = 0.5.
    //   Counter: effective = 10×0.5 + 0 = 5 → ALLOWS (over-allows).
    //
    //   Log: entries scored at t = 9_500 (late in W1, guaranteed to be inside
    //   the sliding window at t = 15_001: clearBefore = 5_001 < 9_500).
    //   Log sees all 10 entries still present → BLOCKS.
    //
    //   This is the well-documented bounded approximation error of the counter:
    //   it assumes W1 traffic was uniformly spread, so it under-estimates how
    //   many of those requests still overlap with the current window.

    const limit = 10;
    const windowMs = 10_000;

    // ── Counter: fill at t=0, roll at t=10_001, measure at t=15_001 ──────
    const cStorage: { [k: string]: CounterState } = {};
    nowTime = 0;
    const cRedis = makeCounterMock(cStorage);
    const counter = new SlidingWindowCounterRateLimiter(cRedis);

    for (let i = 0; i < limit; i++) {
      await counter.checkLimit('ctr', '/ep', limit, windowMs);
    }
    nowTime = 10_001;
    await counter.checkLimit('ctr', '/ep', limit, windowMs); // triggers roll, is blocked

    nowTime = 15_001; // elapsed = 15_001 - 10_001 = 5_000 → overlap = 0.5
    const counterResult = await counter.checkLimit('ctr', '/ep', limit, windowMs);

    // ── Log: fill at t=9_500, measure at t=15_001 ────────────────────────
    // clearBefore = 15_001 - 10_000 = 5_001.  Entries at 9_500 > 5_001 → present.
    const lStorage: { [k: string]: ZMember[] } = {};
    nowTime = 9_500;
    const lRedis = makeLogMock(lStorage);
    const log = new SlidingWindowLogRateLimiter(lRedis);

    for (let i = 0; i < limit; i++) {
      await log.checkLimit('log', '/ep', limit, windowMs);
    }
    nowTime = 15_001;
    const logResult = await log.checkLimit('log', '/ep', limit, windowMs);

    // Counter over-allows (assumes uniform spread in W1).
    expect(counterResult.allowed).toBe(true);
    // Log is exact (all 10 entries at score 9_500 still in window).
    expect(logResult.allowed).toBe(false);
  });

  // ── 4: clean reset after two full windows ──────────────────────────────────
  test('resets cleanly after two full windows elapse', async () => {
    const limit = 5;
    const windowMs = 10_000;

    for (let i = 0; i < limit; i++) {
      await limiter.checkLimit('k4', '/ep', limit, windowMs);
    }

    nowTime += windowMs * 3; // skip > 2 windows → previous zeroed

    const res = await limiter.checkLimit('k4', '/ep', limit, windowMs);
    expect(res.allowed).toBe(true);
    expect(res.tokensRemaining).toBe(limit - 1);
  });

  // ── 5: fail-open / fail-closed ─────────────────────────────────────────────
  test('fail-open / fail-closed on Redis error', async () => {
    mockRedis.eval.mockRejectedValueOnce(new Error('Redis unavailable'));
    const open = await limiter.checkLimit('k5', '/ep', 10, 10_000);
    expect(open.allowed).toBe(true);
    expect(open.reason).toContain('Redis error');

    mockRedis.eval.mockRejectedValueOnce(new Error('Redis unavailable'));
    const closed = await limiter.checkLimit('k5', '/ep', 10, 10_000, 1, false);
    expect(closed.allowed).toBe(false);
  });
});
