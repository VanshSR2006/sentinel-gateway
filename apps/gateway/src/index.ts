import http from 'http';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import jwt from 'jsonwebtoken';
import { Server as SocketIOServer } from 'socket.io';
import {
  getLimiter,
  NaiveTokenBucketRateLimiter,
} from '@adaptive-api-gateway/rate-limiter';
import { EwmaAnomalyDetector } from '@adaptive-api-gateway/anomaly-detection';
import { ReputationScorer } from '@adaptive-api-gateway/reputation';
import { pool } from './config/db';
import { redis } from './config/redis';
import { authRouter, tenantRouter } from './routes/tenant';
import { operatorRouter } from './routes/operator';
import { simulationRouter } from './routes/simulation';
import { simulationEngine } from './services/simulationEngine';
import { getJwtSecret } from './middleware/auth';
import { resolveStrategy } from './services/resolveStrategy';

dotenv.config();

const app = express();
const port = process.env.PORT || 3000;
const instanceId = process.env.HOSTNAME || 'local';
const rateLimiterMode = process.env.RATE_LIMITER_MODE === 'naive' ? 'naive' : 'atomic';
const demoRateLimit = 100;
const demoWindowMs = 60_000;
const naiveDemoLimiter = new NaiveTokenBucketRateLimiter(redis);
const reputationScorer = new ReputationScorer(redis);
const anomalyDetector = new EwmaAnomalyDetector(redis);

// Always explicitly allow the production Vercel frontend origins (both with and without hyphen)
const defaultAllowedOrigins = [
  'https://sentinelgateway.vercel.app',
  'https://sentinel-gateway.vercel.app',
];

// Helper to normalize origins: trim whitespace, strip surrounding quotes, and remove trailing slashes.
export function normalizeOrigin(url: string): string {
  return url.trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '');
}

// Pattern matching for Sentinel Gateway Vercel production and preview deployment URLs
export function isAllowedVercelOrigin(origin: string): boolean {
  return /^https:\/\/(sentinel-?gateway)(-[a-z0-9-]+)?\.vercel\.app$/.test(origin);
}

// Build an allowlist from FRONTEND_URL (single) or FRONTEND_URLS (comma-separated).
const rawFrontendUrls = process.env.FRONTEND_URLS || process.env.FRONTEND_URL || '';
const configuredOrigins = rawFrontendUrls
  .split(',')
  .map(normalizeOrigin)
  .filter(Boolean);

const devOrigins = [
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173',
];

export const allowedOrigins: Set<string> = new Set([
  ...defaultAllowedOrigins.map(normalizeOrigin),
  ...configuredOrigins,
  ...devOrigins,
]);

export const corsOptions: cors.CorsOptions = {
  origin: (requestOrigin, callback) => {
    // Allow non-browser requests (e.g. curl, Postman, health checks) where origin is undefined
    if (!requestOrigin) {
      return callback(null, true);
    }
    const normalized = normalizeOrigin(requestOrigin);
    if (allowedOrigins.has(normalized) || isAllowedVercelOrigin(normalized)) {
      return callback(null, true);
    }
    // Deny origin safely without throwing an Error to prevent Express 500 error responses
    callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Api-Key',
    'x-api-key',
    'Accept',
    'Origin',
    'X-Requested-With',
  ],
  exposedHeaders: [
    'X-RateLimit-Limit',
    'X-Effective-Limit',
    'X-Reputation-Score',
    'X-Reputation-Error-Rate',
    'X-Reputation-Timing-Variance',
    'X-Reputation-Sequence-Score',
    'X-RateLimit-Remaining',
    'X-Gateway-Instance',
    'Retry-After',
  ],
  maxAge: 86400,
  optionsSuccessStatus: 204,
};

// Request logger middleware: makes every request and preflight visible in Render live logs
app.use((req, res, next) => {
  const start = Date.now();
  const origin = req.headers.origin || 'no-origin';
  res.on('finish', () => {
    console.log(
      `[${new Date().toISOString()}] ${req.method} ${req.originalUrl || req.url} ` +
      `status=${res.statusCode} origin=${origin} (${Date.now() - start}ms)`
    );
  });
  next();
});

