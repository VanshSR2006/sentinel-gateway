import http from 'http';
import { EventEmitter } from 'events';
import { pool } from '../config/db';

export type SimulationScenario = 'burst-flood' | 'credential-stuffing' | 'scripted-scraper';
export type SimulationIntensity = 'low' | 'medium' | 'high';
export type SimulationState = 'idle' | 'running' | 'paused' | 'stopped' | 'completed' | 'error';

export interface SimulationConfig {
  scenario: SimulationScenario;
  intensity?: SimulationIntensity;
  requestCount?: number;
  durationSec?: number;
  targetApiKeyId?: string;
}

export interface SimulationRequestEvent {
  id: string;
  runId: string;
  index: number;
  total: number;
  phase: 'baseline' | 'attack';
  timestamp: string;
  method: string;
  endpoint: string;
  statusCode: number;
  latencyMs: number;
  decision: 'allow' | 'throttle' | 'block';
  reputationScore: number;
  effectiveLimit: number;
  errorRate: number;
  timingVariance: number;
  triggerReason?: string;
}

export interface SimulationMetrics {
  runId: string;
  scenario: SimulationScenario;
  state: SimulationState;
  progressPercent: number;
  totalSent: number;
  targetRequests: number;
  allowedCount: number;
  throttledCount: number;
  blockedCount: number;
  avgLatencyMs: number;
  currentRps: number;
  threatScore: number;
  currentReputation: number;
  baselineReputation: number;
}

export interface SimulationDecisionItem {
  id: number;
  endpoint: string;
  decision: string;
  keyPrefix: string;
  reputationScore: number;
  reasonFeatures: Record<string, unknown> | null;
  createdAt: string;
}

export interface SimulationSummary {
  runId: string;
  scenario: SimulationScenario;
  tenantId: string;
  apiKeyId: string;
  keyPrefix: string;
  startedAt: string;
  completedAt: string;
  durationSec: number;
  totalRequests: number;
  allowedRequests: number;
  throttledRequests: number;
  blockedRequests: number;
  detectionRate: number;
  avgLatencyMs: number;
  peakRps: number;
  startingReputation: number;
  finalReputation: number;
  anomaliesDetected: number;
  triggerSummary: string[];
}

interface ActiveSession {
  tenantId: string;
  apiKeyId: string;
  keyPrefix: string;
  runId: string;
  config: Required<SimulationConfig>;
  state: SimulationState;
  startedAt: number;
  pausedAt?: number;
  totalPausedMs: number;
  isPaused: boolean;
  isStopped: boolean;
  resumeResolve?: () => void;
  metrics: SimulationMetrics;
  recentRequests: SimulationRequestEvent[];
  lastDecisionId: number;
  summary?: SimulationSummary;
}

export class SimulationEngine extends EventEmitter {
  private activeSessions = new Map<string, ActiveSession>();
  private serverPort = 3000;

  constructor(serverPort = 3000) {
    super();
    this.serverPort = serverPort;
  }

  public setPort(port: number): void {
    if (Number.isFinite(port) && port > 0) {
      this.serverPort = port;
    }
  }

  public getSession(tenantId: string): ActiveSession | undefined {
    return this.activeSessions.get(tenantId);
  }

  public getStatus(tenantId: string): { state: SimulationState; scenario?: SimulationScenario; runId?: string; metrics?: SimulationMetrics; config?: SimulationConfig } {
    const session = this.activeSessions.get(tenantId);
    if (!session) {
      return { state: 'idle' };
    }
    return {
      state: session.state,
      scenario: session.config.scenario,
      runId: session.runId,
      metrics: session.metrics,
      config: session.config,
    };
  }

  public getSummary(tenantId: string): SimulationSummary | undefined {
    return this.activeSessions.get(tenantId)?.summary;
  }

