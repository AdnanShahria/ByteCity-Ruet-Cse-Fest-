# Night Watch — Real-Time Banking Fraud Rule Engine

**Team OrbitSaaS** · **RUET CSE Fest 2K27 — BYTE CITY AI Hackathon (Mission 01)**

- **Live HTTPS Service:** `https://csefest.orbitsaas.cloud` (`GET /health`, `POST /decide`)
- **Core Stack:** Cloudflare Workers (TypeScript V8) · SQLite Durable Objects (`NightSessionDO`) · Groq Dual-Model Compiler (`openai/gpt-oss-20b` + `openai/gpt-oss-120b`)
- **Verification Status:** Shipment-Ready · **309+ Automated Checks Passed (0 Failures)** · **9 / 9 Contest Dimensions Verified**

Night Watch is a low-latency, strongly consistent banking fraud rule engine built for Byte City Bank. It compiles natural-English fraud rules on the fly, preserves exact balances under rush-hour concurrency, and reorders messy network deliveries deterministically in real time.

---

## 1. How OrbitSaaS Solves the 4 Night Watch Twists

| The Night Watch Twist | How OrbitSaaS Solves It | Verified Guarantee |
|---|---|---|
| **Spoken English Rules Changing Mid-Night** | Parallel **Groq Dual-Model Compiler** (`gpt-oss-20b` primary + `gpt-oss-120b` fallback) with strict AST & semantic validator, canonical alias map, and L1/L2 SHA-256 caching | **~1.13–1.25 s** uncached (15 rules), **19.6 ms** cached; all **8 built-in facts** & **49 historical features**; zero hallucination on unknown concepts |
| **Real Money & Rush-Hour Concurrency** | Per-session **SQLite Durable Object** (`NightSessionDO`) with a single-writer serialized turn queue and atomic SQLite transactions | **Zero double-spends** across 30-request simultaneous bursts; exact balances, holds, hourly Dhaka capacity, and permanent freezes |
| **Messy Delivery (OOO, Duplicates, Drops)** | Out-of-order `seq` resequencing buffer, **O(1) gap-timeout skip** (`1500 ms`), `409 STALE_SEQ`, and canonical idempotency cache with `409 PAYLOAD_MISMATCH` | Handles reversed waves, duplicate retries after `RULES_UPDATE`, and extreme gaps like `seq = 9999999999999` without hanging |
| **Consequences (Taka) & Session Isolation** | Deterministic per-night routing (`NIGHT_SESSION.getByName(session_id)`) + strict JSON-typed 7-step Bank Mechanics pipeline | **Zero cross-session leakage** (`90 / 90` across 6 parallel sessions) and exact Taka preservation |

---

## 2. System Architecture

```text
POST /decide ──► Worker Edge (src/index.ts)
                   │  • Fast JSON & schema validation (400 MALFORMED_JSON / MISSING_FIELD / INVALID_FIELD / UNKNOWN_TYPE)
                   │  • Deterministic per-night isolation: NIGHT_SESSION.getByName(session_id)
                   ▼
             NightSessionDO (src/do/NightSessionDO.ts) [SQLite Durable Object]
                   │  • Single-writer serialized turn queue (zero double-spends)
                   │  • Out-of-order seq buffer + 1500ms O(1) gap-timeout skip + 409 STALE_SEQ
                   │  • Canonical idempotency cache + 409 PAYLOAD_MISMATCH
                   │  • Atomic SQLite transactions (accounts, holds, Dhaka hourly capacity, history, responses)
                   │
                   ├──► Groq Dual-Model Rule Compiler (src/compiler/groqCompiler.ts)
                   │      • Parallel compilation (openai/gpt-oss-20b primary → openai/gpt-oss-120b fallback)
                   │      • L1 in-memory + L2 SQLite SHA-256 cache (19.6 ms cached / ~1.2 s uncached for 15 rules)
                   │      • Keyword Table + §1.7 conventions + strict AST & semantic validator
                   │
                   └──► Bank Mechanics Pipeline (src/engine/pipeline.ts)
                          • 7-step deterministic pipeline (money-in, freeze, funds, rules, hold capacity, freeze, ledger)
                          • 8 built-in facts + 49 historical rolling features (src/engine/facts.ts)
                          • Strict JSON-typed AST evaluator + auditable facts & explanations (src/engine/evaluator.ts)
```

