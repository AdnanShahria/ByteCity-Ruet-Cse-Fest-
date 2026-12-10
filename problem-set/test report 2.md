# Night Watch — Black-Box & Compiler Verification Report 2

**Primary Target (Updated Local Build):** `http://127.0.0.1:8787`  
**Secondary Target (Un-pushed Live Delta Baseline):** `https://csefest.orbitsaas.cloud`  
**Test Date:** 10 December 2026 (BST / UTC+06:00)  
**Specification Reference:** [Night_Watch_Problem_Statement.pdf](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/problem-set/Night_Watch_Problem_Statement.pdf), [Night_Watch_Rule_Language.pdf](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/problem-set/Night_Watch_Rule_Language.pdf), [Night_Watch_Night_0.json](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/problem-set/Night_Watch_Night_0.json)  
**Previous Baseline:** [test report 1.md](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/problem-set/test%20report%201.md)

---

## 1. Executive Summary & Submission Readiness Verdict

### Verdict: **GO (Ready to Commit, Deploy to Live, Smoke-Test, and Submit)**

The updated local build at `http://127.0.0.1:8787` passed **100% of all automated unit, integration, E2E, and exhaustive black-box checks** with **0 failures** across **309+ verification checks** (plus 150 concurrent rush/isolation HTTP requests):

| Test Phase / Suite | Scope | Result | Latency / Timing |
|---|---|---:|---|
| **TypeScript Check (`npm run typecheck`)** | `tsc --noEmit` across `src/` & `test/` | **PASS (exit 0)** | — |
| **Unit & Compiler Stress (`npm test`)** | [night0.test.ts](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/test/night0.test.ts), [edgeCases.test.ts](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/test/edgeCases.test.ts), [compilerStress.test.ts](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/test/compilerStress.test.ts) | **14 / 14 PASS** | `3.56s` |
| **Repo E2E (`npm run e2e`)** | [e2e-localhost.mjs](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/scripts/e2e-localhost.mjs) (Night 0, 25-burst, gap/conflicts, isolation, BUG-01/06/07) | **PASS (exit 0)** | `< 11s` |
| **Track A Black-Box Core Suite** | Night 0, 91 validation checks, 14 idempotency checks, 23 OOO/gap checks, 36 ledger/verdict/capacity/freeze checks, 150 concurrent requests, 13 HTTP/security probes | **218 / 218 PASS** | `22.39s` total; `/decide` median `10.76 ms` (max `1525.71 ms`); `/health` × 20 median `6.46 ms` |
| **Track B Compiler & Feature Suite** | `BUG-01`–`BUG-08` regressions (42), 5 adversarial regex traps, unknown concepts/windows (4), all 8 built-in facts + all 49 `FEATURE_SPECS` (8 batches), rule semantics (9), 15-rule uncached SLA (3), live vs local delta (6) | **77 / 77 PASS** | 15-rule uncached compile: **`1250.3 ms`** (`SESSION_START`), **`1134.4 ms`** (`RULES_UPDATE`); cached: **`19.6 ms`** |

**Critical Pre-Submission Reminder:**
- The **local build (`http://127.0.0.1:8787`)** is submission-ready, **NOT** the currently live `https://csefest.orbitsaas.cloud`.
- Non-destructive delta probes against `https://csefest.orbitsaas.cloud` confirmed that the live deployment **still has `BUG-01`, `BUG-02`, `BUG-03`, and `BUG-06`** (because you have not pushed/deployed yet).
- Before submitting the form (which locks at **10:00 PM BST** per Problem Statement §4), you must **commit & push** to GitHub, **deploy** to Cloudflare Workers (`npm run deploy`), and verify a quick live smoke test against `https://csefest.orbitsaas.cloud`.

---

## 2. Test Report 1 → Test Report 2 Bug Regression Matrix

Every defect identified in [test report 1.md](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/problem-set/test%20report%201.md) was re-tested on `http://127.0.0.1:8787` across multiple phrasings and boundary conditions:

