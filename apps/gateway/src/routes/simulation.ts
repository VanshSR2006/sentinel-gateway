import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { Request, Response, Router } from 'express';
import { pool } from '../config/db';
import { redis } from '../config/redis';
import { issueTenantToken, requireAuth } from '../middleware/auth';
import { simulationEngine, SimulationScenario, SimulationIntensity } from '../services/simulationEngine';

export const simulationRouter = Router();

const validScenarios: SimulationScenario[] = ['burst-flood', 'credential-stuffing', 'scripted-scraper'];
const validIntensities: SimulationIntensity[] = ['low', 'medium', 'high'];

// Rate limit helper for public demo session generation (per IP)
const demoSessionIpHits = new Map<string, { count: number; resetAt: number }>();
function checkDemoSessionRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = demoSessionIpHits.get(ip);
  if (!entry || now > entry.resetAt) {
    demoSessionIpHits.set(ip, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= 20) {
    return false; // max 20 session creations per min per IP
  }
  entry.count++;
  return true;
}

// 1. Recruiter-Friendly Guest Demo Session Creation
simulationRouter.post('/simulation/demo-session', async (req: Request, res: Response) => {
  const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
  if (!checkDemoSessionRateLimit(clientIp)) {
    res.status(429).json({ error: 'Too many demo sessions requested from this IP. Please try again in 1 minute.' });
    return;
  }

  try {
    const guestUuid = crypto.randomUUID();
    const demoEmail = `guest_${guestUuid.slice(0, 8)}_${Date.now().toString(36)}@demo.sentinelgateway.internal`;
    const tenantName = 'Security Demo Guest';
    const passwordHash = await bcrypt.hash(`DemoGuestPassword_${guestUuid}`, 8);

    const insertTenant = await pool.query(
      `INSERT INTO tenants (email, password_hash, plan_tier, has_completed_onboarding, name, is_operator)
       VALUES ($1, $2, 'free', true, $3, false)
       RETURNING id, email, plan_tier, name`,
      [demoEmail, passwordHash, tenantName]
    );
    const tenantId = insertTenant.rows[0].id as string;

    const generatedKeyPrefix = `ak_demo_${guestUuid.slice(0, 4)}`;
    const keyHash = await bcrypt.hash(`demo_key_${guestUuid}`, 8);
    const insertKey = await pool.query(
      `INSERT INTO api_keys (tenant_id, key_hash, key_prefix, label, base_limit, strategy, active)
       VALUES ($1, $2, $3, 'Interactive Sandbox Key', 100, 'sliding_window_counter', true)
       RETURNING id, key_prefix`,
      [tenantId, keyHash, generatedKeyPrefix]
    );
    const apiKeyId = insertKey.rows[0].id as string;
    const keyPrefix = (insertKey.rows[0].key_prefix as string) || generatedKeyPrefix;

    const token = issueTenantToken(tenantId, tenantName, true);

    res.json({
      ok: true,
      token,
      tenant: {
        id: tenantId,
        email: demoEmail,
        name: tenantName,
        isGuestDemo: true,
        isDemoUser: true,
      },
      apiKeyId,
      keyPrefix,
      isDemo: true,
      isDemoUser: true,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error creating demo session:', message);
    res.status(500).json({ error: 'Unable to initialize guest demo session' });
  }
});

// 2. Start Simulation
simulationRouter.post('/simulation/start', requireAuth, async (req: Request, res: Response) => {
  const scenario = req.body?.scenario as SimulationScenario;
  const intensity = (req.body?.intensity as SimulationIntensity) || 'medium';
  const requestCount = typeof req.body?.requestCount === 'number' ? req.body.requestCount : undefined;
  const durationSec = typeof req.body?.durationSec === 'number' ? req.body.durationSec : undefined;
  const targetApiKeyId = typeof req.body?.targetApiKeyId === 'string' ? req.body.targetApiKeyId.trim() : undefined;

  if (!scenario || !validScenarios.includes(scenario)) {
    res.status(400).json({
      error: `Invalid scenario. Choose from: ${validScenarios.join(', ')}`,
    });
    return;
  }

  if (intensity && !validIntensities.includes(intensity)) {
    res.status(400).json({
      error: `Invalid intensity. Choose from: ${validIntensities.join(', ')}`,
    });
    return;
  }

  try {
    const result = await simulationEngine.start(req.tenantId!, {
      scenario,
      intensity,
      requestCount,
      durationSec,
      targetApiKeyId,
    });
    res.json({ ok: true, ...result, state: 'running' });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('already actively running')) {
      res.status(409).json({ error: message });
      return;
    }
    console.error('Error starting simulation:', message);
    res.status(500).json({ error: message || 'Failed to start simulation' });
  }
});

// 3. Pause Simulation
simulationRouter.post('/simulation/pause', requireAuth, (req: Request, res: Response) => {
  const paused = simulationEngine.pause(req.tenantId!);
  if (!paused) {
    res.status(400).json({ error: 'No active running simulation to pause' });
    return;
  }
  res.json({ ok: true, state: 'paused' });
});

// 4. Resume Simulation
simulationRouter.post('/simulation/resume', requireAuth, (req: Request, res: Response) => {
  const resumed = simulationEngine.resume(req.tenantId!);
  if (!resumed) {
    res.status(400).json({ error: 'No paused simulation to resume' });
    return;
  }
  res.json({ ok: true, state: 'running' });
});

// 5. Stop Simulation
simulationRouter.post('/simulation/stop', requireAuth, (req: Request, res: Response) => {
  const stopped = simulationEngine.stop(req.tenantId!);
  res.json({ ok: true, state: 'stopped', stopped });
});

// 6. Reset Simulation
simulationRouter.post('/simulation/reset', requireAuth, (req: Request, res: Response) => {
  simulationEngine.reset(req.tenantId!);
  res.json({ ok: true, state: 'idle' });
});

// 7. Get Status & Live Metrics
simulationRouter.get('/simulation/status', requireAuth, (req: Request, res: Response) => {
  const status = simulationEngine.getStatus(req.tenantId!);
  res.json({ ok: true, ...status });
});

// 8. Get Last Completed Summary
simulationRouter.get('/simulation/summary', requireAuth, (req: Request, res: Response) => {
  const summary = simulationEngine.getSummary(req.tenantId!);
  res.json({ ok: true, summary: summary || null });
});

// 9. Reset Demo Session State (clean slate for recruiters)
simulationRouter.post('/simulation/demo-reset', requireAuth, async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;

    // 1. Reset simulation engine state
    simulationEngine.reset(tenantId);

    // 2. Delete decision log rows for this tenant
    await pool.query(
      `DELETE FROM decision_log
       WHERE api_key_id IN (
         SELECT id FROM api_keys WHERE tenant_id = $1
       )`,
      [tenantId]
    );

    // 3. Delete reputation history for this tenant
    await pool.query(
      `DELETE FROM reputation_history
       WHERE api_key_id IN (
         SELECT id FROM api_keys WHERE tenant_id = $1
       )`,
      [tenantId]
    );

    // 4. Flush Redis rate limiter, reputation, and anomaly caches for this tenant's keys
    try {
      const keysRes = await pool.query('SELECT id FROM api_keys WHERE tenant_id = $1', [tenantId]);
      for (const k of keysRes.rows) {
        const apiKeyId = k.id as string;
        await redis.del(`reputation:${apiKeyId}`);
        await redis.del(`reputation:${apiKeyId}:recent_endpoints`);
        await redis.del(`anomaly:${apiKeyId}:stats`);
        await redis.del(`anomaly:${apiKeyId}:events`);
        try {
          const matched = await redis.keys(`*${apiKeyId}*`);
          if (Array.isArray(matched) && matched.length > 0) {
            for (const keyName of matched) {
              await redis.del(keyName);
            }
          }
        } catch {
          // Non-fatal if keys command is unsupported by redis provider
        }
      }
    } catch {
      // Non-fatal if Redis cleanup fails
    }

    res.json({ ok: true, message: 'Demo environment reset to clean state' });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error resetting demo state:', message);
    res.status(500).json({ error: 'Failed to reset demo state' });
  }
});
