-- ============================================================
-- ENDPOINT COSTS EXTENSION (Strategy & Active status for Endpoint Config UI)
-- ============================================================
ALTER TABLE endpoint_costs ADD COLUMN IF NOT EXISTS strategy TEXT NOT NULL DEFAULT 'token_bucket'
  CHECK (strategy IN ('token_bucket', 'sliding_window_log', 'sliding_window_counter'));
ALTER TABLE endpoint_costs ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;

INSERT INTO endpoint_costs (path_pattern, cost, strategy, active)
VALUES
  ('/api/v1/auth/login', 1, 'token_bucket', true),
  ('/api/v1/search/aggregate', 2, 'sliding_window_counter', true),
  ('/api/v1/user/profile/upload', 5, 'sliding_window_log', true),
  ('/demo/limited/burst', 1, 'token_bucket', true)
ON CONFLICT (path_pattern) DO NOTHING;
