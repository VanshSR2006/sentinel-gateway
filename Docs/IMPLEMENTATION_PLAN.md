# Antigravity Implementation Plan
## Adaptive API Gateway with Behavior-Aware Rate Limiting & Abuse Detection

**Companion docs (already built, feed all of these into the repo before starting):**
`PRD_Adaptive_API_Gateway.md`, `TRD_Adaptive_API_Gateway.md`, `Database_Schema_Adaptive_API_Gateway.md`, `Stitch_Prompts_Adaptive_API_Gateway.md` (+ exported Stitch screens)

---

## 0. Repo setup (do this before opening Antigravity)

```
/adaptive-api-gateway
  /docs
    PRD.md
    TRD.md
    DB_SCHEMA.md
  /apps
    /gateway        <- Express/TS backend (core algorithms live here)
    /tenant-dashboard   <- React frontend (from Stitch export)
    /operator-dashboard <- React frontend (from Stitch export)
  /packages
    /rate-limiter   <- pluggable algorithm strategies, isolated for unit testing
  docker-compose.yml
  AGENTS.md
  README.md
```

Copy your three docs into `/docs` under those exact names — Antigravity reads markdown files in-repo as grounding context, and having them at predictable paths means every task prompt below can just say "per /docs/TRD.md" instead of re-explaining the stack each time.

Create a minimal `AGENTS.md` at the root (Antigravity and Codex both pick this up):
```markdown
# Project context
Adaptive API Gateway — Node.js/TypeScript backend, React frontend, Postgres (Neon), Redis (Upstash).
Full spec: /docs/PRD.md, /docs/TRD.md, /docs/DB_SCHEMA.md
Conventions: TypeScript strict mode, Jest for tests, no `any` types, atomic Redis ops via Lua scripts only.
Test command: `npm test`
```

---

## 1. Sequencing principle

Build in the same order as the TRD's dependency chain, not screen-by-screen — the frontend has nothing real to display until the backend exists, and the backend's hardest part (concurrency correctness) needs to be solid before anything is layered on top of it. Each phase below lists: what to ask Antigravity, which mode to use, and what you personally must review before moving on.

---

## 2. Phase 1 — Scaffold + data layer

**Antigravity mode:** Plan mode (generates a Plan Artifact you approve before it writes code — use this for anything touching the schema, since mistakes here cascade).

**Task prompt:**
> Read /docs/TRD.md and /docs/DB_SCHEMA.md. Scaffold the backend at /apps/gateway: Express + TypeScript project, Postgres connection (Neon, via `pg` or `drizzle-orm`), Redis connection (Upstash, via `@upstash/redis`). Create the Postgres schema exactly as specified in DB_SCHEMA.md section 3, as a migration file. Do not implement any business logic yet — connections and schema only.

**You review before continuing:** the migration file matches the schema doc exactly (column types, constraints, indexes) — this is a five-minute check that prevents rework later.

---

## 3. Phase 2 — Rate-limiting algorithms (the part you study yourself)

**Antigravity mode:** Review-driven / agent-assisted, not autopilot. This is the phase from the TRD you committed to understanding deeply — keep Antigravity on a short leash here specifically.

**Task prompt (do this in three separate steps, one algorithm at a time, not all at once):**
> In /packages/rate-limiter, implement the token bucket algorithm as described in TRD section 7.1, behind a common `RateLimiter` interface with a `checkLimit(apiKeyId, endpoint): Promise<Decision>` method. Use Redis Hash storage per DB_SCHEMA.md section 4. Do not use a bare GET+SET — this must be race-free under concurrent calls. Write unit tests covering: normal consumption, refill timing, and a burst that should be rejected.

Repeat for sliding window log, then sliding window counter, reviewing the Lua script or MULTI/EXEC logic yourself each time before accepting — read every line, this is your highest-leverage viva material.

**You review before continuing:** you can personally explain, out loud, why each algorithm's Redis structure is race-free. If you can't, stop and ask Antigravity to walk you through its own generated code before moving on — don't accumulate code you don't understand.

---

## 4. Phase 3 — Concurrency correctness test

**Antigravity mode:** Plan mode for the test harness, then run it yourself.

**Task prompt:**
> Set up docker-compose.yml to run 3 instances of the gateway service, all pointed at the same Redis instance, per TRD section 8. Write a k6 or autocannon load-testing script that fires 500 concurrent requests against a single API key with a 100-request limit, routed round-robin across the 3 instances. The script should assert the enforced count never exceeds the algorithm's documented slack.

