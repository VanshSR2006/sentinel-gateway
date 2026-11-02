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
  },
}));

import { app } from '../src/index';
import { simulationEngine } from '../src/services/simulationEngine';

interface TestResponse {
  statusCode: number;
  body: Record<string, unknown>;
}

const queryMock = pool.query as jest.MockedFunction<typeof pool.query>;
const redisMock = redis as unknown as {
  del: jest.MockedFunction<typeof redis.del>;
  keys: jest.MockedFunction<typeof redis.keys>;
};

const jwtSecret = process.env.JWT_SECRET ?? 'development-only-change-me';

function createToken(tenantId: string, isDemoUser = false): string {
  return jwt.sign({ tenantId, name: 'Test Tenant', isDemoUser }, jwtSecret, { expiresIn: '1h' });
}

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

describe('Simulation Engine and Demo Sandbox Routes', () => {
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

  describe('POST /simulation/demo-session', () => {
    test('creates an isolated guest demo tenant and API key with isDemoUser=true', async () => {
      const demoTenantId = 'demo-tenant-uuid-123';
      const demoKeyId = 'demo-key-uuid-456';

      queryMock
        // Insert tenant
        .mockResolvedValueOnce({
          rows: [{ id: demoTenantId, email: 'guest_123@demo.sentinelgateway.internal', plan_tier: 'free', name: 'Security Demo Guest' }],
        } as never)
        // Insert API key
        .mockResolvedValueOnce({
          rows: [{ id: demoKeyId, key_prefix: 'ak_demo_12' }],
        } as never);

      const res = await request(port, 'POST', '/simulation/demo-session');
      expect(res.statusCode).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.isDemo).toBe(true);
      expect(res.body.isDemoUser).toBe(true);
      expect(res.body.apiKeyId).toBe(demoKeyId);
      expect(res.body.keyPrefix).toBe('ak_demo_12');

      const token = res.body.token as string;
      expect(typeof token).toBe('string');
      const decoded = jwt.verify(token, jwtSecret) as { tenantId: string; isDemoUser: boolean };
      expect(decoded.tenantId).toBe(demoTenantId);
      expect(decoded.isDemoUser).toBe(true);
    });
  });

  describe('Security and Tenant Isolation', () => {
    test('guest demo user cannot access operator endpoints (403 Forbidden)', async () => {
      const demoToken = createToken('guest-tenant-uuid', true);
      const res = await request(port, 'GET', '/operator/overview', undefined, demoToken);
      expect(res.statusCode).toBe(403);
      expect(res.body.error).toContain('forbidden for guest demo users');
    });

    test('unauthenticated simulation control requests are rejected with 401', async () => {
      const res = await request(port, 'POST', '/simulation/start', { scenario: 'burst-flood' });
      expect(res.statusCode).toBe(401);
    });

    test('validates scenario and rejects unsupported attack vectors', async () => {
      const token = createToken('tenant-abc', false);
      const res = await request(port, 'POST', '/simulation/start', { scenario: 'unsupported-exploit' }, token);
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toContain('Invalid scenario');
    });
  });

  describe('Simulation State Controls', () => {
    const tenantId = 'sim-test-tenant-1';
    const token = createToken(tenantId, true);
    const keyId = 'sim-key-1';

    beforeEach(() => {
      simulationEngine.reset(tenantId);
    });

    test('transitions cleanly between idle, running, paused, resumed, and stopped', async () => {
      queryMock
        // SELECT id, key_prefix FROM api_keys (resolveApiKey)
        .mockResolvedValueOnce({
          rows: [{ id: keyId, key_prefix: 'ak_test_01' }],
        } as never)
        // SELECT COALESCE(MAX(id), 0)
        .mockResolvedValueOnce({
          rows: [{ max_id: 0 }],
        } as never);

      // 1. Start
      const startRes = await request(port, 'POST', '/simulation/start', {
        scenario: 'burst-flood',
        intensity: 'low',
        requestCount: 20,
      }, token);
      expect(startRes.statusCode).toBe(200);
      expect(startRes.body.ok).toBe(true);
      expect(startRes.body.state).toBe('running');

      // 2. Status
      const statusRes = await request(port, 'GET', '/simulation/status', undefined, token);
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.body.state).toBe('running');

      // 3. Pause
      const pauseRes = await request(port, 'POST', '/simulation/pause', {}, token);
      expect(pauseRes.statusCode).toBe(200);
      expect(pauseRes.body.state).toBe('paused');

      // 4. Resume
      const resumeRes = await request(port, 'POST', '/simulation/resume', {}, token);
      expect(resumeRes.statusCode).toBe(200);
      expect(resumeRes.body.state).toBe('running');

      // 5. Stop
      const stopRes = await request(port, 'POST', '/simulation/stop', {}, token);
      expect(stopRes.statusCode).toBe(200);
      expect(stopRes.body.state).toBe('stopped');

      // 6. Reset
      const resetRes = await request(port, 'POST', '/simulation/reset', {}, token);
      expect(resetRes.statusCode).toBe(200);
      expect(resetRes.body.state).toBe('idle');
    });

    test('rejects concurrent start when already running with 409 Conflict', async () => {
      queryMock
        .mockResolvedValueOnce({
          rows: [{ id: keyId, key_prefix: 'ak_test_01' }],
        } as never)
        .mockResolvedValueOnce({
          rows: [{ max_id: 0 }],
        } as never);

      await request(port, 'POST', '/simulation/start', {
        scenario: 'burst-flood',
        requestCount: 50,
      }, token);

      const secondStart = await request(port, 'POST', '/simulation/start', {
        scenario: 'credential-stuffing',
      }, token);

      expect(secondStart.statusCode).toBe(409);
      expect(secondStart.body.error).toContain('already actively running');

      simulationEngine.stop(tenantId);
    });
  });

  describe('POST /simulation/demo-reset', () => {
    test('cleans decision_log, reputation_history, and redis keys only for caller tenant', async () => {
      const tenantId = 'demo-cleanup-tenant';
      const token = createToken(tenantId, true);
      const keyId = 'demo-clean-key-1';

      queryMock
        // DELETE FROM decision_log
        .mockResolvedValueOnce({ rowCount: 5 } as never)
        // DELETE FROM reputation_history
        .mockResolvedValueOnce({ rowCount: 5 } as never)
        // SELECT id FROM api_keys WHERE tenant_id = $1
        .mockResolvedValueOnce({
          rows: [{ id: keyId }],
        } as never);

      redisMock.keys.mockResolvedValueOnce([`ratelimit:${keyId}:/demo/limited/test:tokens`]);

      const res = await request(port, 'POST', '/simulation/demo-reset', {}, token);
      expect(res.statusCode).toBe(200);
      expect(res.body.ok).toBe(true);

      // Verify decision_log delete query was scoped by tenant_id
      expect(queryMock).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM decision_log'),
        [tenantId]
      );

      // Verify reputation_history delete query was scoped by tenant_id
      expect(queryMock).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM reputation_history'),
        [tenantId]
      );

      // Verify Redis keys were deleted
      expect(redisMock.del).toHaveBeenCalledWith(`reputation:${keyId}`);
      expect(redisMock.del).toHaveBeenCalledWith(`reputation:${keyId}:recent_endpoints`);
      expect(redisMock.del).toHaveBeenCalledWith(`anomaly:${keyId}:stats`);
      expect(redisMock.del).toHaveBeenCalledWith(`anomaly:${keyId}:events`);
    });
  });
});