---

## 3. Shipment-Ready Verification & SLA Scorecard

All checks documented in [test report 2.md](problem-set/test%20report%202.md) passed with **0 failures**:

| Verification Suite | Scope & Result | Measured Performance vs SLA |
|---|---|---|
| **Static Type Check (`npm run typecheck`)** | `tsc --noEmit` across `src/` & `test/` — **PASS (0 errors)** | Clean TypeScript build |
| **Unit & Compiler Stress (`npm test`)** | Night 0, edge cases & compiler stress — **14 / 14 PASS** | `3.56 s` total |
| **End-to-End Suite (`npm run e2e`)** | Night 0 replay, 25-burst, gap/conflicts, isolation, `seq=9999999999999` — **PASS** | `< 11 s` full E2E run |
| **Black-Box Core Suite (Track A)** | Validation (`91`), idempotency (`14`), OOO/gap (`23`), ledger (`36`), rush/isolation (`150`) — **218 / 218 PASS** | `/decide` median **`10.76 ms`** (SLA `8,000 ms`) · `/health` **`6.46 ms`** (SLA `90,000 ms`) |
| **Compiler & Feature Audit (Track B)** | `BUG-01`–`BUG-08` regressions, 5 adversarial regex traps, all **8 facts** + **49 features** — **77 / 77 PASS** | 15-rule uncached compile: **`1,134–1,250 ms`** · cached: **`19.6 ms`** |
| **Concurrency & Multi-Night Isolation** | `30 / 30` simultaneous `MFS_CASHOUT` rush + `6 × 15 = 90 / 90` overlapping sessions — **PASS** | **0 double-spends**, **0 `409`s**, **0 cross-session leaks** |
| **Production Edge Hosting** | Cloudflare Workers + SQLite Durable Objects at `https://csefest.orbitsaas.cloud` | Global HTTPS edge, 48-hour evaluation uptime ready |

---

## 4. Value for Users & Judge Quick-Taste (Try Live in 10s)

### How It Helps Everyone
- **Bank Risk & Fraud Desks:** Author or replace fraud rules in plain English mid-night (`RULES_UPDATE`) and enforce them across the bank in ~1.1 s — no code redeploy required.
- **Banking Customers:** Legitimate payments clear in ~11 ms with zero double-debits, while stolen-card probing and account takeovers are blocked or frozen instantly.
- **Judges & Auditors:** Every money event returns exact computed `facts`, `matched_rules`, `balance_after`, and a human-readable `explanation` — test the live deployment below in under 10 seconds.

### Option A — Taste the Live API (`curl`, No Setup Required)

**1. Verify service health:**
```bash
curl -s https://csefest.orbitsaas.cloud/health
# Expected: {"status":"ok"}
```

**2. Start a demo night with a natural-English fraud rule (`SESSION_START`):**
```bash
curl -s -X POST https://csefest.orbitsaas.cloud/decide \
  -H "Content-Type: application/json" \
  -d '{"session_id":"JUDGE-TASTE-01","seq":1,"type":"SESSION_START","ts":"2026-12-10T22:00:00+06:00","received_at":"2026-12-10T22:00:00+06:00","config":{"night_start":"2026-12-10T22:00:00+06:00","night_end":"2026-12-11T04:00:00+06:00","hold_capacity_per_hour":5,"gap_timeout_ms":1500,"accounts":[{"account_id":"A-DEMO","customer_id":"C-DEMO","balance":100000}],"rules":{"version":"DEMO-1","default":{"decision":"APPROVE","reason":"NONE"},"rules":[{"id":"R-DEMO-ATO","priority":1,"enabled":true,"text":"If the amount is 50000 or more and the payee is new, decline it as an account takeover, freeze the account, and do not check any further rules."}]}}}'
```

