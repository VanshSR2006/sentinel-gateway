# Technical Requirements Document
## Adaptive API Gateway with Behavior-Aware Rate Limiting & Abuse Detection

**Version:** 1.0
**Companion to:** PRD_Adaptive_API_Gateway.md
**Cost constraint:** Entire system must run at $0 using free tiers or self-hosted-locally components. No credit card required anywhere in the stack.

---

## 1. Stack Selection Principles

Every tool below was chosen against three filters, in order:
1. **Genuinely free with no time bomb** — no 14/30-day trial that quietly expires mid-semester (this ruled out Render's free Postgres, which auto-deletes after 30 days).
2. **Reliable enough to demo live** without cold-start surprises derailing your evaluation.
3. **Industry-standard**, so what you learn transfers directly to real engineering interviews — not a toy tool nobody uses outside tutorials.

Pricing/limits below were verified in July 2026; free-tier terms do shift over time, so re-check the provider's pricing page close to your deployment date.

---

## 2. Tech Stack Summary

| Layer | Choice | Why | Cost |
|---|---|---|---|
| Gateway/backend runtime | Node.js + TypeScript (Express or Fastify) | You already have production Express experience from BMSCEReconnect — reuse that fluency instead of a new language | Free (OSS) |
| Shared state / rate-limit counters | **Upstash Redis** | Free tier: 256MB, 500K commands/month, no card required, REST API works cleanly from any environment including serverless — and it's the industry-standard choice for exactly this rate-limiting use case | Free, permanent |
| Primary database (tenants, API keys, audit logs) | **Neon Postgres** | Free tier is permanent (not a trial): 0.5GB storage, 100 compute-hours/month per project, no card required, standard Postgres (transfers directly to real-world skills, unlike a proprietary DB) | Free, permanent |
| Frontend (tenant + operator dashboards) | React + Vite, or Next.js | Fast to vibecode, huge ecosystem, deploys free | Free (OSS) |
| Frontend hosting | **Vercel** (Hobby) or **Cloudflare Pages** | Permanent free tier for static/SSR frontend hosting, generous request limits, no card required | Free, permanent |
| Backend hosting (for demo/deployment) | **Render free web service**, OR self-hosted via Docker on your own machine for the concurrency demo | Render free tier works for a low-traffic demo (spins down after 15 min idle, ~30-60s cold start — acceptable if you "wake it" before a viva) | Free |
| Multi-instance concurrency proof | **Docker Compose, run locally** | Spinning up 3 gateway containers locally against the same Redis is the cleanest, most controllable way to prove race-free behavior — don't pay for cloud VMs for this | Free |
| Containerization | Docker + Docker Compose | Standard, and doubles as your "multi-instance" demo environment | Free (OSS) |
| CI | **GitHub Actions** | Free minutes for public repos (and generous free minutes for private student repos) | Free |
| Charts/analytics on dashboard | Recharts or Chart.js | Lightweight, no backend dependency | Free (OSS) |
| Auth (tenant signup/login) | Self-rolled JWT + bcrypt (you already built this in BMSCEReconnect) | Reuse existing expertise rather than adding a new dependency like Auth0 (which has usage limits) | Free |
| API documentation | Swagger/OpenAPI (swagger-ui-express) | Auto-generated, standard, free | Free (OSS) |
| Attack simulation scripts | Python or Node scripts using `autocannon` / `k6` (OSS load-testing tools) | k6 has a free OSS core sufficient for this; no cloud k6 subscription needed | Free (OSS) |
| Version control | GitHub | Free for public/private student repos | Free |

**Total monthly cost: $0.** No component above requires a credit card to provision.

---

## 3. Architecture

### 3.1 Component Diagram

```
┌────────────┐      ┌────────────┐      ┌────────────┐
│  Tenant     │      │  Operator   │      │  Attack     │
│  Dashboard  │      │  Dashboard  │      │  Simulator  │
│  (React,    │      │  (React,    │      │  (k6/       │
│  on Vercel) │      │  on Vercel) │      │  autocannon)│
└──────┬──────┘      └──────┬──────┘      └──────┬──────┘
       │                    │                    │
       └────────────────────┴────────────────────┘
                             │  HTTPS / REST
                             ▼
              ┌───────────────────────────┐
              │  Gateway API (Express/Fastify) │
              │  — 3 instances via Docker Compose
              │    for the concurrency demo    │
              └─────────────┬─────────────────┘
                             │
            ┌────────────────┼────────────────┐
            ▼                ▼                ▼
   ┌────────────────┐ ┌──────────────┐ ┌─────────────────┐
   │ Upstash Redis   │ │ Neon Postgres│ │ Downstream demo │
   │ (counters,      │ │ (tenants,    │ │ backend API     │
   │  reputation,    │ │  API keys,   │ │ (protected by   │
   │  Lua scripts)   │ │  audit log)  │ │  the gateway)   │
   └────────────────┘ └──────────────┘ └─────────────────┘
```

### 3.2 Why Redis for hot-path state, Postgres for everything else

Redis (Upstash) holds only what needs sub-millisecond, high-write-frequency access: rate-limit counters, sliding-window logs, reputation scores. Postgres (Neon) holds durable, relational data: tenant accounts, API key metadata, plan tiers, audit/event history. This split is the standard real-world pattern (hot path in-memory, durable data in a relational store) and is worth explicitly justifying in your report — it shows you understand *why* two data stores exist, not just that you used them both.

---

## 4. Data Model (Postgres — Neon)

```sql
-- Tenants (developer accounts)
CREATE TABLE tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  plan_tier TEXT NOT NULL DEFAULT 'free', -- free | pro | enterprise (mocked)
  created_at TIMESTAMPTZ DEFAULT now()
);

-- API Keys
CREATE TABLE api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  key_hash TEXT UNIQUE NOT NULL,
  label TEXT,
  base_limit INT NOT NULL DEFAULT 100,     -- requests/window at neutral reputation
  strategy TEXT NOT NULL DEFAULT 'sliding_window_counter', -- token_bucket | sliding_window_log | sliding_window_counter
  active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Endpoint cost weights
CREATE TABLE endpoint_costs (
  id SERIAL PRIMARY KEY,
  path_pattern TEXT NOT NULL,       -- e.g. '/search', '/bulk-export'
  cost INT NOT NULL DEFAULT 1
);

-- Audit / decision log (every allow/throttle/block, with reasoning)
CREATE TABLE decision_log (
  id BIGSERIAL PRIMARY KEY,
  api_key_id UUID REFERENCES api_keys(id),
  endpoint TEXT NOT NULL,
  decision TEXT NOT NULL,           -- allow | throttle | challenge | block
  reason_features JSONB,            -- {"error_rate": 0.4, "timing_variance": 0.02, ...}
  reputation_score_at_time NUMERIC,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Reputation score history (for dashboard trend charts)
CREATE TABLE reputation_history (
  id BIGSERIAL PRIMARY KEY,
  api_key_id UUID REFERENCES api_keys(id),
  score NUMERIC NOT NULL,
  recorded_at TIMESTAMPTZ DEFAULT now()
);
```

## 5. Data Model (Redis — Upstash)

| Key pattern | Type | Purpose |
|---|---|---|
| `ratelimit:{api_key_id}:{endpoint}` | String/Sorted Set (per algorithm) | Current window counter / token bucket state |
| `reputation:{api_key_id}` | Hash | Live behavior score components (error_rate, timing_variance, sequence_score: ratio of unique endpoints in the last 5 requests to window size) |
| `blocklist:{api_key_id}` | String with TTL | Active temporary block, auto-expires |
| `anomaly:{api_key_id}:events` | List (capped) | Recent anomaly events for dashboard drill-down |

All counter mutations use **Lua scripting via `EVAL`** (or `MULTI`/`EXEC` where sufficient) to guarantee atomicity across concurrent gateway instances — this is the concrete implementation of the distributed-correctness requirement from the PRD.

---

## 6. API Surface (representative, not exhaustive)

```
POST   /auth/signup                     Tenant signup
POST   /auth/login                      Tenant login → JWT
POST   /keys                            Generate new API key
GET    /keys                            List tenant's keys
PATCH  /keys/:id                        Update strategy/base_limit

GET    /gateway/*                       Proxied request through gateway (demo backend behind it)

GET    /dashboard/tenant/usage          Tenant's own usage graph data
GET    /dashboard/tenant/reputation     Tenant's own reputation trend

GET    /dashboard/operator/overview     Cross-tenant top consumers, active anomalies
GET    /dashboard/operator/keys/:id     Full decision-log drill-down for one client
POST   /dashboard/operator/keys/:id/whitelist
POST   /dashboard/operator/keys/:id/block
```

All endpoints documented via Swagger/OpenAPI at `/api-docs`, auto-generated from route annotations — free, standard, and doubles as a polish point in your demo.

---

## 7. Algorithm Implementation Notes

| Algorithm | Redis structure | Key tradeoff to articulate in viva |
|---|---|---|
| Token bucket | Hash: `{tokens, last_refill_ts}` | Smooths bursts naturally; requires careful refill-timing math to avoid drift |
| Sliding window log | Sorted Set: timestamp as score | Perfectly accurate; memory grows with request volume in-window |
| Sliding window counter | Two counters (current + previous window) with weighted interpolation | Good accuracy/memory compromise; slight approximation at window boundaries |

# Technical Requirements Document
## Adaptive API Gateway with Behavior-Aware Rate Limiting & Abuse Detection

**Version:** 1.0
**Companion to:** PRD_Adaptive_API_Gateway.md
**Cost constraint:** Entire system must run at $0 using free tiers or self-hosted-locally components. No credit card required anywhere in the stack.

---

## 1. Stack Selection Principles

Every tool below was chosen against three filters, in order:
1. **Genuinely free with no time bomb** — no 14/30-day trial that quietly expires mid-semester (this ruled out Render's free Postgres, which auto-deletes after 30 days).
2. **Reliable enough to demo live** without cold-start surprises derailing your evaluation.
3. **Industry-standard**, so what you learn transfers directly to real engineering interviews — not a toy tool nobody uses outside tutorials.

Pricing/limits below were verified in July 2026; free-tier terms do shift over time, so re-check the provider's pricing page close to your deployment date.

---

## 2. Tech Stack Summary

| Layer | Choice | Why | Cost |
|---|---|---|---|
| Gateway/backend runtime | Node.js + TypeScript (Express or Fastify) | You already have production Express experience from BMSCEReconnect — reuse that fluency instead of a new language | Free (OSS) |
| Shared state / rate-limit counters | **Upstash Redis** | Free tier: 256MB, 500K commands/month, no card required, REST API works cleanly from any environment including serverless — and it's the industry-standard choice for exactly this rate-limiting use case | Free, permanent |
| Primary database (tenants, API keys, audit logs) | **Neon Postgres** | Free tier is permanent (not a trial): 0.5GB storage, 100 compute-hours/month per project, no card required, standard Postgres (transfers directly to real-world skills, unlike a proprietary DB) | Free, permanent |
| Frontend (tenant + operator dashboards) | React + Vite, or Next.js | Fast to vibecode, huge ecosystem, deploys free | Free (OSS) |
| Frontend hosting | **Vercel** (Hobby) or **Cloudflare Pages** | Permanent free tier for static/SSR frontend hosting, generous request limits, no card required | Free, permanent |
| Backend hosting (for demo/deployment) | **Render free web service**, OR self-hosted via Docker on your own machine for the concurrency demo | Render free tier works for a low-traffic demo (spins down after 15 min idle, ~30-60s cold start — acceptable if you "wake it" before a viva) | Free |
| Multi-instance concurrency proof | **Docker Compose, run locally** | Spinning up 3 gateway containers locally against the same Redis is the cleanest, most controllable way to prove race-free behavior — don't pay for cloud VMs for this | Free |
| Containerization | Docker + Docker Compose | Standard, and doubles as your "multi-instance" demo environment | Free (OSS) |
| CI | **GitHub Actions** | Free minutes for public repos (and generous free minutes for private student repos) | Free |
| Charts/analytics on dashboard | Recharts or Chart.js | Lightweight, no backend dependency | Free (OSS) |
| Auth (tenant signup/login) | Self-rolled JWT + bcrypt (you already built this in BMSCEReconnect) | Reuse existing expertise rather than adding a new dependency like Auth0 (which has usage limits) | Free |
| API documentation | Swagger/OpenAPI (swagger-ui-express) | Auto-generated, standard, free | Free (OSS) |
| Attack simulation scripts | Python or Node scripts using `autocannon` / `k6` (OSS load-testing tools) | k6 has a free OSS core sufficient for this; no cloud k6 subscription needed | Free (OSS) |
| Version control | GitHub | Free for public/private student repos | Free |

**Total monthly cost: $0.** No component above requires a credit card to provision.

---

## 3. Architecture

### 3.1 Component Diagram

```
┌────────────┐      ┌────────────┐      ┌────────────┐
│  Tenant     │      │  Operator   │      │  Attack     │
│  Dashboard  │      │  Dashboard  │      │  Simulator  │
│  (React,    │      │  (React,    │      │  (k6/       │
│  on Vercel) │      │  on Vercel) │      │  autocannon)│
└──────┬──────┘      └──────┬──────┘      └──────┬──────┘
       │                    │                    │
       └────────────────────┴────────────────────┘
                             │  HTTPS / REST
                             ▼
              ┌───────────────────────────┐
              │  Gateway API (Express/Fastify) │
              │  — 3 instances via Docker Compose
              │    for the concurrency demo    │
              └─────────────┬─────────────────┘
                             │
            ┌────────────────┼────────────────┐
            ▼                ▼                ▼
   ┌────────────────┐ ┌──────────────┐ ┌─────────────────┐
   │ Upstash Redis   │ │ Neon Postgres│ │ Downstream demo │
   │ (counters,      │ │ (tenants,    │ │ backend API     │
   │  reputation,    │ │  API keys,   │ │ (protected by   │
   │  Lua scripts)   │ │  audit log)  │ │  the gateway)   │
   └────────────────┘ └──────────────┘ └─────────────────┘
```

### 3.2 Why Redis for hot-path state, Postgres for everything else

Redis (Upstash) holds only what needs sub-millisecond, high-write-frequency access: rate-limit counters, sliding-window logs, reputation scores. Postgres (Neon) holds durable, relational data: tenant accounts, API key metadata, plan tiers, audit/event history. This split is the standard real-world pattern (hot path in-memory, durable data in a relational store) and is worth explicitly justifying in your report — it shows you understand *why* two data stores exist, not just that you used them both.

---

## 4. Data Model (Postgres — Neon)

```sql
-- Tenants (developer accounts)
CREATE TABLE tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  plan_tier TEXT NOT NULL DEFAULT 'free', -- free | pro | enterprise (mocked)
  created_at TIMESTAMPTZ DEFAULT now()
);

-- API Keys
CREATE TABLE api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  key_hash TEXT UNIQUE NOT NULL,
  label TEXT,
  base_limit INT NOT NULL DEFAULT 100,     -- requests/window at neutral reputation
  strategy TEXT NOT NULL DEFAULT 'sliding_window_counter', -- token_bucket | sliding_window_log | sliding_window_counter
  active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Endpoint cost weights
CREATE TABLE endpoint_costs (
  id SERIAL PRIMARY KEY,
  path_pattern TEXT NOT NULL,       -- e.g. '/search', '/bulk-export'
  cost INT NOT NULL DEFAULT 1
);

-- Audit / decision log (every allow/throttle/block, with reasoning)
CREATE TABLE decision_log (
  id BIGSERIAL PRIMARY KEY,
  api_key_id UUID REFERENCES api_keys(id),
  endpoint TEXT NOT NULL,
  decision TEXT NOT NULL,           -- allow | throttle | challenge | block
  reason_features JSONB,            -- {"error_rate": 0.4, "timing_variance": 0.02, ...}
  reputation_score_at_time NUMERIC,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Reputation score history (for dashboard trend charts)
CREATE TABLE reputation_history (
  id BIGSERIAL PRIMARY KEY,
  api_key_id UUID REFERENCES api_keys(id),
  score NUMERIC NOT NULL,
  recorded_at TIMESTAMPTZ DEFAULT now()
);
```

## 5. Data Model (Redis — Upstash)

| Key pattern | Type | Purpose |
|---|---|---|
| `ratelimit:{api_key_id}:{endpoint}` | String/Sorted Set (per algorithm) | Current window counter / token bucket state |
| `reputation:{api_key_id}` | Hash | Live behavior score components (error_rate, timing_variance, sequence_score: ratio of unique endpoints in the last 5 requests to window size) |
| `blocklist:{api_key_id}` | String with TTL | Active temporary block, auto-expires |
| `anomaly:{api_key_id}:events` | List (capped) | Recent anomaly events for dashboard drill-down |

All counter mutations use **Lua scripting via `EVAL`** (or `MULTI`/`EXEC` where sufficient) to guarantee atomicity across concurrent gateway instances — this is the concrete implementation of the distributed-correctness requirement from the PRD.

---

## 6. API Surface (representative, not exhaustive)

```
POST   /auth/signup                     Tenant signup
POST   /auth/login                      Tenant login → JWT
POST   /keys                            Generate new API key
GET    /keys                            List tenant's keys
PATCH  /keys/:id                        Update strategy/base_limit

GET    /gateway/*                       Proxied request through gateway (demo backend behind it)

GET    /dashboard/tenant/usage          Tenant's own usage graph data
GET    /dashboard/tenant/reputation     Tenant's own reputation trend

GET    /dashboard/operator/overview     Cross-tenant top consumers, active anomalies
GET    /dashboard/operator/keys/:id     Full decision-log drill-down for one client
POST   /dashboard/operator/keys/:id/whitelist
POST   /dashboard/operator/keys/:id/block
```

All endpoints documented via Swagger/OpenAPI at `/api-docs`, auto-generated from route annotations — free, standard, and doubles as a polish point in your demo.

---

## 7. Algorithm Implementation Notes

| Algorithm | Redis structure | Key tradeoff to articulate in viva |
|---|---|---|
| Token bucket | Hash: `{tokens, last_refill_ts}` | Smooths bursts naturally; requires careful refill-timing math to avoid drift |
| Sliding window log | Sorted Set: timestamp as score | Perfectly accurate; memory grows with request volume in-window |
| Sliding window counter | Two counters (current + previous window) with weighted interpolation | Good accuracy/memory compromise; slight approximation at window boundaries |

Implement all three as pluggable strategies behind a common interface (`checkLimit(apiKeyId, endpoint): Promise<Decision>`), selected per API key from the `strategy` column — this pluggable design is itself worth mentioning as a deliberate software-engineering choice (Strategy design pattern), not just an implementation detail.

---

## 8. Concurrency Correctness — Test Plan

1. Run 3 gateway instances via `docker-compose up --scale gateway=3`, all pointed at the same Upstash Redis instance.
2. Use `autocannon` or `k6` to fire N concurrent requests (e.g., 500 requests, 50 concurrent connections) against a single API key with a known limit (e.g., 100/window), routed round-robin across the 3 instances.
3. Assert: total allowed requests never exceeds the configured limit beyond the algorithm's documented slack (token bucket ≈ exact; sliding window counter has bounded approximation error — know this number and be ready to explain it).
4. Repeat with a naive (non-atomic) implementation first, deliberately show it *fails* this test, then show the Lua-script version passing. This before/after comparison is one of the strongest things you can put in your report and demo — it proves you understand *why* the atomic approach matters, not just that you used Redis.

---

## 9. Anomaly Detection — Implementation Notes

- Compute rolling statistics (mean, standard deviation) of inter-request interval and error rate per API key using an exponentially weighted moving average (EWMA) — cheap to compute incrementally, no need to store full history.
- Flag when a live feature value crosses a z-score threshold (e.g., |z| > 3) relative to that client's own historical baseline — this makes detection personalized per client rather than a single global rule.
- Store the specific triggering feature(s) in `decision_log.reason_features` so the dashboard can always show *why*, satisfying the explainability requirement from the PRD.
- Libraries: plain JavaScript/TypeScript math is sufficient (no ML library needed) — keeping this dependency-free is itself a valid design choice to defend (simplicity, auditability, no black-box).

---

## 10. Deployment Plan (all free)

| Component | Where | Notes |
|---|---|---|
| Gateway API | Render free web service (for live demo URL) + Docker Compose locally (for concurrency proof) | Wake the Render instance ~5 min before any live evaluation to avoid cold-start |
| Frontend dashboards | Vercel Hobby | Auto-deploys from GitHub on push |
| Redis | Upstash free | Single instance shared across all gateway replicas |
| Postgres | Neon free | Single project, single branch is enough; branching feature can be mentioned as a "nice to have explored" if time permits |
| Demo backend (protected API) | Same Render service or a second free instance | Keep intentionally simple — its only job is to be protected, not to be interesting |

---

## 11. Testing Strategy

- **Unit tests**: each rate-limiting algorithm tested in isolation (Jest/Vitest) — boundary conditions, refill timing, window rollover.
- **Concurrency/integration test**: the multi-instance race test described in §8, scripted and reproducible (not just eyeballed once).
- **Anomaly detection test**: feed synthetic "human-like" vs. "scripted" traffic patterns, verify correct classification and reasoning output.
- **End-to-end**: Cypress or Playwright (both free/OSS) for the dashboard flows — signup, key generation, live usage view.

---

## 12. Security Notes (keep it real, not just checkbox)

- API keys stored as hashes (never plaintext) in Postgres — reuse your bcrypt experience from BMSCEReconnect.
- JWT for dashboard auth, short expiry + refresh flow.
- Rate-limit the auth endpoints themselves (signup/login) using the same engine you built — a nice self-referential demo point ("the gateway protects itself").
- All secrets (Redis URL, Postgres connection string, JWT secret) via environment variables, never committed — `.env.example` checked in, `.env` gitignored.

---

## 13. What NOT to spend money on (explicit guardrails)

- Do not upgrade Upstash/Neon/Render/Vercel free tiers — the scoped data volumes in this project fit comfortably within free limits.
- Do not use paid load-testing SaaS (k6 Cloud, BlazeMeter) — the OSS `k6` CLI run locally is sufficient for the concurrency and attack-simulation demos.
- Do not use a paid CAPTCHA service for the "challenge" step — stub it as a simulated challenge state in the decision ladder; note in the report that real CAPTCHA integration is future work (this is already called out as out-of-scope in the PRD).


Implement all three as pluggable strategies behind a common interface (`checkLimit(apiKeyId, endpoint): Promise<Decision>`), selected per API key from the `strategy` column — this pluggable design is itself worth mentioning as a deliberate software-engineering choice (Strategy design pattern), not just an implementation detail.

---

## 8. Concurrency Correctness — Test Plan

1. Run 3 gateway instances via `docker-compose up --scale gateway=3`, all pointed at the same Upstash Redis instance.
2. Use `autocannon` or `k6` to fire N concurrent requests (e.g., 500 requests, 50 concurrent connections) against a single API key with a known limit (e.g., 100/window), routed round-robin across the 3 instances.
3. Assert: total allowed requests never exceeds the configured limit beyond the algorithm's documented slack (token bucket ≈ exact; sliding window counter has bounded approximation error — know this number and be ready to explain it).
4. Repeat with a naive (non-atomic) implementation first, deliberately show it *fails* this test, then show the Lua-script version passing. This before/after comparison is one of the strongest things you can put in your report and demo — it proves you understand *why* the atomic approach matters, not just that you used Redis.

---

## 9. Anomaly Detection — Implementation Notes

- Compute rolling statistics (mean, standard deviation) of inter-request interval and error rate per API key using an exponentially weighted moving average (EWMA) — cheap to compute incrementally, no need to store full history.
- Flag when a live feature value crosses a z-score threshold (e.g., |z| > 3) relative to that client's own historical baseline — this makes detection personalized per client rather than a single global rule.
- Store the specific triggering feature(s) in `decision_log.reason_features` so the dashboard can always show *why*, satisfying the explainability requirement from the PRD.
- Libraries: plain JavaScript/TypeScript math is sufficient (no ML library needed) — keeping this dependency-free is itself a valid design choice to defend (simplicity, auditability, no black-box).

---

## 10. Deployment Plan (all free)

| Component | Where | Notes |
|---|---|---|
| Gateway API | Render free web service (for live demo URL) + Docker Compose locally (for concurrency proof) | Wake the Render instance ~5 min before any live evaluation to avoid cold-start |
| Frontend dashboards | Vercel Hobby | Auto-deploys from GitHub on push |
| Redis | Upstash free | Single instance shared across all gateway replicas |
| Postgres | Neon free | Single project, single branch is enough; branching feature can be mentioned as a "nice to have explored" if time permits |
| Demo backend (protected API) | Same Render service or a second free instance | Keep intentionally simple — its only job is to be protected, not to be interesting |

---

## 11. Testing Strategy

- **Unit tests**: each rate-limiting algorithm tested in isolation (Jest/Vitest) — boundary conditions, refill timing, window rollover.
- **Concurrency/integration test**: the multi-instance race test described in §8, scripted and reproducible (not just eyeballed once).
- **Anomaly detection test**: feed synthetic "human-like" vs. "scripted" traffic patterns, verify correct classification and reasoning output.
- **End-to-end**: Cypress or Playwright (both free/OSS) for the dashboard flows — signup, key generation, live usage view.

---

## 12. Security Notes (keep it real, not just checkbox)

- API keys stored as hashes (never plaintext) in Postgres — reuse your bcrypt experience from BMSCEReconnect.
- JWT for dashboard auth, short expiry + refresh flow.
- Rate-limit the auth endpoints themselves (signup/login) using the same engine you built — a nice self-referential demo point ("the gateway protects itself").
- All secrets (Redis URL, Postgres connection string, JWT secret) via environment variables, never committed — `.env.example` checked in, `.env` gitignored.

---

## 13. What NOT to spend money on (explicit guardrails)

- Do not upgrade Upstash/Neon/Render/Vercel free tiers — the scoped data volumes in this project fit comfortably within free limits.
- Do not use paid load-testing SaaS (k6 Cloud, BlazeMeter) — the OSS `k6` CLI run locally is sufficient for the concurrency and attack-simulation demos.
- Do not use a paid CAPTCHA service for the "challenge" step — stub it as a simulated challenge state in the decision ladder; note in the report that real CAPTCHA integration is future work (this is already called out as out-of-scope in the PRD).