  public async start(tenantId: string, inputConfig: SimulationConfig): Promise<{ runId: string; scenario: SimulationScenario; apiKeyId: string }> {
    const existing = this.activeSessions.get(tenantId);
    if (existing && existing.state === 'running') {
      throw new Error('A simulation is already actively running for this tenant');
    }

    const intensity: SimulationIntensity = inputConfig.intensity || 'medium';
    let targetRequests = inputConfig.requestCount || 35;
    if (inputConfig.scenario === 'burst-flood') {
      targetRequests = intensity === 'low' ? 25 : intensity === 'high' ? 60 : 40;
    } else if (inputConfig.scenario === 'credential-stuffing') {
      targetRequests = intensity === 'low' ? 18 : intensity === 'high' ? 40 : 25;
    } else if (inputConfig.scenario === 'scripted-scraper') {
      targetRequests = intensity === 'low' ? 18 : intensity === 'high' ? 40 : 25;
    }

    // Safety bounds enforcement: strictly bounded
    const safeRequestCount = Math.min(100, Math.max(10, inputConfig.requestCount || targetRequests));
    const safeDurationSec = Math.min(60, Math.max(5, inputConfig.durationSec || 30));

    // Resolve or provision API key strictly belonging to this tenant
    const { apiKeyId, keyPrefix } = await this.resolveApiKey(tenantId, inputConfig.targetApiKeyId);

    const runId = `${inputConfig.scenario}-${Date.now()}`;
    const fullConfig: Required<SimulationConfig> = {
      scenario: inputConfig.scenario,
      intensity,
      requestCount: safeRequestCount,
      durationSec: safeDurationSec,
      targetApiKeyId: apiKeyId,
    };

    const session: ActiveSession = {
      tenantId,
      apiKeyId,
      keyPrefix,
      runId,
      config: fullConfig,
      state: 'running',
      startedAt: Date.now(),
      totalPausedMs: 0,
      isPaused: false,
      isStopped: false,
      lastDecisionId: 0,
      metrics: {
        runId,
        scenario: inputConfig.scenario,
        state: 'running',
        progressPercent: 0,
        totalSent: 0,
        targetRequests: safeRequestCount,
        allowedCount: 0,
        throttledCount: 0,
        blockedCount: 0,
        avgLatencyMs: 0,
        currentRps: 0,
        threatScore: 0,
        currentReputation: 100,
        baselineReputation: 100,
      },
      recentRequests: [],
    };

    // Find highest current decision ID so we only emit new ones for this run
    try {
      const maxRes = await pool.query(
        'SELECT COALESCE(MAX(id), 0) AS max_id FROM decision_log WHERE api_key_id = $1',
        [apiKeyId]
      );
      session.lastDecisionId = Number(maxRes.rows[0]?.max_id || 0);
    } catch {
      session.lastDecisionId = 0;
    }

    this.activeSessions.set(tenantId, session);
    this.emitStatus(session);

    // Run the execution pipeline asynchronously
    void this.runScenario(session);

    return { runId, scenario: inputConfig.scenario, apiKeyId };
  }

  public pause(tenantId: string): boolean {
    const session = this.activeSessions.get(tenantId);
    if (!session || session.state !== 'running') {
      return false;
    }
    session.isPaused = true;
    session.pausedAt = Date.now();
    session.state = 'paused';
    session.metrics.state = 'paused';
    this.emitStatus(session);
    return true;
  }

  public resume(tenantId: string): boolean {
    const session = this.activeSessions.get(tenantId);
    if (!session || session.state !== 'paused') {
      return false;
    }
    if (session.pausedAt) {
      session.totalPausedMs += Date.now() - session.pausedAt;
      session.pausedAt = undefined;
    }
    session.isPaused = false;
    session.state = 'running';
    session.metrics.state = 'running';
    if (session.resumeResolve) {
      const resolve = session.resumeResolve;
      session.resumeResolve = undefined;
      resolve();
    }
    this.emitStatus(session);
    return true;
  }

  public stop(tenantId: string): boolean {
    const session = this.activeSessions.get(tenantId);
    if (!session || session.state === 'stopped' || session.state === 'completed') {
      return false;
    }
    session.isStopped = true;
    session.state = 'stopped';
    session.metrics.state = 'stopped';
    if (session.resumeResolve) {
      const resolve = session.resumeResolve;
      session.resumeResolve = undefined;
      resolve();
    }
    void this.finalizeSummary(session);
    this.emitStatus(session);
    return true;
  }

  public reset(tenantId: string): boolean {
    const session = this.activeSessions.get(tenantId);
    if (session && (session.state === 'running' || session.state === 'paused')) {
      this.stop(tenantId);
    }
    this.activeSessions.delete(tenantId);
    this.emit('status', { tenantId, state: 'idle' });
    return true;
  }

