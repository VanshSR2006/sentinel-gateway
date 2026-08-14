import http from 'http';
import { AnomalyDetectionResult, EwmaAnomalyDetector } from '@adaptive-api-gateway/anomaly-detection';
import { Outcome, ReputationScorer, ReputationScore } from '@adaptive-api-gateway/reputation';
import { getLimiter } from '@adaptive-api-gateway/rate-limiter';
import { pool } from '../src/config/db';
import { resolveStrategy } from '../src/services/resolveStrategy';

jest.mock('../src/config/db', () => ({
  pool: { query: jest.fn() },
}));

jest.mock('../src/config/redis', () => ({
  redis: {},
}));

jest.mock('../src/services/resolveStrategy', () => ({
  resolveStrategy: jest.fn(),
}));

jest.mock('@adaptive-api-gateway/rate-limiter', () => ({
  getLimiter: jest.fn(),
  NaiveTokenBucketRateLimiter: jest.fn(),
}));

jest.mock('@adaptive-api-gateway/reputation', () => ({
  ReputationScorer: jest.fn(() => ({
    getReputationScore: jest.fn(),
    recordOutcome: jest.fn(),
  })),
}));

jest.mock('@adaptive-api-gateway/anomaly-detection', () => ({
  EwmaAnomalyDetector: jest.fn(() => ({
    detectAnomaly: jest.fn(),
  })),
}));

import { app } from '../src/index';

interface TestResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
}

const mockedResolveStrategy = resolveStrategy as jest.MockedFunction<typeof resolveStrategy>;
const queryMock = pool.query as jest.MockedFunction<typeof pool.query>;
const mockedGetLimiter = getLimiter as jest.MockedFunction<typeof getLimiter>;
const mockedReputationScorer = ReputationScorer as jest.MockedClass<typeof ReputationScorer>;
const reputation = mockedReputationScorer.mock.results[0].value as unknown as {
  getReputationScore: jest.MockedFunction<ReputationScorer['getReputationScore']>;
  recordOutcome: jest.MockedFunction<ReputationScorer['recordOutcome']>;
};
const mockedAnomalyDetector = EwmaAnomalyDetector as jest.MockedClass<typeof EwmaAnomalyDetector>;
const anomalyDetector = mockedAnomalyDetector.mock.results[0].value as unknown as {
  detectAnomaly: jest.MockedFunction<EwmaAnomalyDetector['detectAnomaly']>;
};

function score(overall: number): ReputationScore {
  return {
    overall,
    errorRate: 0,
    timingVariance: 0,
    sequenceScore: 1,
    updatedAt: Date.now(),
    updateCount: 1,
  };
}

function noAnomaly(): AnomalyDetectionResult {
  return {
    flagged: false,
    requestRate: 0,
    errorRate: 0,
    sampleCount: 0,
    triggers: [],
  };
}

async function request(port: number, path: string): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const requestHandle = http.get({
      host: '127.0.0.1',
      port,
      path,
      headers: { 'x-api-key': 'reputation-test-key' },
    }, (response) => {
      response.resume();
      response.on('end', () => {
        resolve({ statusCode: response.statusCode ?? 0, headers: response.headers });
      });
    });

    requestHandle.on('error', reject);
  });
}