**You do this part personally:** run the test against a deliberately naive (non-atomic) version first, confirm it fails, then against the real implementation, confirm it passes. This before/after comparison — not just the passing test — is what goes in your report and demo.

---

## 5. Phase 4 — Reputation scoring + cost-weighted quota

**Antigravity mode:** Plan mode, then autopilot for boilerplate, review-driven for the scoring formula itself.

**Task prompt:**
> Implement the reputation scoring module per TRD section 7.2 and PRD section 7.2: track error rate, request timing variance, and endpoint sequence per api_key_id in Redis (per DB_SCHEMA.md `reputation:*` key). Expose each component individually (not just a combined score) since the dashboard must show why a score changed. Then implement cost-weighted quota consumption per TRD section 7.3, reading endpoint costs from the `endpoint_costs` Postgres table.

**You review:** confirm the score components are actually returned individually in the API response, not collapsed into one number before it reaches the frontend — this is required for the explainability requirement in the PRD, and it's an easy thing for an agent to quietly simplify away.

---

## 6. Phase 5 — Anomaly detection layer

**Antigravity mode:** Autopilot is fine here — the method (EWMA/z-score) is explicitly simple by design per TRD section 8.3.

**Task prompt:**
> Implement anomaly detection per TRD section 9: EWMA-based rolling stats per api_key_id, z-score threshold flagging, writing the specific triggering feature(s) into `decision_log.reason_features` as JSON. No ML library — plain TypeScript math only, per the design rationale in TRD section 9.

---

## 7. Phase 6 — API surface + auth

**Antigravity mode:** Autopilot, this is standard CRUD/auth work.

**Task prompt:**
> Implement the full API surface from TRD section 6: auth (signup/login with bcrypt + JWT), API key CRUD, the gateway proxy endpoint, and the dashboard data endpoints (tenant usage, tenant reputation, operator overview, operator key drill-down, whitelist/block actions). Add Swagger/OpenAPI docs via swagger-ui-express at /api-docs.

---

## 8. Phase 7 — Frontend wiring (Stitch exports → real data)

**Antigravity mode:** Autopilot — this is the highest-volume, lowest-risk vibecoding phase.

**Task prompt (per screen, using your completed Stitch exports):**
> Take the exported code for [screen name] at [path] and wire it to the real backend endpoints from /apps/gateway. Replace all placeholder/mock data with live API calls. Preserve the existing visual design exactly — only add data-fetching logic, loading states, and error states.

Do this screen-by-screen across all 10, in the same order as your app flow document, so you can sanity-check each one against real data as you go rather than discovering issues across all 10 at once at the end.

---

## 9. Phase 8 — Attack simulation + live demo rehearsal

**Antigravity mode:** Plan mode for the script, but rehearsal is yours alone.

**Task prompt:**
> Build an attack simulation script (Node or Python) with three modes — burst flood, slow-drip credential stuffing pattern, scripted-timing scraper — targeting the gateway's protected demo endpoint, per TRD section 7.7 / PRD section 7.7.

**You do this part personally, repeatedly:** tune anomaly thresholds until detection is reliable and visibly fast on the dashboard during a live run. Budget real time for this — threshold fragility is called out as a risk in PRD section 12, and it's the single most failure-prone part of your live demo if left untuned until the last week.

---

## 10. Phase 9 — Documentation + report

**Antigravity mode:** N/A — write this yourself, using Antigravity/Codex only to help pull metrics (actual measured latency, actual concurrency test results) into tables.

Update the "1.2ms latency" and similar placeholder claims flagged in the earlier Stitch review with real numbers from your Phase 3 test run before finalizing your report.

---

## 11. Checkpoint summary (what you must personally understand before submission)

| Area | Why it's non-negotiable |
|---|---|
| All 3 rate-limiting algorithm tradeoffs | Most interview-relevant, most likely to be probed |
| Why atomic Lua scripting prevents the race condition | Core distributed-systems claim of the whole project |
| Why statistical anomaly detection was chosen over ML | Directly defends against the "everyone else trained a model" comparison |
| The reputation score's individual components | This is your explainability differentiator — must not be a black box even to you |
| What's explicitly out of scope and why | Prevents being caught overclaiming (SOC2, multi-region, CRDTs — already flagged and removed from your UI copy) |

Everything else — dashboards, auth boilerplate, styling — can stay comfortably in "I vibecoded this and reviewed the output" territory without weakening your defense.
