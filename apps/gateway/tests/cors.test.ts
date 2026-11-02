import http from 'http';
import { pool } from '../src/config/db';

jest.mock('../src/config/db', () => ({
  pool: { query: jest.fn() },
}));

jest.mock('../src/config/redis', () => ({
  redis: {},
}));

import { app, normalizeOrigin, allowedOrigins, isAllowedVercelOrigin } from '../src/index';

interface HttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...headers,
          ...(body !== undefined ? { 'content-length': String(Buffer.byteLength(body)) } : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: data,
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

describe('CORS configuration and preflight handling', () => {
  let server: http.Server;
  let port: number;

  beforeAll((done) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (typeof address === 'object' && address !== null) {
        port = address.port;
      }
      done();
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  describe('normalizeOrigin helper', () => {
    it('strips leading and trailing whitespace', () => {
      expect(normalizeOrigin('  https://sentinel-gateway.vercel.app  ')).toBe(
        'https://sentinel-gateway.vercel.app',
      );
    });

    it('strips surrounding single and double quotes', () => {
      expect(normalizeOrigin('"https://sentinel-gateway.vercel.app"')).toBe(
        'https://sentinel-gateway.vercel.app',
      );
      expect(normalizeOrigin("'https://sentinel-gateway.vercel.app'")).toBe(
        'https://sentinel-gateway.vercel.app',
      );
    });

    it('strips trailing slashes', () => {
      expect(normalizeOrigin('https://sentinel-gateway.vercel.app/')).toBe(
        'https://sentinel-gateway.vercel.app',
      );
      expect(normalizeOrigin('https://sentinel-gateway.vercel.app///')).toBe(
        'https://sentinel-gateway.vercel.app',
      );
    });
  });

  describe('Allowed origins set and Vercel pattern matching', () => {
    it('contains both sentinelgateway.vercel.app and sentinel-gateway.vercel.app', () => {
      expect(allowedOrigins.has('https://sentinelgateway.vercel.app')).toBe(true);
      expect(allowedOrigins.has('https://sentinel-gateway.vercel.app')).toBe(true);
    });

    it('validates Vercel pattern matching for preview domains', () => {
      expect(isAllowedVercelOrigin('https://sentinelgateway.vercel.app')).toBe(true);
      expect(isAllowedVercelOrigin('https://sentinel-gateway.vercel.app')).toBe(true);
      expect(isAllowedVercelOrigin('https://sentinelgateway-preview-12.vercel.app')).toBe(true);
      expect(isAllowedVercelOrigin('https://sentinel-gateway-git-main.vercel.app')).toBe(true);
      expect(isAllowedVercelOrigin('https://evil-sentinelgateway.com')).toBe(false);
      expect(isAllowedVercelOrigin('https://otherapp.vercel.app')).toBe(false);
    });
  });

  describe('OPTIONS preflight handling', () => {
    it('correctly handles OPTIONS preflight for /auth/signup from sentinelgateway.vercel.app (no hyphen)', async () => {
      const res = await sendRequest(
        port,
        'OPTIONS',
        '/auth/signup',
        {
          Origin: 'https://sentinelgateway.vercel.app',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Content-Type,Authorization',
        },
      );

      expect(res.statusCode).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe(
        'https://sentinelgateway.vercel.app',
      );
      expect(res.headers['access-control-allow-credentials']).toBe('true');
      expect(res.headers['access-control-allow-methods']).toContain('POST');
      expect(res.headers['access-control-allow-headers']).toContain('Content-Type');
      expect(res.headers['access-control-max-age']).toBe('86400');
    });

    it('correctly handles OPTIONS preflight for /auth/signup from sentinel-gateway.vercel.app (with hyphen)', async () => {
      const res = await sendRequest(
        port,
        'OPTIONS',
        '/auth/signup',
        {
          Origin: 'https://sentinel-gateway.vercel.app',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Content-Type',
        },
      );

      expect(res.statusCode).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe(
        'https://sentinel-gateway.vercel.app',
      );
      expect(res.headers['access-control-allow-credentials']).toBe('true');
      expect(res.headers['access-control-allow-methods']).toContain('POST');
      expect(res.headers['access-control-allow-headers']).toContain('Content-Type');
      expect(res.headers['access-control-max-age']).toBe('86400');
    });

    it('correctly handles OPTIONS preflight for /auth/login from sentinelgateway.vercel.app', async () => {
      const res = await sendRequest(
        port,
        'OPTIONS',
        '/auth/login',
        {
          Origin: 'https://sentinelgateway.vercel.app',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Content-Type',
        },
      );

      expect(res.statusCode).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe(
        'https://sentinelgateway.vercel.app',
      );
      expect(res.headers['access-control-allow-credentials']).toBe('true');
    });

    it('denies preflight from unauthorized origin without throwing 500', async () => {
      const res = await sendRequest(
        port,
        'OPTIONS',
        '/auth/signup',
        {
          Origin: 'https://malicious-untrusted-site.com',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Content-Type',
        },
      );

      // Should NOT be a 500 error!
      expect(res.statusCode).not.toBe(500);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  describe('Actual requests with Origin header', () => {
    it('sets CORS headers on POST /auth/signup response', async () => {
      const res = await sendRequest(
        port,
        'POST',
        '/auth/signup',
        {
          Origin: 'https://sentinel-gateway.vercel.app',
          'Content-Type': 'application/json',
        },
        JSON.stringify({}),
      );

      // Even if validation fails (400), CORS headers must be present
      expect(res.statusCode).toBe(400);
      expect(res.headers['access-control-allow-origin']).toBe(
        'https://sentinel-gateway.vercel.app',
      );
      expect(res.headers['access-control-allow-credentials']).toBe('true');
    });

    it('sets CORS headers on POST /auth/login response', async () => {
      const res = await sendRequest(
        port,
        'POST',
        '/auth/login',
        {
          Origin: 'https://sentinel-gateway.vercel.app',
          'Content-Type': 'application/json',
        },
        JSON.stringify({}),
      );

      // Even if validation fails (400), CORS headers must be present
      expect(res.statusCode).toBe(400);
      expect(res.headers['access-control-allow-origin']).toBe(
        'https://sentinel-gateway.vercel.app',
      );
      expect(res.headers['access-control-allow-credentials']).toBe('true');
    });

    it('allows non-browser requests without Origin header', async () => {
      const res = await sendRequest(
        port,
        'POST',
        '/auth/signup',
        {
          'Content-Type': 'application/json',
        },
        JSON.stringify({}),
      );

      expect(res.statusCode).toBe(400); // Bad request, not a CORS failure
    });
  });
});