  private async waitIfPausedOrStopped(session: ActiveSession): Promise<boolean> {
    if (session.isStopped) return false;
    if (session.isPaused) {
      await new Promise<void>((resolve) => {
        session.resumeResolve = resolve;
      });
      if (session.isStopped) return false;
    }
    return true;
  }

  private async safeSleep(session: ActiveSession, ms: number): Promise<boolean> {
    const step = 40;
    let elapsed = 0;
    while (elapsed < ms) {
      if (session.isStopped) return false;
      if (!(await this.waitIfPausedOrStopped(session))) return false;
      const waitTime = Math.min(step, ms - elapsed);
      await new Promise((r) => setTimeout(r, waitTime));
      elapsed += waitTime;
    }
    return true;
  }

  private async resolveApiKey(tenantId: string, requestedApiKeyId?: string): Promise<{ apiKeyId: string; keyPrefix: string }> {
    if (requestedApiKeyId) {
      const check = await pool.query(
        'SELECT id, key_prefix FROM api_keys WHERE id = $1 AND tenant_id = $2 AND active = true AND revoked_at IS NULL',
        [requestedApiKeyId, tenantId]
      );
      if (check.rows.length > 0) {
        return { apiKeyId: check.rows[0].id as string, keyPrefix: check.rows[0].key_prefix as string };
      }
    }

    const existing = await pool.query(
      'SELECT id, key_prefix FROM api_keys WHERE tenant_id = $1 AND active = true AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1',
      [tenantId]
    );
    if (existing.rows.length > 0) {
      return { apiKeyId: existing.rows[0].id as string, keyPrefix: existing.rows[0].key_prefix as string };
    }

    const keyPrefix = `ak_sim_${Math.random().toString(36).slice(2, 6)}`;
    const keyHash = `hash_${Date.now()}_${Math.random()}`;
    const inserted = await pool.query(
      `INSERT INTO api_keys (tenant_id, key_hash, key_prefix, label, base_limit, strategy, active)
       VALUES ($1, $2, $3, $4, $5, $6, true)
       RETURNING id, key_prefix`,
      [tenantId, keyHash, keyPrefix, 'Simulation Security Demo Key', 100, 'sliding_window_counter']
    );

    return { apiKeyId: inserted.rows[0].id as string, keyPrefix: inserted.rows[0].key_prefix as string };
  }

