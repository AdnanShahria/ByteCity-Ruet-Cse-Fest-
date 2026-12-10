# Night Watch — Implementation Plan (RUET CSE Fest 2K27: BYTE CITY AI Hackathon)

> **Mission 01: Online Preliminary** | **Target:** Real-time Banking Fraud Rule Engine  
> **Build Window:** 10 Dec 2026, 6:00 PM – 10:00 PM BST (Submissions lock at 10:00 PM)  
> **Evaluation Window:** 10 Dec 2026, 10:00 PM – 12 Dec 2026, 10:00 PM BST (48 hours uptime required)

---

## 1. Project Overview & Contest Constraints

### Required Endpoints
1. `GET /health`
   - Returns HTTP `200` with `{"status":"ok"}`.
   - Grader waits up to **90 seconds** for readiness before the first night.
2. `POST /decide`
   - Receives one JSON event (`SESSION_START`, `RULES_UPDATE`, money events, non-money events, `SESSION_END`).
   - Must respond synchronously within **8 seconds** (including any out-of-order hold-back wait).

### Submission Deliverables (Before 10:00 PM BST)
1. **Base URL** of the deployed public HTTPS Cloudflare Worker service.
2. **GitHub Repository** (public or shared with organizer GitHub account).
3. **Explanation Video** (used as tie-breaker).

---

## 2. Locked Technical Stack & Repository Structure

### Technical Stack
- **Language & Runtime:** **TypeScript (V8 Native)** on **Cloudflare Workers**.
- **State, Isolation & Concurrency:** **SQLite-backed Durable Objects** (`NightSessionDO`), routed deterministically per `session_id` via `env.NIGHT_SESSION.getByName(session_id)`.
  - Free-tier friendly: SQLite Durable Objects are supported on the Cloudflare Workers Free Plan (100k DO requests/day, 13,000 GB-s/day, 1 GB SQLite storage per DO).
  - Guarantees per-night isolation, single-writer consistency, and race-free balance/hold updates across burst requests (~30 concurrent requests).
- **LLM Rule Compiler:** **Groq API (Pay-as-you-go)** using **Structured Outputs (`json_schema`)**, parallel per-rule compilation (`Promise.all`), strict AST validation + retry, fallback model, and **SHA-256 rule-text cache** (in-memory + DO SQLite / optional Workers KV `RULE_CACHE`).
- **Frontend:** Not required and not judged.

### Repository Layout (`c:\Users\Adnan\Desktop\OrbitSaaS\Byte city - ruet cse fest`)
```text
.
├── Night_Watch_Problem_Statement.pdf
├── Night_Watch_Rule_Language.pdf
├── Night_Watch_Night_0.json
├── IMPLEMENTATION_PLAN.md
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── wrangler.jsonc                # DO binding NIGHT_SESSION, new_sqlite_classes, observability + traces
├── src/
│   ├── index.ts                  # Worker fetch handler: GET /health, POST /decide validation & DO routing
│   ├── types.ts                  # Shared TypeScript types for events, rules, AST, responses, errors
│   ├── validation.ts             # 400 / 409 error checks (MALFORMED_JSON, MISSING_FIELD, INVALID_FIELD, etc.)
│   ├── do/
│   │   └── NightSessionDO.ts     # SQLite schema, seq ordering buffer, 1500ms gap timer, idempotency, state
│   ├── engine/
│   │   ├── facts.ts              # 8 built-in facts, event.<path> resolver, all f.* historical features
│   │   ├── evaluator.ts          # Priority/id sorting, strict ops, stop flag, severity, facts projection
│   │   └── pipeline.ts           # 7-step Bank Mechanics, ledger, holds, Dhaka hourly capacity, freeze, verdicts
│   └── compiler/
│       ├── keywordTable.ts       # Canonical Keyword Table, allowed windows, enums, operators
│       └── groqCompiler.ts       # Groq Structured Output client, prompt, AST validator, fallback & cache
└── test/
    ├── night0.test.ts            # Exact field-by-field replay of Night_Watch_Night_0.json
    └── edgeCases.test.ts         # Concurrency, OOO/gap timeout, duplicates, 400/409/422, freeze, capacity
```

### `wrangler.jsonc` Key Configuration
- Current `compatibility_date` (e.g., `2026-12-10` or latest supported by installed Wrangler).
- `observability.enabled: true` and `observability.traces.enabled: true`.
- `durable_objects.bindings`: `[{ "name": "NIGHT_SESSION", "class_name": "NightSessionDO" }]`.
- `migrations`: `[{ "tag": "v1", "new_sqlite_classes": ["NightSessionDO"] }]`.
- Secret: `GROQ_API_KEY` set via `wrangler secret put GROQ_API_KEY`.

---

