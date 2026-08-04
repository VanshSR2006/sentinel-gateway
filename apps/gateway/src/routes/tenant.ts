import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { Request, Response, Router } from 'express';
import { pool } from '../config/db';
import { issueTenantToken, requireAuth } from '../middleware/auth';
import { StrategyName } from '../services/resolveStrategy';

const passwordRounds = 12;
const validStrategies: StrategyName[] = [
  'token_bucket',
  'sliding_window_log',
  'sliding_window_counter',
];

interface TenantRow {
  id: string;
  email: string;
  password_hash: string;
  plan_tier: string;
  name: string | null;
}

interface SignupTenantRow {
  id: string;
  email: string;
  plan_tier: string;
  has_completed_onboarding: boolean;
  name: string | null;
}

interface ApiKeyRow {
  id: string;
  key_prefix: string;
  label: string | null;
  base_limit: number;
  strategy: StrategyName;
  active: boolean;
  created_at: string;
  revoked_at: string | null;
}

function readString(body: unknown, field: string): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value = (body as Record<string, unknown>)[field];
  return typeof value === 'string' ? value.trim() : undefined;
}

function readNumber(body: unknown, field: string): number | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value = (body as Record<string, unknown>)[field];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readStrategy(body: unknown): StrategyName | undefined {
  const strategy = readString(body, 'strategy');
  return strategy !== undefined && validStrategies.includes(strategy as StrategyName)
    ? strategy as StrategyName
    : undefined;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && 'code' in error && (error as { code?: unknown }).code === '23505';
}

export const authRouter = Router();
export const tenantRouter = Router();

authRouter.post('/signup', async (req: Request, res: Response) => {
  const email = readString(req.body, 'email')?.toLowerCase();
  const password = readString(req.body, 'password');
  const name = readString(req.body, 'name');
  const phone = readString(req.body, 'phone');
  if (!email || !/^\S+@\S+\.\S+$/.test(email) || !password || password.length < 8) {
    res.status(400).json({ error: 'A valid email and password of at least 8 characters are required' });
    return;
  }
  if (!name) {
    res.status(400).json({ error: 'Name is required' });
    return;
  }

  try {
    const passwordHash = await bcrypt.hash(password, passwordRounds);
    const result = await pool.query(
      `INSERT INTO tenants (email, password_hash, name, phone)
       VALUES ($1, $2, $3, $4)
       RETURNING id, email, plan_tier, has_completed_onboarding, name`,
      [email, passwordHash, name, phone ?? null]
    );
    const tenant = result.rows[0] as SignupTenantRow;
    res.status(201).json({ tenant, token: issueTenantToken(tenant.id, tenant.name ?? undefined) });
  } catch (error: unknown) {
    if (isUniqueViolation(error)) {
      res.status(409).json({ error: 'An account with this email already exists' });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error signing up tenant:', message);
    res.status(500).json({ error: 'Unable to create account' });
  }
});

authRouter.post('/login', async (req: Request, res: Response) => {
  const email = readString(req.body, 'email')?.toLowerCase();
  const password = readString(req.body, 'password');
  if (!email || !password) {
    res.status(400).json({ error: 'Email and password are required' });
    return;
  }

  try {
    const result = await pool.query(
      `SELECT id, email, password_hash, plan_tier, name
       FROM tenants WHERE email = $1`,
      [email]
    );
    if (result.rows.length === 0) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }
    const tenant = result.rows[0] as TenantRow;
    const passwordMatches = await bcrypt.compare(password, tenant.password_hash);
    if (!passwordMatches) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }
    res.json({
      tenant: { id: tenant.id, email: tenant.email, plan_tier: tenant.plan_tier, name: tenant.name },
      token: issueTenantToken(tenant.id, tenant.name ?? undefined),
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error logging in tenant:', error);
    res.status(500).json({ error: 'Unable to log in' });
  }
});

tenantRouter.post('/tenant/onboarding-complete', requireAuth, async (req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `UPDATE tenants
       SET has_completed_onboarding = true, updated_at = now()
       WHERE id = $1
       RETURNING has_completed_onboarding`,
      [req.tenantId]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'Tenant not found' });
      return;
    }
    res.json({ has_completed_onboarding: result.rows[0].has_completed_onboarding === true });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error completing onboarding:', message);
    res.status(500).json({ error: 'Unable to complete onboarding' });
  }
});

tenantRouter.post('/keys', requireAuth, async (req: Request, res: Response) => {
  const label = readString(req.body, 'label') ?? null;
  const providedStrategy = readString(req.body, 'strategy');
  const strategy = readStrategy(req.body) ?? 'sliding_window_counter';
  const baseLimit = readNumber(req.body, 'baseLimit') ?? 100;
  if ((providedStrategy !== undefined && !readStrategy(req.body))
    || !Number.isInteger(baseLimit) || baseLimit < 1) {
    res.status(400).json({ error: 'strategy must be valid and baseLimit must be a positive integer' });
    return;
  }

  try {
    const rawKey = `agk_${crypto.randomBytes(32).toString('hex')}`;
    const keyHash = await bcrypt.hash(rawKey, passwordRounds);
    const result = await pool.query(
      `INSERT INTO api_keys (tenant_id, key_hash, key_prefix, label, base_limit, strategy)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, key_prefix, label, base_limit, strategy, active, created_at, revoked_at`,
      [req.tenantId, keyHash, rawKey.slice(0, 8), label, baseLimit, strategy]
    );
    const key = result.rows[0] as ApiKeyRow;
    res.status(201).json({ key: { ...key, rawKey } });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error creating API key:', message);
    res.status(500).json({ error: 'Unable to create API key' });
  }
});

