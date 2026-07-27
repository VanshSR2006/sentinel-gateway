import { Request, Response, Router } from 'express';
import { pool } from '../config/db';
import { redis } from '../config/redis';
import { requireOperator } from '../middleware/auth';

const defaultWhitelistMinutes = 60;
const maximumWhitelistMinutes = 24 * 60;

function readNumber(body: unknown, field: string): number | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value = (body as Record<string, unknown>)[field];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readString(body: unknown, field: string): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value = (body as Record<string, unknown>)[field];
  return typeof value === 'string' ? value.trim() : undefined;
}

export const operatorRouter = Router();

operatorRouter.use('/operator', requireOperator);

operatorRouter.get('/operator/overview', async (_req: Request, res: Response) => {
  try {
    const [today, anomalies, consumers] = await Promise.all([
      pool.query(
        `SELECT COUNT(*)::int AS total_requests_today
         FROM decision_log
         WHERE created_at >= date_trunc('day', now())`
      ),
      pool.query(
        `SELECT COUNT(*)::int AS active_anomalies
         FROM decision_log
         WHERE reason_features IS NOT NULL
           AND created_at >= now() - INTERVAL '1 hour'`
      ),
      pool.query(
        `SELECT ak.id AS api_key_id,
                t.email,
                ak.key_prefix,
                COUNT(dl.id)::int AS request_count,
                COALESCE((
                  SELECT rh.score
                  FROM reputation_history rh
                  WHERE rh.api_key_id = ak.id
                  ORDER BY rh.recorded_at DESC
                  LIMIT 1
                ), 50)::numeric AS current_reputation_score
         FROM api_keys ak
         INNER JOIN tenants t ON t.id = ak.tenant_id
         LEFT JOIN decision_log dl
           ON dl.api_key_id = ak.id
          AND dl.created_at >= now() - INTERVAL '1 hour'
         GROUP BY ak.id, t.email, ak.key_prefix
         ORDER BY request_count DESC, t.email ASC, ak.key_prefix ASC
         LIMIT 10`
      ),
    ]);
    res.json({
      totalRequestsToday: today.rows[0]?.total_requests_today ?? 0,
      activeAnomalies: anomalies.rows[0]?.active_anomalies ?? 0,
      topConsumers: consumers.rows,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error reading operator overview:', message);
    res.status(500).json({ error: 'Unable to read operator overview' });
  }
});

operatorRouter.get('/operator/endpoints', async (_req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `SELECT id, path_pattern, cost, strategy, active, created_at
       FROM endpoint_costs
       ORDER BY path_pattern ASC`
    );
    res.json({ endpoints: result.rows });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error reading endpoint costs:', message);
    res.status(500).json({ error: 'Unable to read endpoint configurations' });
  }
});

operatorRouter.post('/operator/endpoints', async (req: Request, res: Response) => {
  const pathPattern = readString(req.body, 'pathPattern');
  const cost = readNumber(req.body, 'cost') ?? 1;
  const strategy = readString(req.body, 'strategy') ?? 'token_bucket';
  const active = typeof req.body?.active === 'boolean' ? req.body.active : true;

  if (!pathPattern || !pathPattern.startsWith('/')) {
    res.status(400).json({ error: 'pathPattern must be a non-empty string starting with /' });
    return;
  }

  try {
    const result = await pool.query(
      `INSERT INTO endpoint_costs (path_pattern, cost, strategy, active)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (path_pattern) DO UPDATE
         SET cost = EXCLUDED.cost, strategy = EXCLUDED.strategy, active = EXCLUDED.active
       RETURNING id, path_pattern, cost, strategy, active, created_at`,
      [pathPattern, cost, strategy, active]
    );
    res.status(201).json({ endpoint: result.rows[0] });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error saving endpoint configuration:', message);
    res.status(500).json({ error: 'Unable to save endpoint configuration' });
  }
});

