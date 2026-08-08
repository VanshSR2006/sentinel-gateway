import bcrypt from 'bcryptjs';
import fs from 'fs';
import http from 'http';
import jwt, { JwtPayload } from 'jsonwebtoken';
import path from 'path';
import { pool } from '../src/config/db';

jest.mock('../src/config/db', () => ({
  pool: { query: jest.fn() },
}));

jest.mock('../src/config/redis', () => ({
  redis: {},
}));

import { app } from '../src/index';

interface TestResponse {
  statusCode: number;
  body: Record<string, unknown>;
}

const queryMock = pool.query as jest.MockedFunction<typeof pool.query>;
const jwtSecret = process.env.JWT_SECRET ?? 'development-only-change-me';

function tenantToken(tenantId: string): string {
  return jwt.sign({ tenantId }, jwtSecret, { expiresIn: '1h' });
}

async function request(
  port: number,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: Record<string, unknown>,
  token?: string,
): Promise<TestResponse> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const requestHandle = http.request({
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

describe('tenant-facing auth and API-key routes', () => {
  let server: http.Server;
  let port: number;

  beforeEach(async () => {
    jest.clearAllMocks();
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server did not expose a TCP port.');
    port = address.port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });

  test('signs up with a bcrypt password hash and returns a JWT', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [{ id: 'tenant-a', email: 'person@example.com', plan_tier: 'free', has_completed_onboarding: false }],
    } as never);

    const response = await request(port, 'POST', '/auth/signup', {
      email: 'person@example.com',
      password: 'correct horse battery staple',
    });

    expect(response.statusCode).toBe(201);
    const queryArguments = queryMock.mock.calls[0][1] as unknown[];
    expect(await bcrypt.compare('correct horse battery staple', String(queryArguments[1]))).toBe(true);
    expect((jwt.verify(String(response.body.token), jwtSecret) as JwtPayload).tenantId).toBe('tenant-a');
    expect((response.body.tenant as Record<string, unknown>).has_completed_onboarding).toBe(false);
  });

  test('routes a new signup through onboarding, marks it complete, and keeps login directed to the dashboard', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [{ id: 'tenant-a', email: 'person@example.com', plan_tier: 'free', has_completed_onboarding: false }],
    } as never);
    const signup = await request(port, 'POST', '/auth/signup', {
      email: 'person@example.com', password: 'correct horse battery staple',
    });
    expect(signup.statusCode).toBe(201);
    expect((signup.body.tenant as Record<string, unknown>).has_completed_onboarding).toBe(false);

    queryMock.mockResolvedValueOnce({ rows: [{ has_completed_onboarding: true }] } as never);
    const completed = await request(port, 'POST', '/tenant/onboarding-complete', undefined, tenantToken('tenant-a'));
    expect(completed.statusCode).toBe(200);
    expect(completed.body.has_completed_onboarding).toBe(true);
    expect(queryMock.mock.calls[1][1]).toEqual(['tenant-a']);

    const passwordHash = await bcrypt.hash('correct-password', 12);
    queryMock.mockResolvedValueOnce({
      rows: [{
        id: 'tenant-a', email: 'person@example.com', password_hash: passwordHash, plan_tier: 'free',
      }],
    } as never);
    const login = await request(port, 'POST', '/auth/login', {
      email: 'person@example.com', password: 'correct-password',
    });
    expect(login.statusCode).toBe(200);

    const landingPage = fs.readFileSync(path.resolve(__dirname, '../../frontend/landing.html'), 'utf8');
    expect(landingPage).toMatch(/handleSignup[\s\S]*window\.location\.href = 'onboarding\.html'/);
    expect(landingPage).toMatch(/handleLogin[\s\S]*window\.location\.href = 'dashboard\.html'/);
  });

  test('logs in a valid tenant and rejects a wrong password', async () => {
    const passwordHash = await bcrypt.hash('correct-password', 12);
    queryMock.mockResolvedValueOnce({
      rows: [{ id: 'tenant-a', email: 'person@example.com', password_hash: passwordHash, plan_tier: 'free' }],
    } as never);
    const accepted = await request(port, 'POST', '/auth/login', {
      email: 'person@example.com', password: 'correct-password',
    });

    queryMock.mockResolvedValueOnce({
      rows: [{ id: 'tenant-a', email: 'person@example.com', password_hash: passwordHash, plan_tier: 'free' }],
    } as never);
    const rejected = await request(port, 'POST', '/auth/login', {
      email: 'person@example.com', password: 'wrong-password',
    });

    expect(accepted.statusCode).toBe(200);
    expect(accepted.body.token).toEqual(expect.any(String));
    expect(rejected.statusCode).toBe(401);
  });

  test('creates an API key once, stores only its bcrypt hash, and lists no raw key', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [{
        id: 'key-a', key_prefix: 'agk_12345678', label: 'primary', base_limit: 250,
        strategy: 'token_bucket', active: true, created_at: '2026-01-01T00:00:00.000Z', revoked_at: null,
      }],
    } as never);
    const created = await request(port, 'POST', '/keys', {
      label: 'primary', strategy: 'token_bucket', baseLimit: 250,
    }, tenantToken('tenant-a'));

    const createdKey = created.body.key as Record<string, unknown>;
    const insertArguments = queryMock.mock.calls[0][1] as unknown[];
    expect(created.statusCode).toBe(201);
    expect(typeof createdKey.rawKey).toBe('string');
    expect(await bcrypt.compare(String(createdKey.rawKey), String(insertArguments[1]))).toBe(true);

    queryMock.mockResolvedValueOnce({
      rows: [{
        id: 'key-a', key_prefix: 'agk_12345678', label: 'primary', base_limit: 250,
        strategy: 'token_bucket', active: true, created_at: '2026-01-01T00:00:00.000Z', revoked_at: null,
      }],
    } as never);
    const listed = await request(port, 'GET', '/keys', undefined, tenantToken('tenant-a'));
    const listedKey = (listed.body.keys as Record<string, unknown>[])[0];
    expect(listed.statusCode).toBe(200);
    expect(listedKey.rawKey).toBeUndefined();
    expect(listedKey.key_hash).toBeUndefined();
  });

  test('updates strategy and limit only for the authenticated tenant', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [{
        id: 'key-a', key_prefix: 'agk_12345678', label: null, base_limit: 300,
        strategy: 'sliding_window_log', active: true, created_at: '2026-01-01T00:00:00.000Z', revoked_at: null,
      }],
    } as never);
    const updated = await request(port, 'PATCH', '/keys/key-a', {
      strategy: 'sliding_window_log', baseLimit: 300,
    }, tenantToken('tenant-a'));

    expect(updated.statusCode).toBe(200);
    expect(queryMock.mock.calls[0][1]).toEqual([
      'key-a', 'tenant-a', 'sliding_window_log', 300,
    ]);
  });

  test('does not expose or update a different tenant’s API key', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] } as never);
    const response = await request(port, 'PATCH', '/keys/key-owned-by-tenant-b', {
      baseLimit: 500,
    }, tenantToken('tenant-a'));

    expect(response.statusCode).toBe(404);
    expect(queryMock.mock.calls[0][1]).toEqual([
      'key-owned-by-tenant-b', 'tenant-a', null, 500,
    ]);
  });
});