| ID | Defect Summary | Live (`csefest.orbitsaas.cloud`) | Local (`127.0.0.1:8787`) | Verification Evidence |
|---|---|---|---|---|
| **BUG-01** | `counterparty.mins_since_beneficiary_add` dropped | **FAIL** (`APPROVE`, `facts: {}`) | **FIXED** (`DECLINE`, `20`) | 4 English phrasings, `30m` vs `31m` boundary, never added (`null`), other customer ignored (`null`), `BILL_PAY` (`null`), latest of 2 `BENEFICIARY_ADD` events all passed. |
| **BUG-02** | `f.dev_fail_30m` miscompiled to `f.failed_logins_30m` | **FAIL** (`CARD_TXN` matched `f.failed_logins_30m: 1`) | **FIXED** (`f.dev_fail_30m`) | 3 device-keyed phrasings (`on/of/from the same device`) returned `f.dev_fail_30m: null` (`APPROVE`) on `CARD_TXN`, `1` (`HOLD`) on `D-1`, `0` (`APPROVE`) on `D-2`; customer-keyed rule still compiled to `f.failed_logins_30m`. |
| **BUG-03** | `f.failed_25m` not recognized | **FAIL** (`APPROVE`, `facts: {}`) | **FIXED** (`f.failed_25m`) | Both phrasings compiled to `f.failed_25m`; exact `[t-25m, t]` boundary verified (`25m00s -> 1`, `25m01s -> 0`). |
| **BUG-04** | `f.small_card_10m` & `f.out_new_sum_90m` phrasing brittleness | Untested on live delta | **FIXED** | `f.small_card_10m` passed with `"at most 100"`, `"100 Taka or less"`, and `"no more than 100"` (counted `100`, excluded `101`); `f.out_new_sum_90m` passed with `"first_seen is missing or null"`, `"payees never paid before"`, and `"new payees"` (summed `11000`, excluded existing-payee `20000`). |
| **BUG-05** | Long `counterparty.is_new == 1` compiled as `eq true` | `APPROVE` on delta probe | **FIXED** (`42/42` suite) | Long `"whether this is a transfer to a payee the customer has never paid before equals the number 1"` (and `0`), `amount equals the string "7000"`, `neq 1`, `in [1, "true"]` all evaluated `false`; `not_in [1, "true"]` evaluated `true`. |
| **BUG-06** | `contains_any` with `""` failed on present strings | **FAIL** (`APPROVE`, `matched_rules: []`) | **FIXED** (`HOLD`, `["D-B6"]`) | `contains_any: [""]` matched `memo: "ok"` and `memo: ""`, stayed `false` on `memo: null` and absent `memo`; `"empty list of values"` (`[]`) stayed `false` on `"ok"`. |
| **BUG-07** | Oversized `seq: 9999999999999` caused timeout / CF `1101` / wedged DO | **Not probed on live** (avoid crash) | **FIXED** (`200 ACK` in `1520.83 ms`) | `seq: 9999999999999` skipped gap in O(1) (`1520.83 ms`, `200 ACK`), `seq: 2` returned `409 STALE_SEQ` (`17.36 ms`), and `seq: 10000000000000` returned `200 ACK` immediately (`25.37 ms`). |
| **BUG-08** | Missing `facts` entries on type-mismatch / `null` values | `counterparty.is_new: true, f.card_cnt_5m: null` | **FIXED** | `facts` included facts from skipped rules (after `stop: true`), false rules (including type mismatch), and explicit `null` (`f.card_cnt_5m: null`), while excluding `event.*` fields and `enabled: false` rules. |

---

## 3. Contest Dimension Assessment (Problem Statement §11)

