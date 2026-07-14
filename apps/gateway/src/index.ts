import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import {
  NaiveTokenBucketRateLimiter,
  TokenBucketRateLimiter,
} from '@adaptive-api-gateway/rate-limiter';
import { pool } from './config/db';
import { redis } from './config/redis';

dotenv.config();

const app = express();
const port = process.env.PORT || 3000;
const instanceId = process.env.HOSTNAME || 'local';
const rateLimiterMode = process.env.RATE_LIMITER_MODE === 'naive' ? 'naive' : 'atomic';
const demoRateLimit = 100;
const demoWindowMs = 60_000;
const demoLimiter = rateLimiterMode === 'naive'
  ? new NaiveTokenBucketRateLimiter(redis)
  : new TokenBucketRateLimiter(redis);

app.use(cors());
app.use(express.json());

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

  const decision = await demoLimiter.checkLimit(
    apiKeyId,
    req.path,
    demoRateLimit,
    demoWindowMs
  );

  res.setHeader('X-RateLimit-Limit', String(demoRateLimit));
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

  res.status(200).json({
    allowed: true,
    instanceId,
    mode: rateLimiterMode,
    remaining: decision.tokensRemaining,
  });
});

app.listen(port, () => {
  console.log(`Gateway service starting on port ${port}`);
  console.log(`Healthcheck endpoint available at http://localhost:${port}/health`);
  console.log(`Rate limiter mode: ${rateLimiterMode}; instance: ${instanceId}`);
});