async function waitForFinishHandler(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe('gateway reputation integration', () => {
  const limiter = {
    checkLimit: jest.fn(),
  };
  let server: http.Server;
  let port: number;

  beforeEach(async () => {
    jest.clearAllMocks();
    // Default: key-existence check passes (active key found), all subsequent
    // DB calls return empty rows unless a specific test overrides them.
    queryMock.mockResolvedValue({ rows: [{ id: 'reputation-test-key' }] } as never);
    mockedResolveStrategy.mockResolvedValue({ strategy: 'token_bucket', baseLimit: 100 });
    mockedGetLimiter.mockReturnValue(limiter as unknown as ReturnType<typeof getLimiter>);
    limiter.checkLimit.mockResolvedValue({
      allowed: true,
      tokensRemaining: 99,
      tokensLimit: 100,
    });
    anomalyDetector.detectAnomaly.mockResolvedValue(noAnomaly());
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Gateway test server did not expose a TCP port.');
    }
    port = address.port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });

  test('tightens the effective limit as actual 500 outcomes lower reputation', async () => {
    let currentScore = 100;
    reputation.getReputationScore.mockImplementation(async () => score(currentScore));
    reputation.recordOutcome.mockImplementation(async (
      _apiKeyId: string,
      _endpoint: string,
      outcome: Outcome
    ) => {
      if (outcome.statusCode >= 500) {
        currentScore -= 20;
      }
      return score(currentScore);
    });

    const responseStatuses = [200, 200, 500, 500, 500];
    const effectiveLimits: number[] = [];

    for (let index = 0; index < responseStatuses.length; index += 1) {
      const response = await request(
        port,
        `/demo/limited/reputation-${index}?responseStatus=${responseStatuses[index]}`
      );
      await waitForFinishHandler();
      expect(response.statusCode).toBe(responseStatuses[index]);
      effectiveLimits.push(Number(response.headers['x-effective-limit']));
    }

    expect(effectiveLimits).toEqual([100, 100, 100, 90, 80]);
    expect(reputation.recordOutcome.mock.calls.map((call) => call[2].statusCode))
      .toEqual(responseStatuses);
    expect(limiter.checkLimit.mock.calls.map(([, , effectiveLimit]) => effectiveLimit))
      .toEqual(effectiveLimits);
  });

  test('keeps a clean client at the full base limit', async () => {
    reputation.getReputationScore.mockResolvedValue(score(100));
    reputation.recordOutcome.mockResolvedValue(score(100));
    const effectiveLimits: number[] = [];

    for (let index = 0; index < 3; index += 1) {
      const response = await request(port, `/demo/limited/clean-${index}`);
      await waitForFinishHandler();
      expect(response.statusCode).toBe(200);
      effectiveLimits.push(Number(response.headers['x-effective-limit']));
      expect(Number(response.headers['x-reputation-score'])).toBe(100);
    }

    expect(effectiveLimits).toEqual([100, 100, 100]);
  });

  test('persists specific anomaly triggers in decision_log.reason_features', async () => {
    const anomaly: AnomalyDetectionResult = {
      flagged: true,
      requestRate: 45,
      errorRate: 0,
      sampleCount: 7,
      triggers: [{
        feature: 'request_rate',
        value: 45,
        baseline: 8,
        zScore: 37,
        description: 'request_rate: 45.00/s vs baseline 8.00/s, z=37.00',
      }],
    };
    reputation.getReputationScore.mockResolvedValue(score(100));
    reputation.recordOutcome.mockResolvedValue(score(100));
    anomalyDetector.detectAnomaly.mockResolvedValue(anomaly);
    // First call: key-existence check → key is active.
    // Second call (inside recordCompletedRequest): whitelist check → key is NOT whitelisted,
    // so the decision_log INSERT should proceed.
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'reputation-test-key' }] } as never)
      .mockResolvedValueOnce({ rows: [] } as never);

    const response = await request(port, '/demo/limited/anomaly-log');
    await waitForFinishHandler();
    await waitForFinishHandler();

    expect(response.statusCode).toBe(200);
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO decision_log'),
      [
        'reputation-test-key',
        '/demo/limited/anomaly-log',
        'allow',
        JSON.stringify({ anomaly: anomaly.triggers }),
        100,
      ]
    );
  });

  test('suppresses an anomaly log while the API key is whitelisted', async () => {
    const anomaly: AnomalyDetectionResult = {
      flagged: true,
      requestRate: 45,
      errorRate: 0,
      sampleCount: 7,
      triggers: [],
    };
    reputation.getReputationScore.mockResolvedValue(score(100));
    reputation.recordOutcome.mockResolvedValue(score(100));
    anomalyDetector.detectAnomaly.mockResolvedValue(anomaly);
    // First call: key-existence check → active key found.
    // Second call (inside recordCompletedRequest): whitelist check → key IS whitelisted.
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'reputation-test-key' }] } as never)
      .mockResolvedValueOnce({ rows: [{ exists: 1 }] } as never);

    const response = await request(port, '/demo/limited/whitelisted-anomaly');
    await waitForFinishHandler();
    await waitForFinishHandler();

    expect(response.statusCode).toBe(200);
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining('whitelisted_until > now()'),
      ['reputation-test-key']
    );
    expect(queryMock).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO decision_log'),
      expect.anything()
    );
  });

  test('rejects an inactive key before consulting the rate limiter', async () => {
    // Override the default to simulate the key-existence check returning no rows
    // (i.e., the key is inactive or revoked in the DB).
    // The guard in index.ts returns 401 before resolveStrategy or checkLimit are called.
    queryMock.mockResolvedValueOnce({ rows: [] } as never);

    const response = await request(port, '/demo/limited/blocked-key');

    expect(response.statusCode).toBe(401);
    expect(limiter.checkLimit).not.toHaveBeenCalled();
    expect(mockedResolveStrategy).not.toHaveBeenCalled();
  });
});