// Ensure CORS middleware runs before all API routes
app.use(cors(corsOptions));
// Handle OPTIONS preflight requests for all routes
app.options('*', cors(corsOptions));
app.use(express.json());
app.use('/auth', authRouter);
app.use(tenantRouter);
app.use(operatorRouter);
app.use(simulationRouter);

const frontendDirectory = path.resolve(__dirname, '../../frontend');
// Serve the marketing landing page at the site root before static middleware,
// otherwise express.static serves index.html for "/" by default.
app.get('/', (req, res) => {
  res.sendFile(path.resolve(frontendDirectory, 'landing.html'));
});
app.use(express.static(frontendDirectory));

app.get('/health', async (req, res) => {
  const healthStatus: {
    status: string;
    database: string;
    redis: string;
    instanceId: string;
    rateLimiterMode: 'atomic' | 'naive';
    timestamp: string;
    error?: string;
  } = {
    status: 'ok',
    database: 'unknown',
    redis: 'unknown',
    instanceId,
    rateLimiterMode,
    timestamp: new Date().toISOString(),
  };

  try {
    await pool.query('SELECT 1');
    healthStatus.database = 'connected';
  } catch (err: any) {
    healthStatus.database = 'disconnected';
    healthStatus.status = 'error';
    healthStatus.error = `DB Error: ${err.message}`;
  }

  try {
    const pingResult = await redis.ping();
    if (pingResult === 'PONG') {
      healthStatus.redis = 'connected';
    } else {
      healthStatus.redis = `unexpected response: ${pingResult}`;
      healthStatus.status = 'error';
    }
  } catch (err: any) {
    healthStatus.redis = 'disconnected';
    healthStatus.status = 'error';
    healthStatus.error = healthStatus.error 
      ? `${healthStatus.error} | Redis Error: ${err.message}`
      : `Redis Error: ${err.message}`;
  }

  const statusCode = healthStatus.status === 'ok' ? 200 : 500;
  res.status(statusCode).json(healthStatus);
});

function getDemoResponseStatus(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{3}$/.test(value)) {
    return 200;
  }

  const statusCode = Number(value);
  return statusCode >= 200 && statusCode <= 599 ? statusCode : 200;
}

interface TriggerFeatureItem {
  feature: string;
  value: number;
  baseline?: number;
  zScore?: number;
  description?: string;
}