## 3. Core Implementation Modules & Exact Specification Checklist

### A. Validation Matrix (`400` / `409` / `422`)
Each invalid test event has **exactly one** problem. Return HTTP status + `{"error": "<CODE>"}`:

| Status | Code | Trigger Condition | State / `seq` Effect |
| :--- | :--- | :--- | :--- |
| `400` | `MALFORMED_JSON` | Body is not valid JSON or not a JSON object | No state change, does **not** consume `seq` |
| `400` | `MISSING_FIELD` | Required field is absent or `null` (except optional `memo`) | No state change, does **not** consume `seq` |
| `400` | `INVALID_FIELD` | Wrong type, non-integer/non-positive `amount`, unknown `rail`, malformed `YYYY-MM-DDTHH:MM:SS+06:00` timestamp, etc. | No state change, does **not** consume `seq` |
| `400` | `UNKNOWN_TYPE` | `type` is not one of the 15 defined event types | No state change, does **not** consume `seq` |
| `400` | `UNKNOWN_SESSION` | `session_id` has not had a `SESSION_START` yet (and event is not `SESSION_START`) | No state change, does **not** consume `seq` |
| `400` | `UNKNOWN_ACCOUNT` | Money event's `account_id` or `INTERNAL` transfer's `counterparty.account_id` not in `config.accounts` | No state change, does **not** consume `seq` |
| `409` | `PAYLOAD_MISMATCH` | A `seq` already stored/seen arrives with a different payload | Reject, keep original stored response |
| `409` | `STALE_SEQ` | An event arrives after `nextSeq` has already moved past its `seq` without it | Reject |
| `422` | `COMPILATION_FAILED` | Valid `SESSION_START` or `RULES_UPDATE` whose English rules could not be compiled | **Consumes `seq`**, caches `422` for duplicates; on `SESSION_START` night exists with empty rules; on `RULES_UPDATE` previous ruleset stays in force |

---

### B. Concurrency, Ordering & Idempotency (`NightSessionDO`)
- **Never** hold `blockConcurrencyWhile()` across `setTimeout` or external `fetch()` calls (e.g., Groq API).
- **Idempotency first:** If `seq` is already processed, compare canonical payload:
  - Identical payload → return **exact** original status + body (even if rules changed since).
  - Different payload → return `409 PAYLOAD_MISMATCH`.
- **Stale check:** If `seq < nextSeq` and not in processed log → return `409 STALE_SEQ`.
- **Out-of-order buffering & Gap Timeout (`config.gap_timeout_ms` = `1500 ms`):**
  - If `seq === nextSeq`: process immediately (serialized through an in-memory promise chain/mutex per DO), persist to SQLite, advance `nextSeq`, and drain any contiguous buffered `seq`s waking their waiting HTTP requests.
  - If `seq > nextSeq`: park in buffer and await turn with a timer bounded by `gap_timeout_ms` (`1500 ms` from the earliest missing slot wait; well under the `8 s` HTTP timeout).
  - When missing `seq` arrives within the window (stagger inside OOO wave is `<= 100 ms`), cancel timer and process in strict `seq` order.
  - If `gap_timeout_ms` expires without missing `seq`: advance `nextSeq` past the missing slot (marking it skipped/stale so a late arrival at `>= 4 s` gets `409 STALE_SEQ`) and process the waiting buffered events in order.
- **Duplicate in-flight:** If an identical `seq` arrives while the first request is still buffered/compiling, attach to the same in-flight promise so both get the exact same result; if different payload, return `409 PAYLOAD_MISMATCH`.

---

### C. Bank Ledger & 7-Step Decision Pipeline
**Event Categories:**
- **Money-in:** `SALARY_CREDIT`, `REMITTANCE_IN`
- **Money-out:** `TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`
- **Non-money:** `SESSION_START`, `SESSION_END`, `RULES_UPDATE`, `LOGIN`, `DEVICE_CHANGE`, `SIM_SWAP`, `PASSWORD_RESET`, `BENEFICIARY_ADD`, `ANALYST_VERDICT` → return `{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]}`.

**7-Step Pipeline (for valid, new money events in `seq` order):**
1. **Money coming in:** Credit `amount` to `account_id` (even if frozen). Respond `APPROVE`, `reason_codes: ["NONE"]`, `matched_rules: []`, `actions: []`, `balance_after`, `explanation` (no rules evaluated, no `facts` required or `{}`).
2. **Frozen account:** If `account_id` is frozen → `DECLINE`, `reason_codes: ["ACCOUNT_FROZEN"]`, `matched_rules: []`, `actions: []`.
3. **Funds check:** If `available_balance < amount` → `DECLINE`, `reason_codes: ["INSUFFICIENT_FUNDS"]`, `matched_rules: []`, `actions: []`.
4. **Rule engine:** Evaluate all `enabled: true` rules of live ruleset sorted by `priority` ascending, ties by `id` ascending (Unicode code-point order).
   - If a matching rule has `stop: true`, stop evaluating further rules.
   - Multi-rule combination when multiple rules match (confirm exact precedence/order with `Night_Watch_Night_0.json` and spec: decision severity `DECLINE > HOLD > APPROVE`, `matched_rules` in evaluation order, `reason_codes` from matched rules in evaluation order, or `default` if none matched).