operatorRouter.patch('/operator/endpoints/:id', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const cost = readNumber(req.body, 'cost');
  const strategy = readString(req.body, 'strategy');
  const active = typeof req.body?.active === 'boolean' ? req.body.active : undefined;

  if (!Number.isInteger(id) || id < 1) {
    res.status(400).json({ error: 'Invalid endpoint ID' });
    return;
  }

  try {
    const result = await pool.query(
      `UPDATE endpoint_costs
       SET cost = COALESCE($2, cost),
           strategy = COALESCE($3, strategy),
           active = COALESCE($4, active)
       WHERE id = $1
       RETURNING id, path_pattern, cost, strategy, active, created_at`,
      [id, cost ?? null, strategy ?? null, active ?? null]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'Endpoint configuration not found' });
      return;
    }
    res.json({ endpoint: result.rows[0] });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error updating endpoint config:', message);
    res.status(500).json({ error: 'Unable to update endpoint configuration' });
  }
});

operatorRouter.get('/operator/throughput', async (_req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `SELECT
         date_trunc('minute', created_at) AS time_bucket,
         COUNT(*)::int AS total_requests,
         COUNT(*) FILTER (WHERE decision = 'throttle')::int AS throttled_requests,
         COUNT(*) FILTER (WHERE decision = 'allow')::int AS allowed_requests
       FROM decision_log
       WHERE created_at >= now() - INTERVAL '1 hour'
       GROUP BY time_bucket
       ORDER BY time_bucket ASC`
    );
    res.json({ throughput: result.rows });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error reading operator throughput:', message);
    res.status(500).json({ error: 'Unable to read operator throughput' });
  }
});

operatorRouter.get('/operator/keys/:id', async (req: Request, res: Response) => {
  const keyId = req.params.id;
  try {
    const keyResult = await pool.query(
      `SELECT ak.id, ak.key_prefix, ak.label, ak.base_limit, ak.strategy,
              ak.active, ak.whitelisted_until, ak.created_at, t.email AS tenant_email
       FROM api_keys ak
       INNER JOIN tenants t ON t.id = ak.tenant_id
       WHERE ak.id = $1`,
      [keyId]
    );
    if (keyResult.rows.length === 0) {
      res.status(404).json({ error: 'API key not found' });
      return;
    }

    const [decisions, history] = await Promise.all([
      pool.query(
        `SELECT id, endpoint, decision, reason_features, reputation_score_at_time, created_at
         FROM decision_log
         WHERE api_key_id = $1 AND reason_features IS NOT NULL
         ORDER BY created_at DESC
         LIMIT 100`,
        [keyId]
      ),
      pool.query(
        `SELECT score, recorded_at
         FROM reputation_history
         WHERE api_key_id = $1
         ORDER BY recorded_at ASC`,
        [keyId]
      ),
    ]);
    res.json({ key: keyResult.rows[0], decisions: decisions.rows, reputationHistory: history.rows });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error reading operator key drill-down:', message);
    res.status(500).json({ error: 'Unable to read operator key drill-down' });
  }
});

operatorRouter.post('/operator/keys/:id/whitelist', async (req: Request, res: Response) => {
  const durationMinutes = readNumber(req.body, 'durationMinutes') ?? defaultWhitelistMinutes;
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > maximumWhitelistMinutes) {
    res.status(400).json({ error: 'durationMinutes must be a positive integer no greater than 1440' });
    return;
  }

  try {
    const result = await pool.query(
      `UPDATE api_keys
       SET whitelisted_until = now() + ($2 * INTERVAL '1 minute')
       WHERE id = $1
       RETURNING id, key_prefix, whitelisted_until`,
      [req.params.id, durationMinutes]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'API key not found' });
      return;
    }
    res.json({ key: result.rows[0] });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error whitelisting API key:', message);
    res.status(500).json({ error: 'Unable to whitelist API key' });
  }
});

operatorRouter.post('/operator/keys/:id/block', async (req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `UPDATE api_keys SET active = false
       WHERE id = $1
       RETURNING id, key_prefix, active`,
      [req.params.id]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'API key not found' });
      return;
    }
    const cacheKeys = await redis.keys(`strategyresolve:${req.params.id}:*`);
    if (cacheKeys.length > 0) {
      await redis.del(...cacheKeys);
    }
    res.json({ key: result.rows[0] });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error blocking API key:', message);
    res.status(500).json({ error: 'Unable to block API key' });
  }
});