tenantRouter.get('/keys', requireAuth, async (req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `SELECT id, key_prefix, label, base_limit, strategy, active, created_at, revoked_at
       FROM api_keys WHERE tenant_id = $1 ORDER BY created_at DESC`,
      [req.tenantId]
    );
    res.json({ keys: result.rows as ApiKeyRow[] });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error listing API keys:', message);
    res.status(500).json({ error: 'Unable to list API keys' });
  }
});

tenantRouter.patch('/keys/:id', requireAuth, async (req: Request, res: Response) => {
  const providedStrategy = readString(req.body, 'strategy');
  const strategy = readStrategy(req.body);
  const baseLimit = readNumber(req.body, 'baseLimit');
  if ((providedStrategy !== undefined && !strategy)
    || (baseLimit !== undefined && (!Number.isInteger(baseLimit) || baseLimit < 1))
    || (strategy === undefined && baseLimit === undefined)) {
    res.status(400).json({ error: 'Provide a valid strategy and/or positive integer baseLimit' });
    return;
  }

  try {
    const result = await pool.query(
      `UPDATE api_keys
       SET strategy = COALESCE($3, strategy), base_limit = COALESCE($4, base_limit)
       WHERE id = $1 AND tenant_id = $2
       RETURNING id, key_prefix, label, base_limit, strategy, active, created_at, revoked_at`,
      [req.params.id, req.tenantId, strategy ?? null, baseLimit ?? null]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'API key not found' });
      return;
    }
    res.json({ key: result.rows[0] as ApiKeyRow });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error updating API key:', message);
    res.status(500).json({ error: 'Unable to update API key' });
  }
});

tenantRouter.get('/dashboard/tenant/usage', requireAuth, async (req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `SELECT ak.id AS api_key_id, ak.key_prefix,
              COUNT(dl.id)::int AS request_count,
              COUNT(dl.id) FILTER (WHERE dl.decision = 'throttle')::int AS throttle_count
       FROM api_keys ak
       LEFT JOIN decision_log dl ON dl.api_key_id = ak.id
       WHERE ak.tenant_id = $1
       GROUP BY ak.id, ak.key_prefix
       ORDER BY request_count DESC`,
      [req.tenantId]
    );
    res.json({ usage: result.rows });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error reading tenant usage:', message);
    res.status(500).json({ error: 'Unable to read tenant usage' });
  }
});

tenantRouter.get('/dashboard/tenant/decisions', requireAuth, async (req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `SELECT
         dl.id,
         dl.endpoint,
         dl.decision,
         dl.reason_features,
         dl.reputation_score_at_time,
         dl.created_at,
         ak.key_prefix
       FROM decision_log dl
       INNER JOIN api_keys ak
         ON ak.id = dl.api_key_id
        AND ak.tenant_id = $1
       WHERE dl.reason_features IS NOT NULL
       ORDER BY dl.created_at DESC
       LIMIT 20`,
      [req.tenantId]
    );
    res.json({ decisions: result.rows });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error reading decision log:', message);
    res.status(500).json({ error: 'Unable to read decision log' });
  }
});

const uuidRegex = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

tenantRouter.get('/dashboard/tenant/reputation', requireAuth, async (req: Request, res: Response) => {
  const keyId = typeof req.query.keyId === 'string' ? req.query.keyId.trim() : undefined;
  if (!keyId || !uuidRegex.test(keyId)) {
    res.status(400).json({ error: 'Valid UUID keyId query parameter is required' });
    return;
  }

  try {
    const ownership = await pool.query(
      'SELECT id FROM api_keys WHERE id = $1 AND tenant_id = $2',
      [keyId, req.tenantId]
    );
    if (ownership.rows.length === 0) {
      res.status(404).json({ error: 'API key not found' });
      return;
    }
    const result = await pool.query(
      `SELECT score, recorded_at FROM reputation_history
       WHERE api_key_id = $1 ORDER BY recorded_at ASC`,
      [keyId]
    );
    res.json({ keyId, history: result.rows });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error reading reputation trend:', message);
    res.status(500).json({ error: 'Unable to read reputation trend' });
  }
});

tenantRouter.get('/dashboard/tenant/throughput', requireAuth, async (req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `SELECT
         date_trunc('minute', dl.created_at) AS time_bucket,
         COUNT(dl.id)::int AS total_requests,
         COUNT(dl.id) FILTER (WHERE dl.decision = 'throttle')::int AS throttled_requests,
         COUNT(dl.id) FILTER (WHERE dl.decision = 'allow')::int AS allowed_requests
       FROM decision_log dl
       INNER JOIN api_keys ak ON ak.id = dl.api_key_id AND ak.tenant_id = $1
       WHERE dl.created_at >= now() - INTERVAL '1 hour'
       GROUP BY time_bucket
       ORDER BY time_bucket ASC`,
      [req.tenantId]
    );
    res.json({ throughput: result.rows });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error reading tenant throughput:', message);
    res.status(500).json({ error: 'Unable to read tenant throughput' });
  }
});