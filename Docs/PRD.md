# Product Requirements Document
## Adaptive API Gateway with Behavior-Aware Rate Limiting & Abuse Detection

**Version:** 1.0
**Author:** V
**Institution:** BMS College of Engineering, Dept. of Computer Science
**Document Type:** Final Year B.Tech Project PRD

---

## 1. Problem Statement

Public and internal APIs are the backbone of modern SaaS products, but rate-limiting implementations at most small-to-mid companies remain primitive: a single fixed threshold (e.g., "100 req/min") applied uniformly to every client. This produces two failure modes simultaneously — legitimate users with bursty, latency-sensitive traffic get throttled unfairly, while scripted abuse (credential stuffing, scraping, inventory hoarding bots) evades detection because it stays just under the static threshold.

Enterprise-grade solutions (Cloudflare, Kong, AWS API Gateway with WAF) solve this well, but are expensive, heavyweight, and opaque. There is no accessible, explainable, self-hostable system that gives a mid-size engineering team both correct distributed rate-limiting **and** behavior-aware abuse detection with clear reasoning for every decision.

This project builds that system — a gateway that adapts limits per client based on observed behavior rather than a single static number, remains correct under concurrent/multi-instance load, and gives operators explainable, auditable decisions instead of a black-box block/allow.

---

## 2. Why This Differs From the "Standard" Student Version

Given the scale of the cohort (1500+ students), a large fraction of any "rate limiter" or "API gateway" projects submitted will converge on the same shape: a single-server token-bucket implementation wrapped in a REST API with a login page. To avoid that overlap, this PRD deliberately excludes basic-tier features from the core scope and requires the following non-negotiable differentiators:

| Basic version (avoid) | This project (build) |
|---|---|
| One rate-limiting algorithm, hardcoded | 3 algorithms, operator-selectable per endpoint, with documented tradeoffs |
| Single-instance in-memory counters | Correctness proven under multi-instance concurrent load via atomic Redis operations |
| Static per-key limit | Per-client adaptive limit driven by a behavior/reputation score |
| Binary allow/block | Graduated response ladder (throttle → CAPTCHA-style challenge stub → temporary block → escalation) with a human-readable reason |
| No abuse detection, or a hardcoded IP blocklist | Statistical anomaly scoring on request pattern, timing, and endpoint-sequence features |
| Dashboard shows raw request counts | Dashboard shows *why* a decision was made (feature contributions), not just a number |
| No cost model | Endpoint "cost" weighting (a search endpoint costs more quota than a health-check) — GraphQL-style cost-based limiting |
| Demo covers happy path only | Demo explicitly includes a live simulated attack (script hitting the gateway) to show detection in real time |

If a feature in this document doesn't clear this bar, it should be cut or deferred to future work rather than padded into the MVP.

---

## 3. Goals

1. Prove correct, race-free rate-limiting behavior across multiple gateway instances sharing state.
2. Replace static thresholds with a per-client adaptive limit derived from a transparent behavior score.
3. Detect abusive traffic patterns (not just volume) with explainable output, not a black-box flag.
4. Present the whole system as a self-serve developer product: signup, API key issuance, live usage dashboard, tiered plans — not just a backend service with no product surface.
5. Produce a live, reproducible demo where an attack script is run against the gateway during evaluation and the system visibly detects and mitigates it in real time.

## 4. Non-Goals (explicitly out of scope)

- Not a general-purpose WAF (no SQL-injection/XSS payload inspection).
- Not building a full API management suite (no API versioning, no full OpenAPI-based mocking).
- Not training a deep learning model — anomaly detection uses interpretable statistical/ML methods (this is a deliberate choice, see §8.3).
- Not handling payment processing for the "plan tier" concept — billing is simulated/mocked, not integrated with a real payment gateway.
- Not multi-region/geo-distributed — multi-*instance* correctness is in scope, multi-*datacenter* replication is future work.

---

## 5. Personas

**Priya — Backend engineer at a mid-size startup.** Wants to protect her company's public API without paying for Cloudflare Enterprise. Needs limits that don't punish legitimate power users, and wants an explanation when something gets blocked, not just a 429.