5. **Hold capacity:** If decision is `HOLD` and Dhaka-clock hour (`YYYY-MM-DDTHH`) already reached `hold_capacity_per_hour`:
   - Decision becomes `APPROVE`, `reason_codes` becomes `["HOLD_CAPACITY_EXCEEDED"]`, `matched_rules` unchanged.
   - Only **final** `HOLD`s consume hourly capacity; capacity is **never** restored when resolved by `ANALYST_VERDICT`.
6. **Freeze:** If final decision is `DECLINE` and any matched `DECLINE` rule has `freeze: true`:
   - `actions = [{"type":"FREEZE","account_id":<account_id>}]`, and mark account frozen for the rest of the night. Otherwise `actions = []`.
7. **Apply & Store:**
   - `APPROVE` on money-out debits `amount` (and if `rail === "INTERNAL"`, immediately credits `counterparty.account_id`).
   - `HOLD` reserves `amount` (reduces `available_balance`, does **not** credit `INTERNAL` receiver yet).
   - `DECLINE` changes no balance.
   - Set `balance_after`, `facts`, `explanation`, and store full response under `seq`.

**`ANALYST_VERDICT` (`ref_seq`, `verdict`):**
- If `ref_seq` had stored decision `HOLD` and hold is still open:
  - `FRAUD`: release reserved amount back to sender's available balance.
  - `LEGIT`: capture reservation as final debit; if `ref_seq` was an `INTERNAL` transfer, credit receiving `counterparty.account_id`.
- If `verdict === "FRAUD"` and `ref_seq` was a `TRANSFER`: mark `counterparty.confirmed_fraud = true` for `counterparty.account_id` permanently for the rest of the night (regardless of original decision on that transfer).

---

### D. Built-in Facts & Historical Features (`facts` Engine)
- **Strict Rules:**
  - `facts` object on responses that reached the rule engine (Step 4) must include **every** feature and built-in fact read by any **enabled** rule of the live ruleset (`null` if missing). Do **not** include `event.*` fields, disabled rules' facts, or unused features.
  - Unknown keywords not in the Keyword Table resolve to **missing** (`null` / `false` for all ops except `is_missing`). Never invent custom fraud checks.
  - History = every valid, non-duplicate event already processed in this night in `seq` order (regardless of decision). Features see events from **before** `RULES_UPDATE`.
  - Time window `[t - W, t]` includes both endpoints; minutes "since" = whole minutes rounded down (`Math.floor((t_ms - prev_ms) / 60000)`).
  - Use `BigInt` (or careful numeric representation) for numbers exceeding 32-bit integers.

**8 Built-in Facts:**
1. `account.balance` (int, money-out only: available balance just before this event)
2. `txn.hour` (int 0–23, Dhaka clock `+06:00`, money-out only)
3. `txn.geo_is_home` (boolean, `geo === customer.home_geo`, money-out events carrying `geo`)
4. `txn.amount_pct_of_monthly_avg` (int `Math.floor(amount * 100 / Math.max(1, avg_monthly_out))`, money-out only)
5. `counterparty.is_new` (boolean, `first_seen === null`, `TRANSFER` only)
6. `counterparty.first_seen_days` (int, Dhaka calendar days since `first_seen`, missing if `null`, `TRANSFER` only)
7. `counterparty.confirmed_fraud` (boolean, `TRANSFER` only)
8. `counterparty.mins_since_beneficiary_add` (int, full minutes since customer added `beneficiary.account_id === counterparty.account_id`, missing if never, `TRANSFER` only)

**Features (`f.*`) — Current Event Inclusion Split:**
- **6 features that ALSO count the current event (if it qualifies):**
  1. `f.agents_90m` (distinct `event.agent_id` across `MFS_CASHOUT` of same `account_id`, window 90m)
  2. `f.card_max_120m` (max `event.amount` across `CARD_TXN` of same `card_id`, window 120m; missing if none)
  3. `f.cp_senders_30m` (distinct `event.account_id` across `TRANSFER` to same `counterparty.account_id`, window 30m)
  4. `f.out_sum_30m_inc` (sum `event.amount` across `TRANSFER|MFS_CASHOUT|CARD_TXN|BILL_PAY` of same `account_id`, window 30m)
  5. `f.senders_15m` (distinct `event.account_id` across `TRANSFER` to same `counterparty.account_id`, window 15m)
  6. `f.senders_to_cp_60m` (distinct `event.account_id` across `TRANSFER` to same `counterparty.account_id`, window 60m)
