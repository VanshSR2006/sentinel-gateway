-- Operator authorization and manual anomaly override state.
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS is_operator BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS whitelisted_until TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_api_keys_whitelisted_until
  ON api_keys (whitelisted_until)
  WHERE whitelisted_until IS NOT NULL;
