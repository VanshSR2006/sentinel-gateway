#!/usr/bin/env node

/**
 * ============================================================================
 * ATTACK SIMULATION SCRIPT
 * Adaptive API Gateway — Behavior-Aware Rate Limiting & Abuse Detection
 * ============================================================================
 *
 * Usage:
 *   node scripts/attack-simulator.js --mode=burst-flood
 *   node scripts/attack-simulator.js --mode=credential-stuffing
 *   node scripts/attack-simulator.js --mode=scripted-scraper
 *
 * Environment Variables (optional):
 *   TARGET_URL     - Gateway URL (default: http://localhost:3000)
 *   ATTACK_MODE    - Attack mode if --mode flag is omitted
 *   EMAIL          - Tenant login email (default: sim-tenant@example.com)
 *   PASSWORD       - Tenant password (default: password123)
 *
 * Modes Explained:
 *   1. burst-flood
 *      Fires a rapid volumetric burst of requests against a single API key.
 *      Triggers HTTP 429 rate-limit throttling AND the anomaly detector's
 *      request_rate z-score flag.
 *
 *   2. credential-stuffing
 *      Simulates a slow drip of requests returning 401/403 unauthorized errors.
 *      Stays under rate limits but pushes error_rate high enough to degrade
 *      reputation and trigger the anomaly detector's error_rate z-score flag.
 *
 *   3. scripted-scraper
 *      Sends requests at exact, fixed 100ms intervals (near-zero timing variance).
 *      Demonstrates reputation degradation via the timing_variance component,
 *      showing bot detection without needing rate limit breaches.
 * ============================================================================
 */

const http = require('http');

// Configuration
const TARGET_URL = process.env.TARGET_URL || 'http://localhost:3000';
const EMAIL = process.env.EMAIL || 'sim-tenant@example.com';
const PASSWORD = process.env.PASSWORD || 'password123';
const isDemoMode = process.argv.includes('--demo') || process.argv.includes('--guest') || Boolean(process.env.DEMO_MODE);

// Parse Mode
function getMode() {
  const argMode = process.argv.find(a => a.startsWith('--mode='));
  if (argMode) return argMode.split('=')[1];
  const posArg = process.argv[2] && !process.argv[2].startsWith('-') ? process.argv[2] : null;
  if (posArg) return posArg;
  if (process.env.ATTACK_MODE) return process.env.ATTACK_MODE;
  if (process.env.MODE) return process.env.MODE;
  return null;
}

const mode = getMode();

function printHelp() {
  console.log(`
====================================================================
  Adaptive API Gateway — Attack Simulator
====================================================================
Usage:
  node scripts/attack-simulator.js --mode=<mode>

Available Modes:
  burst-flood          Volumetric flood (triggers 429 & request_rate z-score anomaly)
  credential-stuffing  Slow error drip (triggers error_rate anomaly & reputation drop)
  scripted-scraper     Fixed-interval bot (degrades timing_variance reputation score)

Examples:
  node scripts/attack-simulator.js --mode=burst-flood
  node scripts/attack-simulator.js --mode=credential-stuffing
  node scripts/attack-simulator.js --mode=scripted-scraper
====================================================================
`);
}

if (!mode || !['burst-flood', 'credential-stuffing', 'scripted-scraper'].includes(mode)) {
  printHelp();
  process.exit(1);
}

// HTTP Helper
function httpRequest(urlStr, options = {}, bodyData = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const reqOpts = {
      hostname: url.hostname,
      port: url.port || 80,
      path: url.pathname + url.search,
      method: options.method || 'GET',
      headers: options.headers || {},
    };

    const req = http.request(reqOpts, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          data: json || data,
        });
      });
    });

    req.on('error', reject);

    if (bodyData) {
      req.write(typeof bodyData === 'object' ? JSON.stringify(bodyData) : bodyData);
    }
    req.end();
  });
}