- **All other Keyword Table `f.*` features count EARLIER events only**, including parameterized `{N}` families:
  - `f.failed_logins_{N}m` where `N ∈ {20, 30, 45, 60}` (plus `f.failed_25m`)
  - `f.out_count_{N}m` where `N ∈ {10, 15, 20, 25, 30}` (plus `f.out_cnt_60m`)
  - `f.out_sum_{N}m` where `N ∈ {15, 30, 60, 90}`
  - Plus `f.bills_20m`, `f.card_30m`, `f.card_cnt_5m`, `f.card_count_10m`, `f.card_max_30m`, `f.card_txn_15m`, `f.cash_count_60m`, `f.cash_max_45m`, `f.cashouts_10m`, `f.cust_amt_60m`, `f.dev_big_60m`, `f.dev_fail_30m`, `f.dev_people_60m`, `f.devices_60m`, `f.last_memo`, `f.last_out_memo`, `f.last_reset_method`, `f.mins_since_device_change`, `f.mins_since_fail`, `f.mins_since_login`, `f.mins_since_out`, `f.mins_since_reset`, `f.mins_since_sim_swap`, `f.new_device`, `f.out_new_sum_90m`, `f.payers_60m`, `f.small_card_10m`, `f.tr_max_60m`.
- **Operators:** `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `not_in`, `contains_any` (Unicode NFC + lowercase substring), `is_missing`. Strict type checking (booleans ≠ numbers; missing/null/type-mismatch → `false` for everything except `is_missing`).

---

### E. Groq Rule Compiler Design
- **Endpoint:** `https://api.groq.com/openai/v1/chat/completions` using `response_format: { type: "json_schema", json_schema: { strict: true, ... } }`.
- **Caching:** Compute `sha256(rule.text)` and check memory/SQLite cache before calling Groq (rulesets often reword or repeat rules across nights).
- **Parallel Compilation:** Compile all uncached rules in a ruleset concurrently via `Promise.all` (staying well within the 8-second request budget).
- **System Prompt:** Embed the complete Keyword Table (Section 2), exact allowed `{N}` windows, §1.7 speaking conventions (boundary mapping `at least X` → `gte`, `more than X` → `gt`, explicit type markers like `"the number 1"`, `"it is not the case that..."` → `not`, outcome words, freeze, stop), and the `P-03` compiled examples.
- **Strict AST Validator + Retry / Fallback:**
  - Validate compiled AST locally (valid condition tree `all`/`any`/`not`/leaf, valid operator, valid `then.decision`/`then.reason`/`freeze` only on `DECLINE`, explicit `stop` boolean).
  - If validation or primary model fails, retry once with error feedback or switch to fallback Groq model.
  - If compilation still fails, return `422 {"error":"COMPILATION_FAILED"}` and apply §1.8 fallback ruleset behavior.

---

## 4. Step-by-Step Build, Test & Deploy Checklist

| Step | Task | Target Outcome |
| :--- | :--- | :--- |
| **1** | **Project Init** | Initialize `package.json`, `tsconfig.json`, `wrangler.jsonc`, `vitest.config.ts`, `.gitignore`, and `git init`. |
| **2** | **Validation & Worker Shell** | Implement `GET /health`, envelope/schema validation (`400`/`409`), and DO routing in `src/index.ts` & `src/validation.ts`. |
| **3** | **DO Ordering & Ledger** | Implement `NightSessionDO` SQLite tables, `1500ms` OOO buffer, idempotency, 7-step pipeline, holds, Dhaka hourly capacity, freeze, `ANALYST_VERDICT`. |
| **4** | **Facts & Features Engine** | Implement `event.*`, 8 built-in facts, all `f.*` features, strict operators (`contains_any` NFC + lowercase, `BigInt`/safe ints), `facts` projection. |
| **5** | **Groq Rule Compiler** | Implement `groqCompiler.ts` with `json_schema`, SHA-256 cache, AST validator, fallback model, `422` handling. |
| **6** | **Verification Suite** | Replay `Night_Watch_Night_0.json` (100% field-by-field match) + run tests for concurrency bursts, dropped/late `seq`, duplicates, `400`/`409`/`422`, freeze, hold capacity. |
| **7** | **Deploy & Submit** | Set `GROQ_API_KEY` secret (`wrangler secret put`), `wrangler deploy`, live HTTPS smoke test, push to GitHub, record explanation video, submit form before **10:00 PM BST**. |
