# Database Schema Document
## Adaptive API Gateway with Behavior-Aware Rate Limiting & Abuse Detection

**Version:** 1.1 — reflects migrations 003 (operator flag + whitelist), 004 (endpoint strategy/active), 005 (onboarding flag)
**Companion to:** PRD_Adaptive_API_Gateway.md, TRD_Adaptive_API_Gateway.md
**Databases:** Neon Postgres (durable/relational data) + Upstash Redis (hot-path/ephemeral state)

---

## 1. Design Rationale

Two data stores are used deliberately, not incidentally — this split should be explicitly justified in your report/viva as an architectural decision, not just "we used two databases":

- **Postgres** holds durable, relational, low-write-frequency data: accounts, keys, configuration, audit history. Needs ACID guarantees, relational integrity (foreign keys), and is queried for reporting/dashboards, not on every request.
- **Redis** holds hot-path, high-write-frequency, ephemeral-by-nature state: rate-limit counters, live reputation scores. Needs sub-millisecond read/write and atomic operations under concurrency; durability is not required (a lost counter self-corrects within one window).

---

## 2. Entity-Relationship Overview (Postgres)

```
tenants (1) ──< (many) api_keys (1) ──< (many) decision_log
                     │
                     ├──< (many) reputation_history
                     │
endpoint_costs (standalone, referenced by exact path match, not FK)
```

- One tenant has many API keys.
- One API key has many decision log entries (every request evaluated against it).
- One API key has many reputation history snapshots (time series).
- `endpoint_costs` is intentionally not foreign-keyed to a specific tenant — cost weights are global per exact endpoint path in this scope (see TRD §3 for why this is deliberately simple, not a gap).

---

## 3. Full Schema — Postgres (Neon)

```sql
-- Extension needed for gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================
-- TENANTS
-- ============================================================
CREATE TABLE tenants (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  plan_tier     TEXT NOT NULL DEFAULT 'free'
                CHECK (plan_tier IN ('free', 'pro', 'enterprise')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Added in migration 003: operator authorization flag (checked fresh on every operator API call)
  is_operator   BOOLEAN NOT NULL DEFAULT false,
  -- Added in migration 005: onboarding completion flag (set true after first-time setup)
  has_completed_onboarding BOOLEAN NOT NULL DEFAULT false,
  -- Added in migration 006: tenant profile fields for signup
  name          TEXT,
  phone         TEXT
);

CREATE INDEX idx_tenants_email ON tenants (email);

-- ============================================================
-- API KEYS
-- ============================================================
CREATE TABLE api_keys (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key_hash     TEXT UNIQUE NOT NULL,        -- bcrypt hash, raw key never stored
  key_prefix   TEXT NOT NULL,               -- first 8 chars, shown in UI for identification
  label        TEXT,
  base_limit   INT NOT NULL DEFAULT 100,    -- requests per window at neutral reputation
  strategy     TEXT NOT NULL DEFAULT 'sliding_window_counter'
               CHECK (strategy IN ('token_bucket', 'sliding_window_log', 'sliding_window_counter')),
  active       BOOLEAN NOT NULL DEFAULT true,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at   TIMESTAMPTZ,
  -- Added in migration 003: operator whitelist suppresses anomaly logging when non-null and in the future
  whitelisted_until TIMESTAMPTZ
);

CREATE INDEX idx_api_keys_tenant_id ON api_keys (tenant_id);
CREATE INDEX idx_api_keys_key_hash ON api_keys (key_hash);
CREATE INDEX idx_api_keys_active ON api_keys (active) WHERE active = true;
-- Added in migration 003: partial index for the whitelist check query
CREATE INDEX idx_api_keys_whitelisted_until ON api_keys (whitelisted_until) WHERE whitelisted_until IS NOT NULL;

-- ============================================================
-- ENDPOINT COST CONFIG
-- ============================================================
CREATE TABLE endpoint_costs (
  id           SERIAL PRIMARY KEY,
  path_pattern TEXT NOT NULL UNIQUE,        -- exact path match only, e.g. '/search', '/bulk-export'
  cost         INT NOT NULL DEFAULT 1 CHECK (cost > 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Added in migration 004: per-endpoint default strategy and active flag for the Endpoint Config UI
  strategy     TEXT NOT NULL DEFAULT 'token_bucket'
               CHECK (strategy IN ('token_bucket', 'sliding_window_log', 'sliding_window_counter')),
  active       BOOLEAN NOT NULL DEFAULT true
);


CREATE TABLE endpoint_strategy_overrides (
  id           SERIAL PRIMARY KEY,
  api_key_id   UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  path_pattern TEXT NOT NULL,               -- exact path match only
  strategy     TEXT NOT NULL
               CHECK (strategy IN ('token_bucket', 'sliding_window_log', 'sliding_window_counter')),
  base_limit   INT,   -- nullable: if null, inherit the key's default base_limit
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (api_key_id, path_pattern)
);

CREATE INDEX idx_endpoint_overrides_key ON endpoint_strategy_overrides (api_key_id);

-- ============================================================
-- DECISION LOG  (every allow / throttle / challenge / block)
-- ============================================================
CREATE TABLE decision_log (
  id                       BIGSERIAL PRIMARY KEY,
  api_key_id               UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  endpoint                 TEXT NOT NULL,
  decision                 TEXT NOT NULL
                            CHECK (decision IN ('allow', 'throttle', 'challenge', 'block')),
  reason_features          JSONB,           -- e.g. {"error_rate":0.42,"timing_variance":0.02}
  reputation_score_at_time NUMERIC(5,2),
  cost_consumed            INT NOT NULL DEFAULT 1,
  origin_ip                INET,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_decision_log_api_key_id ON decision_log (api_key_id);
CREATE INDEX idx_decision_log_created_at ON decision_log (created_at DESC);
CREATE INDEX idx_decision_log_decision ON decision_log (decision);
-- Composite index for the operator dashboard's "recent events for this key" query
CREATE INDEX idx_decision_log_key_time ON decision_log (api_key_id, created_at DESC);

-- ============================================================
-- REPUTATION HISTORY  (time series, for trend charts)
-- ============================================================
CREATE TABLE reputation_history (
  id           BIGSERIAL PRIMARY KEY,
  api_key_id   UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  score        NUMERIC(5,2) NOT NULL CHECK (score >= 0 AND score <= 100),
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_reputation_history_key_time ON reputation_history (api_key_id, recorded_at DESC);
```