**Arjun — Platform/DevOps lead.** Responsible for uptime. Needs to see, at a glance, which clients are consuming disproportionate resources and why, and needs to trust that the system is correct under load — a rate limiter that itself becomes a bottleneck or has race conditions is worse than none.

**Dev consumer (Priya's API client, "Tenant").** Signs up, gets a key, wants a self-serve dashboard showing their own usage against their plan limit, with clear warnings before they get throttled.

---

## 6. System Overview

```
                     ┌─────────────────────┐
Client Requests ───► │   Gateway Instance A │──┐
                     └─────────────────────┘  │
                     ┌─────────────────────┐  ├──► Shared State (Redis)
Client Requests ───► │   Gateway Instance B │──┤        - counters
                     └─────────────────────┘  │        - behavior scores
                     ┌─────────────────────┐  │        - reputation history
Client Requests ───► │   Gateway Instance C │──┘
                     └─────────────────────┘
                              │
                              ▼
                     Decision Engine
                (algorithm + behavior score
                 + cost weighting → verdict)
                              │
                              ▼
                 Allow / Throttle / Challenge / Block
                              │
                              ▼
                      Downstream API
                              │
                              ▼
                  Analytics & Anomaly Pipeline ──► Operator Dashboard
```

---

## 7. Functional Requirements

### 7.1 Core Rate-Limiting Engine (study deeply, build by hand)

- Implement **token bucket**, **sliding window log**, and **sliding window counter** algorithms as interchangeable strategies.
- Each API key/endpoint pair can be assigned a strategy + base limit by the operator.
- Requirement: be able to articulate, per algorithm, memory cost, burst tolerance, and accuracy tradeoffs — this will be tested in the viva.
- All counter mutations must be atomic under concurrent access from multiple gateway instances (Redis `MULTI`/`EXEC` or Lua scripting — no read-then-write race windows).
- Correctness must be demonstrated with a concurrency test: N parallel clients firing simultaneous requests, verifying the enforced count never exceeds the configured limit by more than expected algorithmic slack.

### 7.2 Behavior / Reputation Scoring

- Each client (API key) accumulates a rolling reputation score based on:
  - Error rate (4xx/5xx ratio) generated by their requests
  - Request timing regularity (scripted traffic tends to have unnaturally low variance in inter-request intervals)
  - Endpoint access sequence (a bot hitting `/search` in a straight loop vs. a human's natural navigation pattern)
  - Historical violations
- Score is continuous, not binary, and directly modulates the effective limit — high-reputation clients get burst headroom, low-reputation clients get tightened limits automatically, without operator intervention.
- All score components must be individually visible on the dashboard (no single opaque number) — this is central to the "explainable, not black-box" differentiator.

### 7.3 Cost-Based Quota (not just request-count)

- Endpoints are assigned a "cost" weight (e.g., `/health = 1`, `/search = 5`, `/bulk-export = 25`).
- Quota is consumed in cost units, not raw request count — mirrors how GraphQL/Stripe-style APIs actually meter usage, and prevents a client from exhausting backend resources by hammering expensive endpoints while staying under a naive request-count limit.

### 7.4 Anomaly Detection Layer

- Statistical, explainable methods only (z-score / EWMA deviation on request-rate and timing features per client), not a deep model — see §8.3 for reasoning.
- Output includes the specific feature(s) that triggered the flag (e.g., "inter-request interval variance 0.02s — below human baseline") — never a bare "anomalous" label.
- Configurable response ladder: soft throttle → challenge stub (simulated CAPTCHA gate, not a real CAPTCHA integration) → temporary block → operator alert for sustained violation.

### 7.5 Developer-Facing Product Surface

- Self-serve signup, API key generation/rotation, plan tier selection (Free/Pro/Enterprise — mocked limits, no real billing).
- Tenant dashboard: live usage graph, remaining quota, reputation score trend, upcoming throttle warnings.
- Auto-generated API docs for the demo backend sitting behind the gateway.

### 7.6 Operator Dashboard

- Cross-tenant view: top consumers, active anomalies, live block/throttle events as they happen.
- Drill-down per client: full feature breakdown behind any decision (auditability requirement — an operator should never see a block with no explanation).
- Manual override controls: whitelist, force-block, adjust a client's base limit.

### 7.7 Live Attack Demo Mode

- A packaged attack simulation script (configurable: burst flood, slow-drip credential stuffing pattern, scripted-timing scraper) that can be run live during evaluation.
- Dashboard must visibly show detection and mitigation within seconds of the script starting — this is the single most important demo moment and should be rehearsed.

---

## 8. Technical Deep-Dive Topics (deliberate study requirements)

### 8.1 Rate-limiting algorithm theory
Token bucket vs. leaky bucket vs. sliding window log vs. sliding window counter — memory/accuracy/burst tradeoffs. Standard systems-design interview material; study this from first principles, not just implementation.

### 8.2 Distributed concurrency correctness
Race conditions in check-then-increment patterns; atomicity via Redis Lua scripting or `MULTI`/`EXEC`; what "correct under concurrency" actually means and how to test for it (not just assume it). This is the highest-leverage topic to master — it is the most interview-relevant and the most likely to be probed in your viva.

### 8.3 Why statistical anomaly detection over a trained deep model here
Deliberately chosen for explainability: z-score/EWMA-based detection lets you show the operator *exactly* which feature crossed which threshold, which matters enormously for a system that can block a paying customer's traffic. A black-box model would undermine the "explainable decisions" differentiator that separates this from generic AI-detector projects. Be ready to defend this as a considered tradeoff, not a shortcut.

### 8.4 Cost-based/weighted quota design
How real usage-metered APIs (Stripe, GraphQL query-cost analysis) model consumption beyond raw request counts, and why this is a more realistic representation of backend load.

---

## 9. Non-Functional Requirements

- Gateway decision latency: sub-20ms overhead per request under normal load (must be measured and reported, not assumed).
- System must remain correct (no over-limit leakage) when horizontally scaled to at least 3 gateway instances.
- Dashboard updates should reflect new events within ~2 seconds (near-real-time, not full real-time streaming requirement).

---

## 10. Success Metrics (for evaluation/demo)

- Concurrency test passes: enforced limits hold under simultaneous multi-client load across multiple instances.
- Attack simulation is detected and mitigated within a defined time window during the live demo.
- Every block/throttle decision shown on the dashboard has a visible, correct explanation.
- At least one clear example where the adaptive/behavior-based limit outperforms a static limit (e.g., a bursty-but-legitimate client is not throttled, while a steady-rate scripted client is).

---

## 11. Suggested Build Phases

1. **Algorithm study + single-instance implementation** — build and unit-test all three rate-limiting algorithms in isolation.
2. **Distributed correctness** — move state to Redis, implement atomic operations, write and pass the concurrency test.
3. **Behavior scoring + cost-based quota** — layer adaptive limits on top of the working core.
4. **Anomaly detection pipeline** — statistical feature extraction, scoring, explainability output.
5. **Product surface** — signup, key management, tenant + operator dashboards (vibecode-heavy phase).
6. **Attack simulation + demo rehearsal** — build the attack script, tune detection thresholds until the live demo is reliable.
7. **Documentation & report** — architecture writeup, algorithm tradeoff analysis, evaluation results.

---

## 12. Risks

- **Threshold tuning fragility**: anomaly detection thresholds may need real tuning time to avoid false positives during the live demo — budget explicit time for this, don't leave it to the last week.
- **Redis as single point of failure**: acceptable for project scope, but should be explicitly acknowledged as a known limitation in the report (shows maturity, not a gap).
- **Overlap risk**: even within this scope, ensure the behavior-scoring and cost-based quota pieces are actually implemented and demoed — a submission that quietly reverts to "just token bucket" loses the entire differentiation this PRD is built around.

---

## 13. Out-of-Scope / Future Work

- Real payment integration for plan tiers.
- Multi-datacenter/geo-distributed state replication.
- Real CAPTCHA integration (currently a stubbed challenge step).
- ML-based (non-statistical) anomaly detection as a stretch goal, once the explainable baseline is solid.
