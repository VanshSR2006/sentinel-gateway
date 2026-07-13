# sentinel-gateway

> Adaptive API gateway with behavior-aware rate limiting and explainable abuse detection — built for correctness under concurrent load, not just a single static threshold.

**Status: in active development.** Core rate-limiting algorithms and schema are implemented and tested; reputation scoring, anomaly detection, API surface, and UI are in progress. See [Implementation Plan](./docs/IMPLEMENTATION_PLAN.md) for full build sequencing.

## Why this exists

Most rate-limiting implementations apply one fixed threshold uniformly to every client, which either throttles legitimate bursty traffic or lets scripted abuse slip through just under the limit. sentinel-gateway replaces that with per-client adaptive limits, cost-weighted quotas, and explainable decisions instead of a black-box block/allow. Full problem statement and differentiation rationale: [PRD](./docs/PRD.md).

## Architecture

Two data stores by design, not incidentally: **Postgres (Neon)** for durable relational data (tenants, keys, audit history), **Redis (Upstash)** for hot-path rate-limit state with atomic Lua-scripted operations to stay correct under concurrent, multi-instance load. Full breakdown: [TRD](./docs/TRD.md) · [Database Schema](./docs/DB_SCHEMA.md).

## What's built so far

- **Schema** — full Postgres schema (tenants, api_keys, endpoint_costs, decision_log, reputation_history) migrated and verified against the schema doc.
- **Rate-limiting engine** (`/packages/rate-limiter`) — three interchangeable, atomically-safe algorithms behind a common `RateLimiter` interface:
  - Token bucket — continuous refill, smooths bursts
  - Sliding window log — exact, memory scales with request volume
  - Sliding window counter — O(1) memory, bounded approximation at window boundaries
  
  Each uses a single atomic Redis Lua script (not application-level GET-then-SET) to stay race-free across concurrent gateway instances, with a configurable fail-open/fail-closed policy on Redis errors.

## What's next

Distributed concurrency proof (multi-instance load test), reputation/behavior scoring, statistical anomaly detection, the full API surface, and the tenant/operator dashboards. Tracked in [IMPLEMENTATION_PLAN.md](./docs/IMPLEMENTATION_PLAN.md).

## Tech stack

Node.js + TypeScript, Express, Postgres (Neon, free tier), Redis (Upstash, free tier), Docker Compose for local multi-instance testing. Entirely free-tier infrastructure — no paid services required to run or deploy. Full stack rationale: [TRD](./docs/TRD.md).

## Local setup

```bash
git clone https://github.com/VanshSR2006/sentinel-gateway.git
cd sentinel-gateway
npm install
cp .env.example .env   # fill in your own Neon + Upstash credentials
npm test
```

## Docs

- [Product Requirements (PRD)](./docs/PRD.md)
- [Technical Requirements (TRD)](./docs/TRD.md)
- [Database Schema](./docs/DB_SCHEMA.md)
- [Implementation Plan](./docs/IMPLEMENTATION_PLAN.md)