---

## 4. Full Schema — Redis (Upstash)

| Key pattern | Type | TTL | Purpose |
|---|---|---|---|
| `ratelimit:{api_key_id}:{endpoint}:tokens` | Hash `{tokens, last_refill_ts}` | Window length | Token bucket state |
| `ratelimit:{api_key_id}:{endpoint}:log` | Sorted Set (score = timestamp) | Window length | Sliding window log entries |
| `ratelimit:{api_key_id}:{endpoint}:counter` | Hash `{current, previous, window_start}` | 2x window length | Sliding window counter state |
| `reputation:{api_key_id}` | Hash `{score, error_rate, timing_variance, sequence_score, updated_at}` | None (persisted, refreshed continuously) | Live behavior score components |
| `blocklist:{api_key_id}` | String (reason) | Duration of block | Active temporary block, auto-expires |
| `anomaly:{api_key_id}:events` | List (capped at N, LTRIM after push) | 24h | Recent anomaly events for dashboard drill-down |
| `session:{jwt_jti}` | String (tenant_id) | Token expiry | Optional JWT revocation check |

**Atomicity requirement (TRD §5, §8):** all read-modify-write sequences on the `ratelimit:*` and `reputation:*` keys must execute via a single Lua script (`EVAL`) to guarantee correctness across concurrent gateway instances. Never perform a bare `GET` followed by a separate `SET`/`INCR` for these keys from application code.

---

## 5. Relationship & Constraint Summary

| Relationship | Type | On Delete |
|---|---|---|
| `tenants.id` → `api_keys.tenant_id` | 1-to-many | CASCADE (deleting a tenant removes their keys) |
| `api_keys.id` → `decision_log.api_key_id` | 1-to-many | CASCADE |
| `api_keys.id` → `reputation_history.api_key_id` | 1-to-many | CASCADE |
| `endpoint_costs.path_pattern` | Exact path match at runtime against `decision_log.endpoint`, no FK | — |
| `endpoint_strategy_overrides.path_pattern` | Exact path match at runtime against request endpoint, per `api_key_id`, no FK | — |

CASCADE on `api_keys`/`tenants` deletion is a deliberate choice for a student-project scope — in a real production system you'd more likely soft-delete and retain logs for compliance, which is worth a one-line callout in your report as a known simplification.

---

## 6. Indexing Strategy Notes

- `decision_log` is the highest-write-volume table and the one most likely to be queried with a time range (`created_at DESC`) filtered by a specific key — the composite index `(api_key_id, created_at DESC)` is what makes the operator drill-down screen (screen 9) and the tenant's recent-events table (screen 3) fast without a sequential scan.
- Avoid indexing `reason_features` (JSONB) unless you add a specific query that filters on individual feature values — for this project's scope, retrieving the whole JSON blob for display is sufficient and a GIN index would be premature optimization you can't justify in a viva.
- `api_keys.key_hash` has a unique index since it's looked up on every single gateway request (to resolve which tenant/limits apply) — this is on the hot path even though it lives in Postgres, so its lookup speed matters.

---

## 7. Data Retention (explicit, since decision_log grows fast under load testing)

Given Neon's free tier is 0.5GB, and `decision_log` is written on every evaluated request, add a pruning job (or manual cleanup query) rather than letting it grow unbounded during repeated load/attack-simulation testing:

```sql
DELETE FROM decision_log WHERE created_at < now() - INTERVAL '14 days';
DELETE FROM reputation_history WHERE recorded_at < now() - INTERVAL '14 days';
```

Mentioning this pruning strategy explicitly in your report is worth doing — it signals awareness of the free-tier constraint from the TRD rather than an oversight.

---

## 8. Sample Queries (for dashboard implementation reference)

```sql
-- Tenant dashboard: current month usage vs quota
SELECT COUNT(*) AS requests_this_month
FROM decision_log dl
JOIN api_keys ak ON ak.id = dl.api_key_id
WHERE ak.tenant_id = $1 AND dl.created_at >= date_trunc('month', now());

-- Operator dashboard: top consumers with active anomalies
SELECT ak.id, ak.label, t.email,
       COUNT(*) FILTER (WHERE dl.decision != 'allow') AS violation_count,
       AVG(dl.reputation_score_at_time) AS avg_reputation
FROM decision_log dl
JOIN api_keys ak ON ak.id = dl.api_key_id
JOIN tenants t ON t.id = ak.tenant_id
WHERE dl.created_at >= now() - INTERVAL '1 hour'
GROUP BY ak.id, ak.label, t.email
ORDER BY violation_count DESC
LIMIT 20;

-- Decision drill-down: full reasoning for one flagged request
SELECT * FROM decision_log WHERE id = $1;

-- Reputation trend chart (last 24h, one point per hour)
SELECT date_trunc('hour', recorded_at) AS hour, AVG(score) AS avg_score
FROM reputation_history
WHERE api_key_id = $1 AND recorded_at >= now() - INTERVAL '24 hours'
GROUP BY hour
ORDER BY hour;
```
