import http from 'http';
import jwt from 'jsonwebtoken';
import { pool } from '../src/config/db';
import { redis } from '../src/config/redis';
import { getLimiter } from '@adaptive-api-gateway/rate-limiter';

jest.mock('../src/config/db', () => ({
  pool: { query: jest.fn() },
}));

jest.mock('../src/config/redis', () => ({
  redis: {
    get: jest.fn(),
    set: jest.fn(),
    keys: jest.fn(),
    del: jest.fn(),
  },
}));

jest.mock('@adaptive-api-gateway/rate-limiter', () => ({
  getLimiter: jest.fn(),
  NaiveTokenBucketRateLimiter: jest.fn(),
}));

import { app } from '../src/index';

interface TestResponse {
  statusCode: number;
  body: Record<string, unknown>;
}

const queryMock = pool.query as jest.MockedFunction<typeof pool.query>;
const redisKeysMock = redis.keys as jest.MockedFunction<typeof redis.keys>;
const redisDeleteMock = redis.del as jest.MockedFunction<typeof redis.del>;
const redisGetMock = redis.get as jest.MockedFunction<typeof redis.get>;
const getLimiterMock = getLimiter as jest.MockedFunction<typeof getLimiter>;
const jwtSecret = process.env.JWT_SECRET ?? 'development-only-change-me';

function tenantToken(tenantId: string): string {
  return jwt.sign({ tenantId }, jwtSecret, { expiresIn: '1h' });
}

async function request(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  token: string,
  body?: Record<string, unknown>,
  apiKeyId?: string,
): Promise<TestResponse> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const requestHandle = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: {
        authorization: `Bearer ${token}`,
        ...(apiKeyId === undefined ? {} : { 'x-api-key': apiKeyId }),
        ...(payload === undefined ? {} : {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        }),
      },
    }, (response) => {
      let responseBody = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { responseBody += chunk; });
      response.on('end', () => {
        resolve({
          statusCode: response.statusCode ?? 0,
          body: responseBody === '' ? {} : JSON.parse(responseBody) as Record<string, unknown>,
        });
      });
    });
    requestHandle.on('error', reject);
    if (payload !== undefined) requestHandle.write(payload);
    requestHandle.end();
  });
}

describe('operator API routes', () => {
  let server: http.Server;
  let port: number;

  beforeEach(async () => {
    jest.clearAllMocks();
    redisKeysMock.mockResolvedValue([]);
    redisDeleteMock.mockResolvedValue(0);
    redisGetMock.mockResolvedValue(null);
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Gateway test server did not expose a TCP port.');
    port = address.port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });

  test('allows an operator token to read cross-tenant overview data', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ is_operator: true }] } as never)
      .mockResolvedValueOnce({ rows: [{ total_requests_today: 17 }] } as never)
      .mockResolvedValueOnce({ rows: [{ active_anomalies: 3 }] } as never)
      .mockResolvedValueOnce({ rows: [{ email: 'client@example.com', key_prefix: 'agk_1234', request_count: 9, current_reputation_score: 82 }] } as never);

    const response = await request(port, 'GET', '/operator/overview', tenantToken('operator-tenant'));

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({
      totalRequestsToday: 17,
      activeAnomalies: 3,
      topConsumers: [{ email: 'client@example.com', key_prefix: 'agk_1234', request_count: 9, current_reputation_score: 82 }],
    });
  });

  test('rejects a regular tenant token with 403', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ is_operator: false }] } as never);

    const response = await request(port, 'GET', '/operator/overview', tenantToken('regular-tenant'));

    expect(response.statusCode).toBe(403);
    expect(response.body).toEqual({ error: 'Operator authorization is required' });
  });

  test('blocks a key immediately by invalidating its strategy cache before the next gateway request', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ is_operator: true }] } as never)
      .mockResolvedValueOnce({ rows: [{ id: 'blocked-key', key_prefix: 'agk_blocked', active: false }] } as never)
      .mockResolvedValueOnce({ rows: [{ strategy: 'token_bucket', base_limit: 100, active: false }] } as never);
    redisKeysMock.mockResolvedValueOnce(['strategyresolve:blocked-key:/demo/limited/blocked-run']);
    redisDeleteMock.mockResolvedValueOnce(1);

    const blocked = await request(
      port,
      'POST',
      '/operator/keys/blocked-key/block',
      tenantToken('operator-tenant')
    );
    const rejected = await request(
      port,
      'GET',
      '/demo/limited/blocked-run',
      tenantToken('operator-tenant'),
      undefined,
      'blocked-key'
    );

    expect(blocked.statusCode).toBe(200);
    expect(redisKeysMock).toHaveBeenCalledWith('strategyresolve:blocked-key:*');
    expect(redisDeleteMock).toHaveBeenCalledWith('strategyresolve:blocked-key:/demo/limited/blocked-run');
    expect(rejected.statusCode).toBe(500);
    expect(getLimiterMock).not.toHaveBeenCalled();
  });
});
