-- ============================================================
-- ENDPOINT STRATEGY OVERRIDES (per-key, per-path rate limit config)
-- ============================================================
CREATE TABLE IF NOT EXISTS endpoint_strategy_overrides (
  id           SERIAL PRIMARY KEY,
  api_key_id   UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  path_pattern TEXT NOT NULL,
  strategy     TEXT NOT NULL
               CHECK (strategy IN ('token_bucket', 'sliding_window_log', 'sliding_window_counter')),
  base_limit   INT,   -- nullable: if null, inherit the key's default base_limit
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (api_key_id, path_pattern)
);

CREATE INDEX IF NOT EXISTS idx_endpoint_overrides_key ON endpoint_strategy_overrides (api_key_id);