| Dimension | Weight | Status | Verified Coverage on `127.0.0.1:8787` |
|---|---:|---|---|
| **Facts & features** | 18 | **PASS** | All **8 built-in facts** and all **49 feature specs** in [keywordTable.ts](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/src/compiler/keywordTable.ts) verified (covering every `{N}` window variant, exact `[t-W, t]` closed boundaries vs `t-W-1s`, `mins_since` floor rounding `59s->0 / 60s->1 / 119s->1`, `includeCurrent`, `>32-bit` integers `10000000000` / `500000000000`, and `avg_monthly_out=0`). Unknown concepts & undefined windows (`12m`, `40m`) evaluated as missing without hallucination. |
| **Rule engine** | 14 | **PASS** | 5-level nesting, empty `all`/`any`, single-element `not_in: ["BD"]`, outcome-first & two-sentence rules, negative integer thresholds (`-5`), negative priority + ASCII code-point tie-breaking (`R-NEG < R-10 < R-2 < R-A < R-a`), `stop: false` severity (`DECLINE > HOLD > APPROVE`) & `reason_codes` order/dedup/`NONE`-dropping, `freeze` only on matched `DECLINE`, Unicode NFD/NFC Bangla & `café`, exact case-sensitive no-trim `eq`, all published enum phrasings, and `default: HOLD` capacity fallback all passed. |
| **Concurrency** | 12 | **PASS** | 30-request simultaneous `MFS_CASHOUT` rush (no rules) serialized `30/30` cleanly (`0` `409`s, max `131.39 ms`); 30-request rush **with live rolling feature** (`f.out_count_10m >= 5 -> HOLD`, `hold_capacity_per_hour=3`) produced exact `5 APPROVE`, `3 HOLD`, `12 HOLD_CAPACITY_EXCEEDED`, `10 DECLINE INSUFFICIENT_FUNDS` (`0` `409`s, max `104.57 ms`). |
| **Out-of-order handling** | 12 | **PASS** | Night 0 `[4, 3]` wave, 10-event reversed wave (`11..2`, `34.97–43.89 ms`), OOO `RULES_UPDATE` (`seq=3` waited for `seq=2`), single & double consecutive gap timeouts (`~1.52s`), two separate gaps in one session, `409 STALE_SEQ` exclusion from feature history, and oversized `seq=9999999999999` O(1) gap jump all passed. |
| **Consequences (Taka)** | 12 | **PASS** | Night 0 (`P-03`) matched 100%; all rule compiler regressions, adversarial compound-rule traps, and unknown-concept guards passed cleanly so rules fire faithfully without false positives/negatives. |
| **Ledger** | 10 | **PASS** | `SALARY_CREDIT` / `REMITTANCE_IN` (normal & frozen), `HOLD` reservation, `ANALYST_VERDICT` (`LEGIT`/`FRAUD`/no-ops/`confirmed_fraud` on `APPROVED` & `DECLINED` transfers), `INTERNAL` credit timing + self-transfer (`A-1 -> A-1`), hourly `hold_capacity_per_hour` (0, 1, Dhaka `23:59:59 -> 00:00:00` rollover, non-refundable on `FRAUD`), and Step 2 (`ACCOUNT_FROZEN`) -> Step 3 (`INSUFFICIENT_FUNDS`) -> Step 4 (`Rule engine`) ordering all passed. |
| **Idempotency** | 9 | **PASS** | Duplicates after `RULES_UPDATE` and `SESSION_END`, duplicate `SESSION_START`, reordered JSON keys/whitespace, 10 concurrent identical `seq=5` requests, and `409 PAYLOAD_MISMATCH` (including tampered `account_id` returning `409` instead of `400 UNKNOWN_ACCOUNT`) all passed. *(Informational nuance: differing only in `received_at` returns `409 PAYLOAD_MISMATCH`.)* |
| **Validation** | 7 | **PASS** | **91 / 91** checks across all 15 event types (`MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE`, `UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT`), turn preservation after `400`s, plus all 8 allowed edge inputs (`memo: null`/`""`/absent, extra fields, UTF-8 BOM, missing `Content-Type`, `amount: 100.0`, duplicate JSON keys). |
| **Isolation** | 6 | **PASS** | **6 parallel sessions × 15 concurrent requests (90 concurrent requests)** sharing identical `account_id`, `customer.id`, `device_id`, and `counterparty.account_id` returned `90/90` exact responses in `<= 369.19 ms` with `0` cross-session leakage. |