async function recordCompletedRequest(
  apiKeyId: string,
  endpoint: string,
  statusCode: number,
): Promise<void> {
  const timestamp = Date.now();
  try {
    const [reputation, anomaly] = await Promise.all([
      reputationScorer.recordOutcome(apiKeyId, endpoint, { statusCode, timestamp }),
      anomalyDetector.detectAnomaly(apiKeyId, {
        errorRate: statusCode >= 400 && statusCode <= 599 ? 1 : 0,
        timestamp,
      }),
    ]);

    const isTimingAnomaly = reputation.updateCount >= 5 && reputation.timingVariance < 0.05;
    const isThrottled = statusCode === 429;
    const isBlocked = statusCode === 403;

    if (!anomaly.flagged && !isTimingAnomaly && !isThrottled && !isBlocked) return;

    const whitelist = await pool.query(
      `SELECT 1 FROM api_keys
       WHERE id = $1 AND whitelisted_until > now()`,
      [apiKeyId]
    );
    if (whitelist.rows.length > 0) return;

    const combinedTriggers: TriggerFeatureItem[] = [...(anomaly.triggers || [])];

    if (isTimingAnomaly) {
      combinedTriggers.push({
        feature: 'timing_variance',
        value: Math.round(reputation.timingVariance * 1000) / 1000,
        baseline: 0.5,
        zScore: -3.5,
        description: 'Low timing variance detected automated machine-like behavior',
      });
    }

    if (isThrottled && !combinedTriggers.some(t => t.feature === 'request_rate')) {
      combinedTriggers.push({
        feature: 'request_rate',
        value: 1,
        baseline: 0,
        zScore: 3.5,
        description: 'Adaptive request rate limit exceeded (HTTP 429)',
      });
    }

    const decision = isThrottled ? 'throttle' : isBlocked ? 'block' : 'allow';

    await pool.query(
      `INSERT INTO decision_log
        (api_key_id, endpoint, decision, reason_features, reputation_score_at_time)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [
        apiKeyId,
        endpoint,
        decision,
        JSON.stringify({ anomaly: combinedTriggers }),
        reputation.overall,
      ]
    );
  } catch (error: unknown) {
    // Detection and audit logging must not turn a completed gateway response into an error.
    console.error('Error recording request behaviour:', error);
  }
}

// Temporary Phase 3 endpoint. It is intentionally separate from the production API surface.
app.get('/demo/limited/:runId', async (req, res) => {
  const apiKeyId = req.header('x-api-key');
  const { runId } = req.params;

  if (!apiKeyId) {
    res.status(400).json({ error: 'x-api-key header is required' });
    return;
  }

  if (!/^[a-zA-Z0-9-]{1,80}$/.test(runId)) {
    res.status(400).json({ error: 'runId must contain only letters, numbers, and hyphens' });
    return;
  }

  // Ownership / existence guard ─────────────────────────────────────────────
  // Confirm the supplied key ID maps to an active, non-revoked api_keys row
  // before it touches any rate-limiter state or decision_log data.  This
  // prevents arbitrary or fabricated UUIDs from polluting Redis counters and
  // the analytics tables.
  try {
    const keyCheck = await pool.query(
      `SELECT id FROM api_keys WHERE id = $1 AND active = true AND revoked_at IS NULL`,
      [apiKeyId],
    );
    if (keyCheck.rows.length === 0) {
      res.status(401).json({ error: 'Invalid or inactive API key' });
      return;
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error validating API key existence:', message);
    res.status(500).json({ error: 'Unable to validate API key' });
    return;
  }
  // ─────────────────────────────────────────────────────────────────────────

  res.once('finish', () => {
    void recordCompletedRequest(apiKeyId, req.path, res.statusCode);
  });

  try {
    const strategy = await resolveStrategy(apiKeyId, req.path);
    const reputation = await reputationScorer.getReputationScore(apiKeyId);
    const effectiveLimit = Math.max(
      1,
      Math.round(strategy.baseLimit * (0.5 + reputation.overall / 200))
    );
    const limiter = rateLimiterMode === 'naive'
      ? naiveDemoLimiter
      : getLimiter(strategy.strategy, redis);
    const decision = await limiter.checkLimit(
      apiKeyId,
      req.path,
      effectiveLimit,
      demoWindowMs
    );

    res.setHeader('X-RateLimit-Limit', String(strategy.baseLimit));
    res.setHeader('X-Effective-Limit', String(effectiveLimit));
    res.setHeader('X-Reputation-Score', String(reputation.overall));
    res.setHeader('X-Reputation-Error-Rate', String(reputation.errorRate));
    res.setHeader('X-Reputation-Timing-Variance', String(reputation.timingVariance));
    res.setHeader('X-Reputation-Sequence-Score', String(reputation.sequenceScore));
    res.setHeader('X-RateLimit-Remaining', String(decision.tokensRemaining));
    res.setHeader('X-Gateway-Instance', instanceId);

    if (!decision.allowed) {
      if (decision.retryAfterMs !== undefined) {
        res.setHeader('Retry-After', String(Math.ceil(decision.retryAfterMs / 1000)));
      }
      res.status(429).json({
        allowed: false,
        instanceId,
        mode: rateLimiterMode,
        retryAfterMs: decision.retryAfterMs,
      });
      return;
    }

    const responseStatus = getDemoResponseStatus(req.query.responseStatus);
    res.status(responseStatus).json({
      allowed: true,
      instanceId,
      mode: rateLimiterMode,
      remaining: decision.tokensRemaining,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error handling limited request:', error);
    res.status(500).json({ error: 'Unable to evaluate request', detail: message });
  }
});

const server = http.createServer(app);

const io = new SocketIOServer(server, {
  cors: corsOptions,
  path: '/socket.io',
});

// Socket.io authentication and room attachment
io.use((socket, next) => {
  const token = (socket.handshake.auth?.token || socket.handshake.query?.token) as string | undefined;
  if (!token || typeof token !== 'string') {
    return next(new Error('Authentication token required'));
  }
  try {
    const payload = jwt.verify(token, getJwtSecret()) as { tenantId?: string; name?: string; isDemoUser?: boolean };
    if (!payload || !payload.tenantId) {
      return next(new Error('Invalid token'));
    }
    socket.data.tenantId = payload.tenantId;
    socket.data.name = payload.name;
    socket.data.isDemoUser = Boolean(payload.isDemoUser);
    next();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    next(new Error(`Authentication failed: ${message}`));
  }
});

server.on('listening', () => {
  const addr = server.address();
  if (addr && typeof addr === 'object' && addr.port) {
    simulationEngine.setPort(addr.port);
  }
});

io.on('connection', (socket) => {
  const tenantId = socket.data.tenantId as string;
  socket.join(`tenant:${tenantId}`);

  // Send initial status on connect
  const status = simulationEngine.getStatus(tenantId);
  socket.emit('simulation:status', { tenantId, ...status });

  socket.on('simulation:start', async (config, cb) => {
    try {
      const res = await simulationEngine.start(tenantId, config || { scenario: 'burst-flood' });
      if (typeof cb === 'function') cb({ ok: true, ...res });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (typeof cb === 'function') cb({ ok: false, error: msg });
    }
  });

  socket.on('simulation:pause', (_data, cb) => {
    const ok = simulationEngine.pause(tenantId);
    if (typeof cb === 'function') cb({ ok });
  });

  socket.on('simulation:resume', (_data, cb) => {
    const ok = simulationEngine.resume(tenantId);
    if (typeof cb === 'function') cb({ ok });
  });

  socket.on('simulation:stop', (_data, cb) => {
    const ok = simulationEngine.stop(tenantId);
    if (typeof cb === 'function') cb({ ok });
  });

  socket.on('simulation:reset', (_data, cb) => {
    const ok = simulationEngine.reset(tenantId);
    if (typeof cb === 'function') cb({ ok });
  });
});

// Forward simulation engine events to tenant rooms
simulationEngine.on('status', (data: { tenantId: string }) => {
  io.to(`tenant:${data.tenantId}`).emit('simulation:status', data);
});

simulationEngine.on('request', (data: { tenantId: string; event: unknown }) => {
  io.to(`tenant:${data.tenantId}`).emit('simulation:request', data.event);
});

simulationEngine.on('metrics', (data: { tenantId: string; metrics: unknown }) => {
  io.to(`tenant:${data.tenantId}`).emit('simulation:metrics', data.metrics);
});

simulationEngine.on('decision', (data: { tenantId: string; decision: unknown }) => {
  io.to(`tenant:${data.tenantId}`).emit('simulation:decision', data.decision);
});

simulationEngine.on('complete', (data: { tenantId: string; summary: unknown }) => {
  io.to(`tenant:${data.tenantId}`).emit('simulation:complete', data.summary);
});

simulationEngine.on('error', (data: { tenantId: string; message: string }) => {
  io.to(`tenant:${data.tenantId}`).emit('simulation:error', { error: data.message });
});

export { app, server, io };

if (require.main === module) {
  simulationEngine.setPort(Number(port));
  server.listen(port, () => {
    console.log(`Gateway service starting on port ${port}`);
    console.log(`Healthcheck endpoint available at http://localhost:${port}/health`);
    console.log(`Rate limiter mode: ${rateLimiterMode}; instance: ${instanceId}`);
  });
}
