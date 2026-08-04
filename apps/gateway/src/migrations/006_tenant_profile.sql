-- ============================================================
-- TENANT PROFILE FIELDS (name and phone for signup)
-- ============================================================
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS name TEXT,
  ADD COLUMN IF NOT EXISTS phone TEXT;