-- Extension needed for gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================
-- TENANTS
-- ============================================================
CREATE TABLE IF NOT EXISTS tenants (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  plan_tier     TEXT NOT NULL DEFAULT 'free'
                CHECK (plan_tier IN ('free', 'pro', 'enterprise')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tenants_email ON tenants (email);

-- ============================================================
-- API KEYS
-- ============================================================
CREATE TABLE IF NOT EXISTS api_keys (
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
  revoked_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_api_keys_tenant_id ON api_keys (tenant_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_key_hash ON api_keys (key_hash);
CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys (active) WHERE active = true;

-- ============================================================
-- ENDPOINT COST CONFIG
-- ============================================================
CREATE TABLE IF NOT EXISTS endpoint_costs (
  id           SERIAL PRIMARY KEY,
  path_pattern TEXT NOT NULL UNIQUE,        -- e.g. '/search', '/bulk-export'
  cost         INT NOT NULL DEFAULT 1 CHECK (cost > 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================
-- DECISION LOG  (every allow / throttle / challenge / block)
-- ============================================================
CREATE TABLE IF NOT EXISTS decision_log (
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

CREATE INDEX IF NOT EXISTS idx_decision_log_api_key_id ON decision_log (api_key_id);
CREATE INDEX IF NOT EXISTS idx_decision_log_created_at ON decision_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_decision_log_decision ON decision_log (decision);
-- Composite index for the operator dashboard's "recent events for this key" query
CREATE INDEX IF NOT EXISTS idx_decision_log_key_time ON decision_log (api_key_id, created_at DESC);

-- ============================================================
-- REPUTATION HISTORY  (time series, for trend charts)
-- ============================================================
CREATE TABLE IF NOT EXISTS reputation_history (
  id           BIGSERIAL PRIMARY KEY,
  api_key_id   UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  score        NUMERIC(5,2) NOT NULL CHECK (score >= 0 AND score <= 100),
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_reputation_history_key_time ON reputation_history (api_key_id, recorded_at DESC);