**3. Trigger the live rule (`TRANSFER` of 60,000 Taka to a new payee):**
```bash
curl -s -X POST https://csefest.orbitsaas.cloud/decide \
  -H "Content-Type: application/json" \
  -d '{"session_id":"JUDGE-TASTE-01","seq":2,"type":"TRANSFER","ts":"2026-12-10T22:05:00+06:00","received_at":"2026-12-10T22:05:01+06:00","customer":{"id":"C-DEMO","segment":"SALARIED","age_band":"26-35","account_age_days":365,"last_active_days":1,"avg_monthly_out":30000,"home_geo":"Dhaka"},"account_id":"A-DEMO","amount":60000,"rail":"NPSB","device_id":"D-1","geo":"Dhaka","counterparty":{"account_id":"X-999","bank":"Eastern Bank","name":"Unknown Payee","first_seen":null},"memo":"urgent transfer"}'
```
> **Expected Result:** `decision: "DECLINE"`, `reason_codes: ["ACCOUNT_TAKEOVER"]`, `matched_rules: ["R-DEMO-ATO"]`, `actions: [{"type":"FREEZE","account_id":"A-DEMO"}]`, `balance_after: 100000`, `facts: {"counterparty.is_new": true}`, plus a clear `explanation`. *(Change `JUDGE-TASTE-01` to a fresh ID if re-running — sessions are strictly isolated and idempotent.)*

### Option B — Run the Full Automated E2E Suite Against Live Production

```powershell
# PowerShell
$env:BASE_URL = "https://csefest.orbitsaas.cloud"; npm run e2e
```
```bash
# Bash / macOS / Linux
BASE_URL=https://csefest.orbitsaas.cloud npm run e2e
```

---

## 5. Project Structure

- `src/index.ts` — Edge HTTP router (`GET /health`, `POST /decide`)
- `src/do/NightSessionDO.ts` — Per-session SQLite Durable Object (ordering, O(1) gap skip, concurrency queue, persistence)
- `src/validation.ts` — Full `400` / `409` event schema & account membership validation
- `src/compiler/keywordTable.ts` — Canonical Keyword Table (8 built-in facts, 49 historical features) & compiler prompt
- `src/compiler/groqCompiler.ts` — Groq parallel dual-model compiler with AST/semantic validation, fallback & L1/L2 cache
- `src/engine/facts.ts` — Event path resolver, 8 built-in facts, and all `f.*` rolling features
- `src/engine/evaluator.ts` — Priority/ASCII-ordered rule evaluator with strict JSON typing & `facts` projection
- `src/engine/pipeline.ts` — 7-step Bank Mechanics, holds, hourly Dhaka capacity, freezes, `ANALYST_VERDICT`
- `problem-set/` — Official contest PDFs, `Night_Watch_Night_0.json`, and black-box verification reports
- `test/` — Vitest unit, edge-case & compiler stress tests
- `scripts/e2e-localhost.mjs` — End-to-end Worker verification suite (local or `BASE_URL` live target)

---

## 6. Local Development & Verification

1. Copy `.dev.vars.example` to `.dev.vars` and set your `GROQ_API_KEY`:
   ```bash
   cp .dev.vars.example .dev.vars
   ```
2. Install dependencies & run checks:
   ```bash
   npm install
   npm run typecheck
   npm test
   ```
3. Run locally with Wrangler and execute the E2E suite:
   ```bash
   npm run dev
   # In another terminal:
   npm run e2e
   ```

---

## 7. Deploying via Cloudflare Workers

1. In **Cloudflare Dashboard → Workers & Pages → Create → Import a repository**, select `AdnanShahria/ByteCity-Ruet-Cse-Fest-` (or run `npm run deploy` via Wrangler CLI).
2. Build configuration:
   - **Build command:** `npm install`
   - **Deploy command:** `npx wrangler deploy`
3. Under **Settings → Variables and Secrets**, configure the secret:
   - Name: `GROQ_API_KEY`
   - Value: your Groq API key
4. Verify `GET https://<your-worker-url>/health` returns `{"status":"ok"}`.
