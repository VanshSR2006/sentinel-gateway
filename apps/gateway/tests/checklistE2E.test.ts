import http from 'http';
import jwt from 'jsonwebtoken';
import { pool } from '../src/config/db';
import { redis } from '../src/config/redis';

jest.mock('../src/config/db', () => ({
  pool: { query: jest.fn() },
}));

jest.mock('../src/config/redis', () => ({
  redis: {
    del: jest.fn().mockResolvedValue(1),
    keys: jest.fn().mockResolvedValue([]),
    ping: jest.fn().mockResolvedValue('PONG'),
    eval: jest.fn().mockResolvedValue([1, 10, 0]),
    hgetall: jest.fn().mockResolvedValue({
      score: '100',
      error_rate: '0',
      timing_variance: '0.5',
      sequence_score: '1',
      update_count: '1',
    }),
  },
}));

import { app } from '../src/index';
import { simulationEngine } from '../src/services/simulationEngine';

interface TestResponse {
  statusCode: number;
  body: Record<string, unknown>;
}

const queryMock = pool.query as jest.MockedFunction<typeof pool.query>;
const jwtSecret = process.env.JWT_SECRET ?? 'development-only-change-me';

async function request(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  token?: string,
): Promise<TestResponse> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: {
        ...(payload === undefined ? {} : {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        }),
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
    }, (res) => {
      let responseBody = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { responseBody += chunk; });
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          body: responseBody === '' ? {} : JSON.parse(responseBody) as Record<string, unknown>,
        });
      });
    });

    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

describe('Recruiter Demo End-to-End Workflow Verification', () => {
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (address && typeof address === 'object') {
          port = address.port;
          simulationEngine.setPort(port);
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('Checklist Item 1: Open demo without logging in (POST /simulation/demo-session)', async () => {
    const demoTenantId = 'demo-guest-tenant-uuid';
    const demoApiKeyId = 'demo-guest-key-uuid';

    queryMock
      .mockResolvedValueOnce({
        rows: [{ id: demoTenantId, email: 'guest_test@demo.sentinelgateway.internal', plan_tier: 'free', name: 'Security Demo Guest' }],
      } as never)
      .mockResolvedValueOnce({
        rows: [{ id: demoApiKeyId, key_prefix: 'ak_demo_ab' }],
      } as never);

    const res = await request(port, 'POST', '/simulation/demo-session');
    expect(res.statusCode).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.isDemoUser).toBe(true);
    expect(res.body.apiKeyId).toBe(demoApiKeyId);

    const token = res.body.token as string;
    expect(typeof token).toBe('string');
    const decoded = jwt.verify(token, jwtSecret) as { tenantId: string; isDemoUser: boolean };
    expect(decoded.tenantId).toBe(demoTenantId);
    expect(decoded.isDemoUser).toBe(true);
  });

  test('Checklist Item 2: Guest isolation ensures demo users cannot access operator routes (403)', async () => {
    const token = jwt.sign({ tenantId: 'guest-1', isDemoUser: true }, jwtSecret);
    const res = await request(port, 'GET', '/operator/overview', undefined, token);
    expect(res.statusCode).toBe(403);
    expect(res.body.error).toContain('forbidden for guest demo users');
  });

  test('Checklist Items 3-6: Start, Pause, Resume, Stop, and Reset simulation lifecycle', async () => {
    const tenantId = 'e2e-demo-tenant-42';
    const apiKeyId = 'e2e-demo-key-42';
    const token = jwt.sign({ tenantId, isDemoUser: true }, jwtSecret);

    // Mock API key resolution and max decision ID queries
    queryMock
      .mockResolvedValueOnce({
        rows: [{ id: apiKeyId, key_prefix: 'ak_sim_42' }],
      } as never)
      .mockResolvedValueOnce({
        rows: [{ max_id: 0 }],
      } as never)
      .mockResolvedValueOnce({
        rows: [],
      } as never);

    // 1. Start simulation
    const startRes = await request(port, 'POST', '/simulation/start', {
      scenario: 'burst-flood',
      intensity: 'low',
      requestCount: 20,
    }, token);

    expect(startRes.statusCode).toBe(200);
    expect(startRes.body.ok).toBe(true);
    expect(startRes.body.state).toBe('running');

    // 2. Pause simulation
    const pauseRes = await request(port, 'POST', '/simulation/pause', {}, token);
    expect(pauseRes.statusCode).toBe(200);
    expect(pauseRes.body.state).toBe('paused');

    // Verify status is paused
    const statusRes = await request(port, 'GET', '/simulation/status', undefined, token);
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.body.state).toBe('paused');

    // 3. Resume simulation
    const resumeRes = await request(port, 'POST', '/simulation/resume', {}, token);
    expect(resumeRes.statusCode).toBe(200);
    expect(resumeRes.body.state).toBe('running');

    // 4. Stop simulation
    // Mock finalizeSummary decision_log query
    queryMock.mockResolvedValueOnce({
      rows: [
        {
          decision: 'throttle',
          reason_features: { anomaly: [{ feature: 'request_rate', reason: 'Adaptive request rate limit exceeded (HTTP 429)' }] },
          reputation_score_at_time: 100,
        },
      ],
    } as never);

    const stopRes = await request(port, 'POST', '/simulation/stop', {}, token);
    expect(stopRes.statusCode).toBe(200);
    expect(stopRes.body.state).toBe('stopped');

    // 5. Reset demo session state
    queryMock
      .mockResolvedValueOnce({ rows: [] } as never) // delete decision_log
      .mockResolvedValueOnce({ rows: [] } as never) // delete reputation_history
      .mockResolvedValueOnce({ rows: [{ id: apiKeyId }] } as never); // select keys

    const resetRes = await request(port, 'POST', '/simulation/demo-reset', {}, token);
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.body.ok).toBe(true);

    const postResetStatus = await request(port, 'GET', '/simulation/status', undefined, token);
    expect(postResetStatus.body.state).toBe('idle');
  });
});