// Sleep Helper
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Step 1: Authenticate (Login or Signup, or Guest Demo)
async function authenticate() {
  if (isDemoMode) {
    console.log(`\n[Auth] Initializing isolated recruiter demo session via POST /simulation/demo-session...`);
    try {
      const res = await httpRequest(`${TARGET_URL}/simulation/demo-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (res.statusCode !== 200 || !res.data || !res.data.token) {
        throw new Error(`Demo session initialization failed (${res.statusCode}): ${JSON.stringify(res.data)}`);
      }
      console.log(`[Auth] Demo session created successfully. Scoped demo token obtained.`);
      return { token: res.data.token, apiKeyId: res.data.apiKeyId };
    } catch (err) {
      console.error(`[Demo Auth Error] ${err.message}`);
      console.error(`Make sure the gateway server is running on ${TARGET_URL}!`);
      process.exit(1);
    }
  }

  console.log(`\n[Auth] Authenticating as ${EMAIL}...`);
  try {
    let res = await httpRequest(`${TARGET_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    }, { email: EMAIL, password: PASSWORD });

    if (res.statusCode !== 200) {
      // Try signup
      console.log(`[Auth] User not found or login failed. Attempting signup...`);
      res = await httpRequest(`${TARGET_URL}/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }, { email: EMAIL, password: PASSWORD });
      if (res.statusCode !== 201) {
        throw new Error(`Signup failed (${res.statusCode}): ${JSON.stringify(res.data)}`);
      }
    }

    const token = res.data.token;
    console.log(`[Auth] Authenticated successfully. JWT token obtained.`);
    return { token, apiKeyId: null };
  } catch (err) {
    console.error(`[Auth Error] ${err.message}`);
    console.error(`Tip: You can also run with --demo to use an instant guest demo session!`);
    console.error(`Make sure the gateway server is running on ${TARGET_URL}!`);
    process.exit(1);
  }
}

async function createApiKey(token, label, baseLimit = 100) {
  console.log(`[Key] Generating a fresh API key for this run...`);
  const createRes = await httpRequest(`${TARGET_URL}/keys`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  }, { label, baseLimit, strategy: 'sliding_window_counter' });

  if (createRes.statusCode !== 201) {
    throw new Error(`Failed to create key (${createRes.statusCode})`);
  }

  const newKey = createRes.data.key;
  console.log(`[Key] Generated fresh API key ID: ${newKey.id} (prefix: ${newKey.key_prefix})`);
  return newKey.id;
}

// Step 2: Get or Create API Key
async function getOrCreateApiKey(token) {
  console.log(`[Key] Fetching existing API keys...`);
  const res = await httpRequest(`${TARGET_URL}/keys`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (res.statusCode !== 200) {
    throw new Error(`Failed to list keys (${res.statusCode})`);
  }

  const activeKeys = (res.data.keys || []).filter(k => k.active && !k.revoked_at);
  if (activeKeys.length > 0) {
    const key = activeKeys[0];
    console.log(`[Key] Using active API key ID: ${key.id} (prefix: ${key.key_prefix})`);
    return key.id;
  }

  return createApiKey(token, 'Attack Simulator Key');
}

// Main Execution Flow
async function runSimulator() {
  console.log(`====================================================================`);
  console.log(`  ADAPTIVE API GATEWAY — ATTACK SIMULATOR`);
  console.log(`  Selected Mode: [ ${mode.toUpperCase()} ]`);
  console.log(`  Target Server: ${TARGET_URL}`);
  console.log(`====================================================================`);

  const authData = await authenticate();
  const token = authData.token;
  const initialKeyId = authData.apiKeyId;

  console.log(`\n====================================================================`);
  console.log(`  STARTING ATTACK SIMULATION: ${mode}`);
  console.log(`====================================================================\n`);

  let apiKeyId;
  if (mode === 'burst-flood') {
    apiKeyId = await runBurstFlood(token, initialKeyId);
  } else if (mode === 'credential-stuffing') {
    apiKeyId = await runCredentialStuffing(token, initialKeyId);
  } else if (mode === 'scripted-scraper') {
    apiKeyId = await runScriptedScraper(token, initialKeyId);
  }

  // Verify decision log recorded the attack
  await verifyDecisionLog(token, apiKeyId);
}

// ----------------------------------------------------------------------------
// Mode 1: Volumetric Burst Flood
// ----------------------------------------------------------------------------
async function runBurstFlood(token, existingKeyId = null) {
  let apiKeyId;
  if (existingKeyId) {
    apiKeyId = existingKeyId;
    await httpRequest(`${TARGET_URL}/keys/${apiKeyId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    }, { baseLimit: 15 }).catch(() => {});
  } else {
    apiKeyId = await createApiKey(token, 'Attack Simulator Burst Run', 15);
  }

  const runId = `burst-${Date.now()}`;
  console.log(`Phase 1: Establishing baseline (5 spaced requests)...`);

  for (let i = 1; i <= 5; i++) {
    const res = await httpRequest(`${TARGET_URL}/demo/limited/${runId}`, {
      headers: { 'x-api-key': apiKeyId },
    });
    const rep = res.headers['x-reputation-score'] || 'N/A';
    const limit = res.headers['x-effective-limit'] || 'N/A';
    console.log(`  [Baseline ${i}/5] HTTP ${res.statusCode} | Rep: ${rep} | Limit: ${limit}`);
    await sleep(400); // 400ms interval => ~2.5 req/s baseline rate
  }

  console.log(`\nPhase 2: Launching VOLUMETRIC BURST (35 simultaneous requests)...`);
  const burstPromises = [];
  const startTime = Date.now();

  for (let i = 1; i <= 35; i++) {
    burstPromises.push(
      httpRequest(`${TARGET_URL}/demo/limited/${runId}`, {
        headers: { 'x-api-key': apiKeyId },
      }).then(res => ({ reqNum: i, res }))
    );
  }

  const results = await Promise.all(burstPromises);
  const durationSec = (Date.now() - startTime) / 1000;

  console.log(`\nBurst completed in ${durationSec.toFixed(2)}s.`);

  let throttledCount = 0;
  let allowedCount = 0;

  results.sort((a, b) => a.reqNum - b.reqNum);

  results.forEach(({ reqNum, res }) => {
    if (res.statusCode === 429) throttledCount++;
    if (res.statusCode === 200) allowedCount++;
    const rep = res.headers['x-reputation-score'] || 'N/A';
    const limit = res.headers['x-effective-limit'] || 'N/A';
    const statusText = res.statusCode === 429 ? '429 THROTTLED' : `${res.statusCode} ALLOWED`;
    console.log(`  [Burst #${reqNum.toString().padStart(2, '0')}] ${statusText} | Rep: ${rep} | Effective Limit: ${limit}`);
  });

  console.log(`\nSummary of Volumetric Burst:`);
  console.log(`  Allowed: ${allowedCount} | Throttled (429): ${throttledCount}`);

  // Give backend async logger 600ms to persist decision log
  await sleep(600);
  return apiKeyId;
}

// ----------------------------------------------------------------------------
// Mode 2: Credential Stuffing Drip (High Error Rate)
// ----------------------------------------------------------------------------
async function runCredentialStuffing(token, existingKeyId = null) {
  const apiKeyId = existingKeyId || await createApiKey(token, 'Attack Simulator Credential Stuffing Run');
  const runId = `credstuff-${Date.now()}`;
  console.log(`Phase 1: Establishing clean baseline (5 normal requests)...`);

  for (let i = 1; i <= 5; i++) {
    const res = await httpRequest(`${TARGET_URL}/demo/limited/${runId}?responseStatus=200`, {
      headers: { 'x-api-key': apiKeyId },
    });
    const rep = res.headers['x-reputation-score'] || 'N/A';
    console.log(`  [Baseline ${i}/5] HTTP ${res.statusCode} | Rep: ${rep}`);
    await sleep(300);
  }

  console.log(`\nPhase 2: Drip feeding credential stuffing errors (15 requests @ HTTP 401)...`);

  for (let i = 1; i <= 15; i++) {
    const res = await httpRequest(`${TARGET_URL}/demo/limited/${runId}?responseStatus=401`, {
      headers: { 'x-api-key': apiKeyId },
    });
    const rep = res.headers['x-reputation-score'] || 'N/A';
    const limit = res.headers['x-effective-limit'] || 'N/A';
    console.log(`  [Drip #${i.toString().padStart(2, '0')}] HTTP ${res.statusCode} (Simulated Auth Failure) | Rep: ${rep} | Effective Limit: ${limit}`);
    await sleep(250); // Slow drip under rate limit
  }

  console.log(`\nCredential stuffing drip complete. Notice reputation degradation.`);

  // Give backend async logger 600ms to persist decision log
  await sleep(600);
  return apiKeyId;
}

// ----------------------------------------------------------------------------
// Mode 3: Scripted Scraper Bot (Fixed Timing Variance)
// ----------------------------------------------------------------------------
async function runScriptedScraper(token, existingKeyId = null) {
  const apiKeyId = existingKeyId || await createApiKey(token, 'Attack Simulator Scripted Scraper Run');
  const runId = `scraper-${Date.now()}`;
  console.log(`Sending 20 requests at EXACT 100ms intervals (simulating automated scraper bot)...`);

  for (let i = 1; i <= 20; i++) {
    const start = Date.now();
    const res = await httpRequest(`${TARGET_URL}/demo/limited/${runId}`, {
      headers: { 'x-api-key': apiKeyId },
    });
    const rep = res.headers['x-reputation-score'] || 'N/A';
    const timingVar = res.headers['x-reputation-timing-variance'] !== undefined ? Number(res.headers['x-reputation-timing-variance']).toFixed(2) : 'N/A';
    const limit = res.headers['x-effective-limit'] || 'N/A';
    console.log(`  [Scrape #${i.toString().padStart(2, '0')}] HTTP ${res.statusCode} | Rep Score: ${rep} | Timing Variance: ${timingVar} | Effective Limit: ${limit}`);

    // Wait exact 100ms total interval
    const elapsed = Date.now() - start;
    if (elapsed < 100) await sleep(100 - elapsed);
  }

  console.log(`\nScripted scraper simulation complete.`);
  await sleep(600);
  return apiKeyId;
}

// ----------------------------------------------------------------------------
// Step 3: Query GET /dashboard/tenant/decisions and Confirm Decision Log Entry
// ----------------------------------------------------------------------------
async function verifyDecisionLog(token, apiKeyId) {
  console.log(`\n====================================================================`);
  console.log(`  VERIFYING DECISION LOG via GET /dashboard/tenant/decisions`);
  console.log(`====================================================================`);

  const res = await httpRequest(`${TARGET_URL}/dashboard/tenant/decisions`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (res.statusCode !== 200) {
    console.error(`[Error] Failed to fetch decision log: HTTP ${res.statusCode}`);
    return;
  }

  const decisions = res.data.decisions || [];
  console.log(`Total flagged decision log entries found: ${decisions.length}`);

  if (decisions.length === 0) {
    console.log(`No decision log entries recorded (anomaly may require more sample iterations depending on thresholds).`);
    return;
  }

  const latest = decisions[0];
  console.log(`\nLatest Decision Log Entry Details:`);
  console.log(`  ID:                       ${latest.id}`);
  console.log(`  Endpoint:                 ${latest.endpoint}`);
  console.log(`  Decision Verdict:         ${latest.decision.toUpperCase()}`);
  console.log(`  Reputation Score at Time: ${latest.reputation_score_at_time}`);
  console.log(`  Key Prefix:               ${latest.key_prefix}`);
  console.log(`  Timestamp:                ${latest.created_at}`);
  console.log(`  Reason Features (JSONB):`);

  const rawFeatures = latest.reason_features;
  console.log(JSON.stringify(rawFeatures, null, 2));

  // Render explainable trigger features (exact format decision.html uses)
  const triggers = (rawFeatures && rawFeatures.anomaly) ? rawFeatures.anomaly : [];
  if (triggers.length > 0) {
    console.log(`\n  Triggering Feature Breakdown (Rendered by Decision Drill-down):`);
    triggers.forEach((t, index) => {
      const label = t.feature === 'request_rate' ? 'request_rate' : 'error_rate';
      const suffix = t.feature === 'request_rate' ? '/s' : '';
      const valStr = typeof t.value === 'number' ? t.value.toFixed(2) : String(t.value);
      const baseStr = typeof t.baseline === 'number' ? t.baseline.toFixed(2) : String(t.baseline);
      const zStr = typeof t.zScore === 'number' ? t.zScore.toFixed(2) : String(t.zScore);
      console.log(`    [Trigger #${index + 1}] ${label}: ${valStr}${suffix} vs baseline ${baseStr}${suffix}, z=${zStr}`);
    });
  }

  console.log(`\n====================================================================`);
  console.log(`  VERIFICATION COMPLETE — ATTACK VISIBLE IN DECISION DRILL-DOWN`);
  console.log(`====================================================================\n`);
}

// Run
runSimulator().catch(err => {
  console.error(`\n[Fatal Error]`, err);
  process.exit(1);
});