---

## 4. Deep Compiler Stress, Adversarial Traps & SLA Verification

### 4.1 Adversarial Regex-Guard False-Positive Traps (`S2-AdversarialTraps` — 5 / 5 PASS)
In [groqCompiler.ts](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/src/compiler/groqCompiler.ts#L228-L314), `validateSemanticsAgainstText` uses regex safety nets for `f.small_card_10m`, `f.out_new_sum_90m`, `f.failed_25m`, `f.payers_60m`, and `counterparty.mins_since_beneficiary_add`. We tested 5 compound rules specifically crafted to contain those trigger words without meaning those features:

1. **Trap 1 (`f.card_count_10m` + `event.amount >= 100` vs `f.small_card_10m`):** Returned `HOLD`, `facts: {"f.card_count_10m": 2}` (no `f.small_card_10m`).
2. **Trap 2 (`f.out_sum_90m` + `counterparty.is_new` vs `f.out_new_sum_90m`):** Returned `DECLINE`, `facts: {"f.out_sum_90m": 15000, "counterparty.is_new": true}` (no `f.out_new_sum_90m`).
3. **Trap 3 (`f.out_count_25m` + `f.mins_since_fail` vs `f.failed_25m`):** Returned `HOLD`, `facts: {"f.out_count_25m": 1, "f.mins_since_fail": 40}` (no `f.failed_25m`).
4. **Trap 4 (`f.senders_to_cp_60m` + `f.out_count_10m` with "does not count" vs `f.payers_60m`):** Returned `HOLD`, `facts: {"f.senders_to_cp_60m": 2, "f.out_count_10m": 1}` (no `f.payers_60m`).
5. **Trap 5 (`memo` containing `"beneficiary"` + `f.mins_since_sim_swap` vs `counterparty.mins_since_beneficiary_add`):** Returned `HOLD`, `facts: {"f.mins_since_sim_swap": 10}` (no `counterparty.mins_since_beneficiary_add`).

### 4.2 Unknown Concepts & Undefined Windows (`S3-UnknownAndUndefined` — 4 / 4 PASS)
- `"customer's risk score is 80 or more"` → `APPROVE` (`false`, `facts: {}`).
- `"it is not the case that the customer's risk score is 80 or more"` → `HOLD` (`true`, `facts: {}`).
- `"customer's risk score is missing or null"` → `HOLD` (`true`, `facts: {}`).
- Undefined windows (`12 minutes` outgoing payments, `40 minutes` failed logins) → `APPROVE` (`false`, `facts: {}`; not mis-mapped to `10m`/`15m` or `30m`/`45m`).

### 4.3 Large Uncached Ruleset Compilation Latency (`S6-LatencySLA` — 3 / 3 PASS vs 8,000 ms Limit)
- **15-rule brand-new uncached `SESSION_START`:** **`1,250.3 ms`** (`200 ACK`)
- **15-rule brand-new uncached `RULES_UPDATE`:** **`1,134.4 ms`** (`200 ACK`)
- **15-rule cached repeat `SESSION_START`:** **`19.6 ms`** (`200 ACK`)

### 4.4 Full Keyword Table Coverage (`S4-KeywordCoverage` — 8 / 8 Batches PASS)
All **8 built-in facts** and all **49 feature keywords** in [keywordTable.ts](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/src/compiler/keywordTable.ts) compiled and computed exact expected values:
- **Built-in facts (8/8):** `account.balance` (`10000000000`), `txn.hour` (`22`), `txn.geo_is_home` (`false`), `txn.amount_pct_of_monthly_avg` (`500000000000` with `avg_monthly_out=0`), `counterparty.is_new` (`false`), `counterparty.first_seen_days` (`9`), `counterparty.confirmed_fraud` (`true`), `counterparty.mins_since_beneficiary_add` (`3`).
- **Card / Bill / Cash features (12/12):** `f.agents_90m` (`1` on `CARD_TXN`, `2` on `MFS_CASHOUT` includeCurrent), `f.bills_20m` (`1`), `f.card_30m` (`2`), `f.card_cnt_5m` (`2`), `f.card_count_10m` (`2`), `f.card_txn_15m` (`2`), `f.card_max_30m` (`600`), `f.card_max_120m` (`5000`), `f.small_card_10m` (`1`), `f.cash_count_60m` (`1`), `f.cash_max_45m` (`3500`), `f.cashouts_10m` (`1`).
- **Counterparty / Device / Login features (14/14):** `f.cp_senders_30m` (`2`), `f.senders_15m` (`2`), `f.senders_to_cp_60m` (`2`), `f.payers_60m` (`1`), `f.cust_amt_60m` (`6000`), `f.dev_big_60m` (`1`), `f.dev_fail_30m` (`1`), `f.dev_people_60m` (`2`), `f.devices_60m` (`2`), `f.failed_25m` (`1`), `f.failed_logins_20m` (`1`), `f.failed_logins_30m` (`1`), `f.failed_logins_45m` (`1`), `f.failed_logins_60m` (`1`).
- **Latest / `mins_since_*` features (10/10):** `f.last_memo` (`"urgent transfer"`), `f.last_out_memo` (`"cash out"`), `f.last_reset_method` (`"CALL_CENTER"`), `f.new_device` (`"D-NEW"`), `f.mins_since_device_change` (`9`), `f.mins_since_fail` (`8`), `f.mins_since_login` (`7`), `f.mins_since_out` (`3`), `f.mins_since_reset` (`6`), `f.mins_since_sim_swap` (`5`).
- **Outgoing count/sum/max & window boundaries (13/13):** `f.out_cnt_60m`, `f.out_count_{10,15,20,25,30}m`, `f.out_new_sum_90m`, `f.out_sum_30m_inc`, `f.out_sum_{15,30,60,90}m`, `f.tr_max_60m` — verified inclusive `[t-W, t]` at `10m00s` vs exclusion at `10m01s`, and floor rounding `59s -> 0m`, `60s -> 1m`, `119s -> 1m`.

---

## 5. HTTP, Security & Robustness (`S7-HTTP-Security` — 13 / 13 PASS)

- **`GET /health` × 20:** `20/20` `HTTP 200 {"status":"ok"}` (`min: 5.80 ms`, `median: 6.46 ms`, `p95: 10.82 ms`, `max: 10.82 ms`).
- **Wrong methods/paths:** `POST /health`, `GET/PUT/DELETE /decide`, `GET /HEALTH`, `GET /` all returned `404 {"error":"NOT_FOUND"}` (`HEAD /health` returned `404`).
- **Stress & security inputs:** 2 MB memo payload (`200 APPROVE` in `74.68 ms`), 2000-deep nested array (`400 MALFORMED_JSON`), `__proto__`/`constructor` keys (`200 APPROVE`, no prototype pollution), and prompt injection inside `memo` (`200 DECLINE R-DEC-1K`).

---

## 6. Pre-Submission Checklist

1. **Commit & Push to GitHub:** Stage and push your local changes so the submitted GitHub repository matches your deployed code.
2. **Deploy to Cloudflare Workers (`npm run deploy`):** Deploy the updated Worker + `NightSessionDO` to `https://csefest.orbitsaas.cloud`.
3. **Verify Production Secrets & Smoke Test:** Confirm `GROQ_API_KEY` is configured on the deployed Worker (not only in `.dev.vars`), then run:
   ```powershell
   $env:BASE_URL = "https://csefest.orbitsaas.cloud"; npm run e2e
   ```
   Confirm `BUG-01`, `BUG-06`, and `BUG-07` (`seq=9999999999999`) all pass on the live URL before submitting.
4. **Record Explanation Video & Submit Before 10:00 PM BST:** Briefly cover the Cloudflare Workers + SQLite Durable Objects per-session architecture, OOO buffering + O(1) gap skip (`seq` ordering), Groq `openai/gpt-oss-20b` + `openai/gpt-oss-120b` L1/L2 cached rule compiler with semantic validation, and deterministic rule/ledger evaluation.