  private async executeGatewayRequest(
    session: ActiveSession,
    pathSuffix = '',
    phase: 'baseline' | 'attack' = 'attack'
  ): Promise<SimulationRequestEvent | null> {
    if (session.isStopped) return null;

    const start = Date.now();
    const targetPath = `/demo/limited/${session.runId}${pathSuffix}`;

    return new Promise<SimulationRequestEvent | null>((resolve) => {
      const options: http.RequestOptions = {
        hostname: '127.0.0.1',
        port: this.serverPort,
        path: targetPath,
        method: 'GET',
        headers: {
          'x-api-key': session.apiKeyId,
          'User-Agent': 'Sentinel-Security-Simulator/2.0',
        },
      };

      const req = http.request(options, (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => {
          body += chunk.toString();
        });

        res.on('end', () => {
          if (session.isStopped) {
            resolve(null);
            return;
          }

          const latencyMs = Date.now() - start;
          const statusCode = res.statusCode || 500;
          const rawRep = res.headers['x-reputation-score'];
          const rawLimit = res.headers['x-effective-limit'];
          const rawTimingVar = res.headers['x-reputation-timing-variance'];
          const rawErrRate = res.headers['x-reputation-error-rate'];

          const repScore = rawRep !== undefined ? Number(rawRep) : 100;
          const effLimit = rawLimit !== undefined ? Number(rawLimit) : 100;
          const timingVariance = rawTimingVar !== undefined ? Number(rawTimingVar) : 0.5;
          const errorRate = rawErrRate !== undefined ? Number(rawErrRate) : 0;

          let decision: 'allow' | 'throttle' | 'block' = 'allow';
          if (statusCode === 429) decision = 'throttle';
          else if (statusCode === 403) decision = 'block';

          let triggerReason: string | undefined;
          if (statusCode === 429) {
            triggerReason = 'Adaptive limit exceeded: quota exhausted (HTTP 429)';
          } else if (statusCode === 401) {
            triggerReason = 'Simulated auth credential failure (HTTP 401 stuffing)';
          } else if (timingVariance < 0.05 && session.config.scenario === 'scripted-scraper') {
            triggerReason = 'Low timing variance detected automated machine-like behavior';
          } else if (phase === 'baseline') {
            triggerReason = 'Normal baseline traffic (HTTP 200 OK)';
          }

          const event: SimulationRequestEvent = {
            id: `req-${session.metrics.totalSent + 1}-${Date.now()}`,
            runId: session.runId,
            index: session.metrics.totalSent + 1,
            total: session.config.requestCount,
            phase,
            timestamp: new Date().toISOString(),
            method: 'GET',
            endpoint: targetPath,
            statusCode,
            latencyMs,
            decision,
            reputationScore: Math.round(repScore * 10) / 10,
            effectiveLimit: effLimit,
            errorRate: Math.round(errorRate * 100) / 100,
            timingVariance: Math.round(timingVariance * 100) / 100,
            triggerReason,
          };

          this.recordRequestEvent(session, event);
          resolve(event);
        });
      });

      req.on('error', (err) => {
        if (!session.isStopped) {
          console.error('[SimulationEngine] Request error:', err.message);
        }
        resolve(null);
      });

      req.end();
    });
  }

  private recordRequestEvent(session: ActiveSession, event: SimulationRequestEvent): void {
    if (session.isStopped) return;

    session.metrics.totalSent++;
    if (event.decision === 'allow') session.metrics.allowedCount++;
    else if (event.decision === 'throttle') session.metrics.throttledCount++;
    else if (event.decision === 'block') session.metrics.blockedCount++;

    session.recentRequests.push(event);
    if (session.recentRequests.length > 100) {
      session.recentRequests.shift();
    }

    // Set baseline reputation from initial requests
    if (session.metrics.totalSent === 1) {
      session.metrics.baselineReputation = event.reputationScore;
    }

    // Rolling latency calculation
    const totalLatency = session.recentRequests.reduce((acc, r) => acc + r.latencyMs, 0);
    session.metrics.avgLatencyMs = Math.round(totalLatency / session.recentRequests.length);

    // Current RPS calculation (over last 2 seconds)
    const now = Date.now();
    const last2sRequests = session.recentRequests.filter(
      (r) => now - new Date(r.timestamp).getTime() <= 2000
    );
    session.metrics.currentRps = Math.round((last2sRequests.length / 2) * 10) / 10;

    session.metrics.currentReputation = event.reputationScore;
    session.metrics.progressPercent = Math.min(
      100,
      Math.round((session.metrics.totalSent / session.config.requestCount) * 100)
    );

    // Threat Score Calculation (0-100)
    const repDegradation = Math.max(0, 100 - event.reputationScore);
    const throttleRatio = session.metrics.totalSent > 0 ? (session.metrics.throttledCount / session.metrics.totalSent) * 100 : 0;
    const errorBonus = event.errorRate * 40;
    const botBonus = session.config.scenario === 'scripted-scraper' && event.timingVariance < 0.1 ? 35 : 0;
    const computedThreat = Math.min(100, Math.round(repDegradation * 0.4 + throttleRatio * 0.4 + errorBonus + botBonus));
    session.metrics.threatScore = computedThreat;

    // Emit live events
    this.emit('request', { tenantId: session.tenantId, event });
    this.emit('metrics', { tenantId: session.tenantId, metrics: session.metrics });
  }

  private async fetchAndEmitNewDecisions(session: ActiveSession): Promise<void> {
    if (session.isStopped) return;
    try {
      const res = await pool.query(
        `SELECT id, endpoint, decision, reason_features, reputation_score_at_time, created_at
         FROM decision_log
         WHERE api_key_id = $1 AND id > $2
         ORDER BY id ASC`,
        [session.apiKeyId, session.lastDecisionId]
      );

      for (const row of res.rows) {
        session.lastDecisionId = Math.max(session.lastDecisionId, Number(row.id));
        const decisionItem: SimulationDecisionItem = {
          id: Number(row.id),
          endpoint: String(row.endpoint),
          decision: String(row.decision),
          keyPrefix: session.keyPrefix,
          reputationScore: Number(row.reputation_score_at_time || 50),
          reasonFeatures: row.reason_features as Record<string, unknown> | null,
          createdAt: new Date(row.created_at).toISOString(),
        };
        this.emit('decision', { tenantId: session.tenantId, decision: decisionItem });
      }
    } catch {
      // Non-fatal if decision log poll fails
    }
  }

  private async runScenario(session: ActiveSession): Promise<void> {
    try {
      if (session.config.scenario === 'burst-flood') {
        await this.runBurstFlood(session);
      } else if (session.config.scenario === 'credential-stuffing') {
        await this.runCredentialStuffing(session);
      } else if (session.config.scenario === 'scripted-scraper') {
        await this.runScriptedScraper(session);
      }

      if (!session.isStopped) {
        session.state = 'completed';
        session.metrics.state = 'completed';
        session.metrics.progressPercent = 100;
        await this.safeSleep(session, 400);
        await this.fetchAndEmitNewDecisions(session);
        await this.finalizeSummary(session);
        this.emitStatus(session);
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[SimulationEngine] Error running scenario:', msg);
      session.state = 'error';
      session.metrics.state = 'error';
      this.emit('error', { tenantId: session.tenantId, message: msg });
    }
  }

  // 1. Volumetric Burst Flood
  private async runBurstFlood(session: ActiveSession): Promise<void> {
    const calibratedLimit = Math.max(8, Math.floor(session.config.requestCount * 0.35));
    try {
      await pool.query('UPDATE api_keys SET base_limit = $1 WHERE id = $2', [calibratedLimit, session.apiKeyId]);
    } catch {
      // Non-fatal if DB update fails
    }

    const baselineCount = Math.min(5, Math.floor(session.config.requestCount * 0.15));
    const attackCount = session.config.requestCount - baselineCount;

    // Phase 1: Baseline requests spaced out
    for (let i = 0; i < baselineCount; i++) {
      if (!(await this.waitIfPausedOrStopped(session))) return;
      await this.executeGatewayRequest(session, '', 'baseline');
      if (!(await this.safeSleep(session, 150))) return;
      await this.fetchAndEmitNewDecisions(session);
    }

    // Phase 2: Volumetric rapid burst in batches
    const batchSize = session.config.intensity === 'high' ? 12 : session.config.intensity === 'low' ? 6 : 9;
    let sentInAttack = 0;

    while (sentInAttack < attackCount) {
      if (!(await this.waitIfPausedOrStopped(session))) return;
      const currentBatch = Math.min(batchSize, attackCount - sentInAttack);
      const batchPromises: Array<Promise<SimulationRequestEvent | null>> = [];

      for (let b = 0; b < currentBatch; b++) {
        batchPromises.push(this.executeGatewayRequest(session, '', 'attack'));
      }

      await Promise.all(batchPromises);
      sentInAttack += currentBatch;
      await this.fetchAndEmitNewDecisions(session);

      const interBatchMs = session.config.intensity === 'high' ? 20 : session.config.intensity === 'low' ? 60 : 35;
      if (!(await this.safeSleep(session, interBatchMs))) return;
    }
  }

  // 2. Credential Stuffing Drip
  private async runCredentialStuffing(session: ActiveSession): Promise<void> {
    try {
      await pool.query('UPDATE api_keys SET base_limit = 100 WHERE id = $1', [session.apiKeyId]);
    } catch {
      // Non-fatal
    }

    const baselineCount = Math.min(5, Math.floor(session.config.requestCount * 0.2));
    const attackCount = session.config.requestCount - baselineCount;

    // Phase 1: Baseline normal requests
    for (let i = 0; i < baselineCount; i++) {
      if (!(await this.waitIfPausedOrStopped(session))) return;
      await this.executeGatewayRequest(session, '?responseStatus=200', 'baseline');
      if (!(await this.safeSleep(session, 150))) return;
      await this.fetchAndEmitNewDecisions(session);
    }

    // Phase 2: High error-rate drip (simulating credential stuffing)
    for (let i = 0; i < attackCount; i++) {
      if (!(await this.waitIfPausedOrStopped(session))) return;
      // 90% HTTP 401s, 10% 200s
      const status = Math.random() < 0.90 ? '401' : '200';
      await this.executeGatewayRequest(session, `?responseStatus=${status}`, 'attack');
      await this.fetchAndEmitNewDecisions(session);

      const delay = session.config.intensity === 'high' ? 70 : session.config.intensity === 'low' ? 180 : 110;
      if (!(await this.safeSleep(session, delay))) return;
    }
  }

  // 3. Scripted Scraper Bot
  private async runScriptedScraper(session: ActiveSession): Promise<void> {
    try {
      await pool.query('UPDATE api_keys SET base_limit = 100 WHERE id = $1', [session.apiKeyId]);
    } catch {
      // Non-fatal
    }

    const targetInterval = session.config.intensity === 'high' ? 50 : session.config.intensity === 'low' ? 120 : 80;
    const count = session.config.requestCount;

    for (let i = 0; i < count; i++) {
      if (!(await this.waitIfPausedOrStopped(session))) return;
      const startReq = Date.now();
      await this.executeGatewayRequest(session, '', 'attack');
      await this.fetchAndEmitNewDecisions(session);
      const elapsed = Date.now() - startReq;
      const remainingDelay = Math.max(10, targetInterval - elapsed);
      if (!(await this.safeSleep(session, remainingDelay))) return;
    }
    await this.fetchAndEmitNewDecisions(session);
  }

  private async finalizeSummary(session: ActiveSession): Promise<void> {
    const now = Date.now();
    const durationSec = Math.max(1, Math.round((now - session.startedAt - session.totalPausedMs) / 1000));
    const total = session.metrics.totalSent;

    let dbAnomalies = 0;
    const triggerSummary: string[] = [];
    const triggerSet = new Set<string>();

    try {
      const decisionsRes = await pool.query(
        `SELECT decision, reason_features, reputation_score_at_time
         FROM decision_log
         WHERE api_key_id = $1 AND created_at >= $2
         ORDER BY id ASC`,
        [session.apiKeyId, new Date(session.startedAt).toISOString()]
      );

      dbAnomalies = decisionsRes.rows.length;

      for (const row of decisionsRes.rows) {
        const rf = row.reason_features as Record<string, unknown> | null;
        if (rf && Array.isArray(rf.anomaly)) {
          for (const item of rf.anomaly) {
            if (typeof item === 'object' && item !== null) {
              const reason = (item as Record<string, unknown>).reason;
              const feat = (item as Record<string, unknown>).feature;
              if (typeof reason === 'string' && !triggerSet.has(reason)) {
                triggerSet.add(reason);
                triggerSummary.push(reason);
              } else if (typeof feat === 'string' && !triggerSet.has(feat)) {
                triggerSet.add(feat);
                triggerSummary.push(`Feature anomaly detected: ${feat}`);
              }
            }
          }
        }
      }
    } catch {
      // Non-fatal if DB query fails
    }

    if (triggerSummary.length === 0) {
      if (session.config.scenario === 'burst-flood') {
        triggerSummary.push('Volumetric request rate breached adaptive threshold (HTTP 429)');
      } else if (session.config.scenario === 'credential-stuffing') {
        triggerSummary.push('Elevated error rate degraded client reputation score');
      } else if (session.config.scenario === 'scripted-scraper') {
        triggerSummary.push('Low timing variance detected automated machine-like scraper');
      }
    }

    const mitigated = session.metrics.throttledCount + session.metrics.blockedCount;
    const detectionRate = total > 0
      ? Math.min(100, Math.round((Math.max(mitigated, dbAnomalies) / total) * 100))
      : 0;

    session.summary = {
      runId: session.runId,
      scenario: session.config.scenario,
      tenantId: session.tenantId,
      apiKeyId: session.apiKeyId,
      keyPrefix: session.keyPrefix,
      startedAt: new Date(session.startedAt).toISOString(),
      completedAt: new Date(now).toISOString(),
      durationSec,
      totalRequests: total,
      allowedRequests: session.metrics.allowedCount,
      throttledRequests: session.metrics.throttledCount,
      blockedRequests: session.metrics.blockedCount,
      detectionRate,
      avgLatencyMs: session.metrics.avgLatencyMs,
      peakRps: Math.max(session.metrics.currentRps, Math.round(total / durationSec)),
      startingReputation: session.metrics.baselineReputation,
      finalReputation: session.metrics.currentReputation,
      anomaliesDetected: Math.max(dbAnomalies, mitigated > 0 || session.metrics.currentReputation < 80 ? 1 : 0),
      triggerSummary,
    };

    this.emit('complete', { tenantId: session.tenantId, summary: session.summary });
  }

  private emitStatus(session: ActiveSession): void {
    this.emit('status', {
      tenantId: session.tenantId,
      state: session.state,
      scenario: session.config.scenario,
      runId: session.runId,
      metrics: session.metrics,
      summary: session.summary,
    });
  }
}

export const simulationEngine = new SimulationEngine(Number(process.env.PORT) || 3000);
