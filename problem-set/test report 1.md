# Night Watch — Black-Box Test Report 1

**Target Service:** `https://csefest.orbitsaas.cloud`  
**Test Date:** 10 December 2026 (BST / UTC+06:00)  
**Specification Reference:** [Night_Watch_Problem_Statement.pdf](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/problem-set/Night_Watch_Problem_Statement.pdf), [Night_Watch_Rule_Language.pdf](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/problem-set/Night_Watch_Rule_Language.pdf), [Night_Watch_Night_0.json](file:///c:/Users/Adnan/Desktop/OrbitSaaS/Byte%20city%20-%20ruet%20cse%20fest/problem-set/Night_Watch_Night_0.json)

---

## 1. Executive Summary

A multi-phase automated black-box test campaign (443+ HTTP checks across Python test harnesses, concurrency bursts, and raw `curl.exe` edge probes) was executed against `https://csefest.orbitsaas.cloud`.

Overall, the deployed solution is **strong on core ledger mechanics, out-of-order sequencing, gap-timeout handling, idempotency, session isolation, validation, and concurrency**, and **passes the official Night 0 (`P-03`) replay 100%**. However, testing uncovered **8 concrete bugs**—mostly in the **English-to-rule compiler** (missing/mis-mapped keywords and edge-case operators), **1 potential DoS/crash vector** on absurdly large `seq` values, and **2 minor behavioral nuances**.

| Test Phase | Scope | Raw Checks Passed | Notes |
|---|---|---:|---|
| **Run 1 (`nw_test.py`)** | Night 0 replay, 59 validation cases, idempotency, OOO, gap timeout, rush/isolation (cold 10-conn pool), ledger, capacity, freeze, rules | **241 / 306** | 43 failures were client-side 10-conn TLS queue saturation triggering legitimate 1.5s gap timeouts; 22 real/info discrepancies |
| **Run 2 (`nw_test2.py`)** | Fixed 128-conn pool rush & isolation, bug isolation, deep rule-engine edges, 22 remaining features, OOO `RULES_UPDATE`, self-transfer | **95 / 137** | 29 failures in cold-TLS 30-burst; 6 test-expectation mismatches in `D05`; **7 confirmed rule-engine/compiler failures** |
| **Pre-warmed 30-Burst (`diag.py`)** | 30 concurrent `MFS_CASHOUT` requests to one session after warming 30 TLS connections | **30 / 30** | All 30 completed in **0.261s–0.374s**, exact ledger balance, `0` spurious `409 STALE_SEQ` |
| **Feature Verification (`verify_feats.py`)** | Clean re-test of `f.card_cnt_5m`, `f.card_max_30m`, `f.dev_fail_30m`, `f.failed_25m`, `f.out_new_sum_90m`, `f.last_out_memo` | **4 / 6 features** | Confirmed `f.dev_fail_30m` miscompiles to `f.failed_logins_30m`; `f.failed_25m` is dropped |
| **CLI / `curl.exe` Probes (D07)** | `HEAD /health`, UTF-8 BOM, missing `Content-Type`, float `100.0`, `seq: -1`, `seq: 9999999999999`, duplicate JSON keys | **8 probes** | `seq: 9999999999999` timed out & caused Cloudflare `HTTP 500 (error code: 1101)` / session hang |

---

## 2. Coverage & Assessment by Contest Dimension (Problem Statement §11)

| Dimension | Weight | Status | Summary of Observed Behavior |
|---|---:|---|---|
| **Facts & features** | 18 | **Needs Fixes** | Built-in facts (`txn.hour`, `txn.geo_is_home`, `txn.amount_pct_of_monthly_avg`, `account.balance`, `counterparty.is_new`, `counterparty.first_seen_days`, `counterparty.confirmed_fraud`) and most `f.*` features work accurately, including >32-bit integers and `avg_monthly_out=0`. **Gaps:** `counterparty.mins_since_beneficiary_add` and `f.failed_25m` failed to compile; `f.dev_fail_30m` miscompiled to `f.failed_logins_30m`; `f.small_card_10m` and `f.out_new_sum_90m` are sensitive to English phrasing. |
| **Rule engine** | 14 | **Needs Fixes** | Priority ordering, ascending code-point tie-breaking, `enabled: false`, `stop` flag, `freeze`, Unicode NFC + case-insensitive `contains_any`, case-sensitive `eq` without trimming, empty `all`/`any`, `not_in` on missing fact, and `not_in` empty list all pass. **Gaps:** `contains_any` with empty string `""` fails on present `""` / `"ok"`; rule `"whether this is a transfer to a payee the customer has never paid before equals the number 1"` compiled as `eq true` instead of `eq 1`. |
| **Concurrency** | 12 | **Pass (with caveat)** | With pre-warmed keep-alive connections (simulating a real HTTP/2 or pooled grader), **30/30** concurrent `MFS_CASHOUT` requests to one account serialized cleanly in `0.26s–0.37s` with zero double-spends (`seq2..seq21` approved to `0`, `seq22..seq31` declined `INSUFFICIENT_FUNDS`). Cold TLS bursts can exceed the 1.5s gap timeout if the client stalls >1.5s. |
| **Out-of-order handling** | 12 | **Pass** | Reorders out-of-order waves (`SIM_SWAP` after `TRANSFER`, 5-event reverse wave, out-of-order `RULES_UPDATE` before `TRANSFER`), waits `~1.5s` (`1.63s–1.74s` observed) for missing `seq`s, returns `409 STALE_SEQ` on late arrivals, and excludes timed-out slots from feature history. **Crash bug:** absurd `seq: 9999999999999` hangs the session / triggers Cloudflare `1101`. |
| **Consequences (Taka)** | 12 | **Follows Rules** | Tracked `saved_reference` on Night 0 (`P-03`) identically. Any rule-compilation miss (`mins_since_beneficiary_add`, `f.failed_25m`, etc.) directly costs Taka marks when those rules fail to fire. |
| **Ledger** | 10 | **Pass** | Available balance, `HOLD` reservation, `ANALYST_VERDICT` (`LEGIT` capture / `FRAUD` release / repeated / future / non-hold no-ops), `INTERNAL` credit timing (immediate on `APPROVE`, deferred until `LEGIT` on `HOLD`, self-transfer `A-1 -> A-1`), `hold_capacity_per_hour` per Dhaka hour (non-refundable on `FRAUD`), and permanent `FREEZE` (allowing `SALARY_CREDIT` / `REMITTANCE_IN`) all passed **100%**. |
| **Idempotency** | 9 | **Pass** | Exact duplicates (including reordered JSON keys / whitespace and 6 concurrent duplicates) return the original stored response even after `RULES_UPDATE` or `SESSION_END`; `SESSION_START` duplicate does not reset state; different payload at same `seq` returns `409 PAYLOAD_MISMATCH`. (Nuance: differing only in `received_at` returns `409 PAYLOAD_MISMATCH`.) |
| **Validation** | 7 | **Pass** | 59/59 invalid-input tests returned exact `400` codes (`MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE`, `UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT`) without consuming the `seq` turn. Unknown extra fields are ignored; `memo: null` and `memo: ""` are accepted. (Nuance: `amount: 100.0` is accepted as integer `100`.) |
| **Isolation** | 6 | **Pass** | 4 parallel sessions running 10 concurrent requests each (**40/40 passed**, `0.17s–1.31s`) showed zero cross-session leakage of balances, freezes, rulesets, or histories. |

---

## 3. Confirmed Bugs & Defects

### BUG-01 [HIGH]: `counterparty.mins_since_beneficiary_add` fails to compile under both table and natural phrasing
- **Dimension:** Facts & features (18 marks), Rule engine (14 marks)
- **Observation:** Across Run 1 (`C12-BuiltinFacts`) and Run 2 (`D03-BugIsolation`), rules referencing `counterparty.mins_since_beneficiary_add` were silently dropped/ignored (`facts: {}` or omitted, rule never matched).
- **Reproduction Phrasings Tested:**
  1. `"If the full minutes since this customer last added this payee as a beneficiary are 30 or less, decline it as a social engineering scam and don't check any further rules."`
  2. `"If Full minutes that had passed, when this event happened, since this customer last added this payee as a beneficiary is 30 or less, decline it as a social engineering scam and don't check any further rules."`
  3. `"If the customer added this payee as a beneficiary 30 minutes ago or less, decline it as a social engineering scam and don't check any further rules."`
- **Actual Response (`seq3` `TRANSFER` 20m after `BENEFICIARY_ADD`):**
  ```json
  {"decision":"APPROVE","reason_codes":["NONE"],"matched_rules":[],"actions":[],"balance_after":95000,"facts":{},"explanation":"APPROVE by default (NONE); facts: none."}
  ```
- **Expected:** `decision: "DECLINE"`, `matched_rules: ["B4"]`, `balance_after: 100000`, `facts: {"counterparty.mins_since_beneficiary_add": 20}`.

---

### BUG-02 [HIGH]: `f.dev_fail_30m` miscompiles to `f.failed_logins_30m`
- **Dimension:** Facts & features (18 marks), Rule engine (14 marks)
- **Observation:** In both `D05` and `verify_feats.py`, a rule asking for failed logins **of the same device** in 30 minutes was compiled to `f.failed_logins_30m` (customer-keyed) instead of `f.dev_fail_30m` (device-keyed).
- **Reproduction (`verify_feats.py`):**
  - Rule `DF30`: `"If the number of earlier failed logins on the same device in the 30 minutes before this event is 1 or more, hold it for the analysts as an account takeover and keep checking the rest."`
  - Event `seq2`: `LOGIN` (`success: false`, `device_id: "D-1"`).
  - Event `seq4`: `CARD_TXN` (has **no `device_id` field**).
- **Actual Response on `seq4 CARD_TXN`:**
  - `DF30` **matched** (`HOLD`), and `facts` returned `"f.failed_logins_30m": 1`.
- **Expected:** `f.dev_fail_30m` should be `null`/missing on `CARD_TXN` (because `CARD_TXN` has no `device_id`), so `DF30` must **not** match on `CARD_TXN`, and on `seq7 TRANSFER` (`device_id: "D-1"`) `facts` must report `"f.dev_fail_30m": 1`, not `"f.failed_logins_30m": 1`.

---

### BUG-03 [HIGH]: `f.failed_25m` is not recognized by the rule compiler
- **Dimension:** Facts & features (18 marks)
- **Observation:** `f.failed_25m` failed to compile under both phrasing styles tested (`"failed to log in 1 or more times in the 25 minutes before this event"` in `D05` and `"number of earlier logins of the same customer whose success equals false in the 25 minutes before this event"` in `verify_feats.py`).
- **Actual:** `f.failed_25m` is absent from `facts` and the rule never matches (`R10` / `F25` skipped). Note that `f.failed_logins_45m` (Night 0) and `f.failed_logins_20m` (`C14`) both worked, suggesting the compiler's `failed_logins_{N}m` handler forgot the separate `f.failed_25m` keyword in the keyword table.

---

### BUG-04 [MEDIUM]: `f.small_card_10m` and `f.out_new_sum_90m` fail on valid Rule Language phrasings
- **Dimension:** Facts & features (18 marks)
- **Observation:**
  - `f.small_card_10m` **failed** on exact keyword-table phrasing (`"the number of earlier card payments of the same card whose amount is at most 100 in the 10 minutes before this event is 2 or more"` — `facts: {}`, rule `F2` did not fire), while it **passed** on `"the card had 2 or more small card payments of 100 Taka or less in the 10 minutes before this one"`.
  - `f.out_new_sum_90m` **failed** on `"total amount of earlier transfers of the same account to payees never paid before in the 90 minutes before this event"`, while it **passed** on `"total amount of earlier transfers of the same account whose payee first_seen is missing or null in the 90 minutes before this event"`.
- **Risk:** Hidden contest rulesets vary wording freely (Rule Language §1.7); brittle pattern matching on `at most 100` vs `100 Taka or less` or `never paid before` vs `first_seen is missing or null` risks missing rules on hidden nights.

---

### BUG-05 [MEDIUM]: Type-mismatch rule for `counterparty.is_new == 1` triggers on long phrasing
- **Dimension:** Rule engine (14 marks)
- **Observation:** Rule Language §1.4 explicitly warns that comparing a boolean fact (`counterparty.is_new`) to `"the number 1"` must evaluate to `false` due to strict JSON typing.
  - `"If whether the payee is new equals the number 1..."` → **PASS** (`APPROVE`, did not match).
  - `"If whether this is a transfer to a payee the customer has never paid before equals the number 1, decline it as mule activity and don't check any further rules."` → **FAIL**: Server returned `DECLINE` (`matched_rules: ["R1"]`) because it compiled the condition as `counterparty.is_new eq true` instead of `eq 1`.

---

### BUG-06 [MEDIUM]: `contains_any` with empty string `""` fails to match present strings
- **Dimension:** Rule engine (14 marks)
- **Observation:** Per Rule Language §1.4, *"contains_any ... an empty-string element matches any present string."*
- **Reproduction (`D04` `RE3` & `seq2`):**
  - Rule: `'If the memo contains any of these, ignoring case: "", hold it for the analysts as a social engineering scam...'`
  - On `TRANSFER` with `memo: "ok"` (`D04` `seq2`) and `memo: ""` (`D04` `RE3 seq3`), the rule did **not** match (`APPROVE` instead of `HOLD`).

---

### BUG-07 [HIGH / AVAILABILITY]: Oversized `seq` (e.g., `9999999999999`) times out, triggers Cloudflare `HTTP 500 (error code: 1101)`, and hangs the session
- **Dimension:** Reliability / Out-of-order handling
- **Reproduction (`curl.exe` & `diag.py`):**
  1. Start a valid session (`seq=1`).
  2. Send a valid `LOGIN` with `"seq": 9999999999999`.
- **Actual:**
  - The request timed out (>10s, exceeding the 8s `/decide` limit).
  - In `task-56`, the immediately following request returned **`HTTP 500` — `error code: 1101`** (Cloudflare Worker unhandled exception / resource limit exceeded).
  - In `diag.py`, a subsequent normal `seq=2` request on the same `session_id` also timed out at 10s, indicating the session's Durable Object / state loop remained blocked or wedged.
- **Likely Cause:** Iterating sequentially `for (let s = nextSeq; s < event.seq; s++)` or allocating a dense array/map of size `seq`.

---

### BUG-08 [LOW / MINOR]: Missing `facts` entries when rules evaluate to `false` via type/missing mismatch or `not`
- **Observation:** In `C09-TypesMissingNot`:
  - Rule `T1` read `counterparty.is_new` (`eq 1`, false due to type mismatch) and `T4` matched (`event.rail neq "RTGS"`).
  - `facts` returned `{}` instead of `{"counterparty.is_new": true}` (or `false` on `seq4`, `seq5`).
  - Also, when a fact's value is `null` (not applicable to the current event type, e.g., `counterparty.is_new` on `BILL_PAY`, or `f.small_card_10m` on `MFS_CASHOUT`), the server omits the key from `facts` in some cases rather than sending `null` (Problem Statement §8.2 says *"with null for a missing value"*, though depending on grader tolerances omission vs `null` may or may not be penalized).

---

## 4. Suite-by-Suite Detailed Findings

### 4.1 Night 0 Replay (`Night_Watch_Night_0.json`, `P-03`) — **7 / 7 PASS**
- Replayed all 7 deliveries including the `[4, 3]` out-of-order wave and `RULES_UPDATE` at `seq=5`.
- Every status, `decision`, `reason_codes`, `matched_rules`, `actions`, `balance_after`, and `facts` value matched `Night_Watch_Night_0.json` byte-for-byte.

### 4.2 Validation (`C01-Validation` & D07 `curl.exe`) — **59 / 59 invalid checks PASS**
- **Malformed JSON (7/7):** `{bad json`, `[]`, `42`, `"hello"`, empty body, `null`, and trailing garbage (`{...}xyz`) all returned `400 {"error":"MALFORMED_JSON"}`.
- **Missing fields (10/10):** Missing or `null` required fields across `TRANSFER`, `CARD_TXN`, `ANALYST_VERDICT`, `LOGIN`, `SIM_SWAP`, `SALARY_CREDIT`, `DEVICE_CHANGE`, `PASSWORD_RESET`, `BENEFICIARY_ADD`, `RULES_UPDATE`, and `SESSION_START` all returned `400 {"error":"MISSING_FIELD"}`.
- **Invalid field types/values (16/16):** `amount` (`0`, `-100`, `100.5`, `"100"`, `true`), `rail` (`"SWIFT"`, `"npsb"`), `ts` (space separator, impossible date `2026-13-45`, epoch integer), malformed `received_at`, `counterparty.first_seen: "yesterday"`, `seq` (`"2"`, `0`, `-1`, `2.5`), `customer` non-object/bad `segment`/bad `age_band`, `entry_mode: "CHIP"`, `verdict: "MAYBE"`, `ref_seq: "abc"`, `success: "yes"` all returned `400 {"error":"INVALID_FIELD"}`.
- **Type/Session/Account errors:** `UNKNOWN_TYPE` (`"WITHDRAWAL"`, `"transfer"`), `UNKNOWN_SESSION`, and `UNKNOWN_ACCOUNT` (both source `account_id` and `INTERNAL` `counterparty.account_id`) all returned exact `400` codes.
- **Turn preservation:** After 50+ rejected `seq=2` requests, the valid `seq=2 TRANSFER` succeeded normally (`balance_after: 99000`).
- **Allowed edge inputs:** `memo: null`, `memo: ""`, unknown extra fields on event/customer, UTF-8 BOM prefix, missing `Content-Type` header, and `amount: 100.0` (numerically integer float) all succeeded with `200`.

### 4.3 Idempotency (`C02-Idempotency`) — **16 / 16 spec checks PASS (1 informational difference)**
- Duplicate `seq=2` after `RULES_UPDATE` returned the original `HOLD` (not the new `DECLINE`).
- Duplicate `seq=1 SESSION_START` returned `ACK` without resetting balances or rules.
- 6 concurrent duplicate `seq=5` requests all returned `balance_after: 37000` with zero double-debit.
- Duplicate `seq=6` with reordered JSON keys and indentation returned the cached `200` response.
- Different payload at an existing `seq` (`seq=1` or `seq=2`) returned `409 {"error":"PAYLOAD_MISMATCH"}`.
- **Informational note:** Sending a duplicate `seq=6` differing **only** in `received_at` returned `409 PAYLOAD_MISMATCH` (hashed full raw canonical payload including `received_at`; spec §6 states duplicates have the same payload, so this is acceptable, though ignoring `received_at` in payload comparison would be even safer).

### 4.4 Out-of-Order & Gap Timeout (`C03`, `C04`, `D06-OOORU`) — **100% PASS**
- `[3, 2]` OOO wave (`TRANSFER` before `SIM_SWAP`): waited for `seq=2`, evaluated `seq=3` with `f.mins_since_sim_swap=10`, declined & froze `A-1`.
- 5-event reverse wave (`9, 8, 7, 6, 5`): all 5 returned exact expected responses in `0.31s–0.40s`.
- OOO `RULES_UPDATE` (`seq=3 TRANSFER` 60ms before `seq=2 RULES_UPDATE`): `seq=3` waited and evaluated under `R-NEW` (`DECLINE`).
- Gap timeout (`C04`): With `seq=2` dropped (`gap_timeout_ms=1500`), `seq=3` waited **`1.74s`** and proceeded without `seq=2`; 4.2s later, late `seq=2` returned `409 STALE_SEQ` and was excluded from `seq=4`'s feature history. Same verified for double gap (`seq=5, 6` both dropped, `seq=7` waited **`1.63s`**).

### 4.5 Concurrency & Isolation (`D01`, `D02`, `diag.py`)
- **Why Run 1 & Run 2 raw 30-bursts showed `409 STALE_SEQ`:** Opening 30 cold HTTPS/TLS connections concurrently from Windows Python caused 8–10 threads to stall in TLS handshake >1.5s, so higher `seq`s genuinely reached the server >1.5s earlier and triggered the legitimate 1.5s gap timeout.
- **Pre-warmed 30-burst (`diag.py`):** All **30 / 30** concurrent `MFS_CASHOUT` requests to one account completed in **`0.261s–0.374s`**, with **`0` `409`s** and exact sequential balances (`95000` down to `0` for `seq=2..21`, then `DECLINE INSUFFICIENT_FUNDS` at `0` for `seq=22..31`).
- **Cross-session isolation (`D01-Rush-ISO0..3`):** 4 concurrent sessions × 10 requests = **40 / 40 PASS** (`0.17s–1.31s`).

### 4.6 Ledger, Hold Capacity & Freeze (`C06`, `C07`, `C08`, `D06-SELF`) — **100% PASS**
- Available balance, `HOLD` reservation, `ANALYST_VERDICT` (`LEGIT` / `FRAUD` / repeated / future `seq=99` / declined `seq` / `SALARY_CREDIT` / `SESSION_START`), `INTERNAL` transfer credits (both cross-account and self-transfer `A-1 -> A-1`), hourly hold capacity in Dhaka time (`23:59:59` exceeded vs `00:00:00` reset, non-refundable on `FRAUD`), and permanent `FREEZE` (preceding `INSUFFICIENT_FUNDS` and persisting across `RULES_UPDATE`, while `REMITTANCE_IN` still credits) all passed **100%**.

### 4.7 Built-in Facts & Feature Coverage Matrix

| Keyword | Tested In | Status | Notes |
|---|---|---|---|
| `account.balance` | `C12`, `C15` | **PASS** | Accurate pre-event available balance (>32-bit `10000000000` OK) |
| `txn.hour` | `C12` | **PASS** | Dhaka clock (`23`, `0`, `1`) |
| `txn.geo_is_home` | `C12` | **PASS** | `true`/`false`, missing on `CARD_TXN` |
| `txn.amount_pct_of_monthly_avg` | `C12`, `C15` | **PASS** | Floor division; handles `avg_monthly_out=0` via `max(1,0)` |
| `counterparty.is_new` | `N0`, `C09`, `D03` | **PARTIAL** | Works for `eq true`; long `"equals the number 1"` phrasing miscompiled as `eq true` |
| `counterparty.first_seen_days` | `C12`, `D06` | **PASS** | Dhaka calendar days (`0`, `7`, `39`) |
| `counterparty.confirmed_fraud` | `C16` | **PASS** | Persists after `FRAUD` verdict even on previously approved transfer |
| `counterparty.mins_since_beneficiary_add` | `C12`, `D03` | **FAIL** | **Not compiled under any tested phrasing** |
| `f.agents_90m` | `C13` | **PASS** | Distinct `agent_id`, current event included |
| `f.bills_20m` | `D05` | **PASS** | Count `1` verified |
| `f.card_cnt_5m` | `D05`, `verify_feats` | **PASS** | `1` on `CARD_TXN`, `null` on `TRANSFER` |
| `f.card_max_30m` | `D05`, `verify_feats` | **PASS** | `1500` on `CARD_TXN`, `null` on `TRANSFER` |
| `f.card_max_120m` | `C13` | **PASS** | Current event included |
| `f.cash_count_60m` | `D05` | **PASS** | Count `1` verified |
| `f.cash_max_45m` | `D05` | **PASS** | `3000` verified |
| `f.cp_senders_30m` | `C14` | **PASS** | Distinct `account_id`, current event included |
| `f.cust_amt_60m` | `D05` | **PASS** | Skips `LOGIN` without `amount`, sums `TRANSFER` (`12000`) |
| `f.dev_big_60m` | `D05` | **PASS** | `1` verified |
| `f.dev_fail_30m` | `D05`, `verify_feats` | **FAIL** | **Miscompiled to `f.failed_logins_30m` (wrong key: customer vs device)** |
| `f.dev_people_60m` | `C14` | **PASS** | Current event excluded (`1`, `2`, `3`) |
| `f.devices_60m` | `D05` | **PASS** | Distinct `device_id` (`2`) |
| `f.failed_25m` | `D05`, `verify_feats` | **FAIL** | **Dropped / not compiled** |
| `f.failed_logins_20m`, `45m` | `N0`, `C14` | **PASS** | Exact counts |
| `f.last_memo` | `C14` | **PASS** | Latest `TRANSFER` memo; `null` when latest had no memo |
| `f.last_out_memo` | `D05`, `verify_feats` | **PASS** | `"urgent cash"` after MFS; `null` when latest transfer had no memo |
| `f.last_reset_method` | `C14` | **PASS** | `"CALL_CENTER"` |
| `f.mins_since_device_change` | `D05` | **PASS** | `12` verified |
| `f.mins_since_fail` | `D05` | **PASS** | `15` verified |
| `f.mins_since_login` | `D05` | **PASS** | `13` verified |
| `f.mins_since_out` | `D05` | **PASS** | `5` verified |
| `f.mins_since_reset` | `C14` | **PASS** | `6`, `16`, `41` |
| `f.mins_since_sim_swap` | `N0`, `C03`, `C11` | **PASS** | `10`, `15`, `40`, `45` |
| `f.new_device` | `D05` | **PASS** | `"D-NEW"` |
| `f.out_cnt_60m` | `D05` | **PASS** | `4` verified |
| `f.out_count_10m` | `N0`, `C04`, `C13` | **PASS** | `0`, `1`, `2`, `3` |
| `f.out_new_sum_90m` | `D05`, `verify_feats` | **PARTIAL** | Works with `"payee first_seen is missing or null"`, missed `"payees never paid before"` |
| `f.out_sum_15m` | `C16` | **PASS** | Includes earlier declined transfers (`1000`, `2000`, `6000`) |
| `f.out_sum_30m_inc` | `C13` | **PASS** | Current event included (`963100`) |
| `f.payers_60m` | `D05` | **PASS** | Current event excluded (`0`, `1`) |
| `f.senders_15m` | `D05` | **PASS** | Current event included (`1`, `2`) |
| `f.senders_to_cp_60m` | `D05` | **PASS** | Current event included (`1`, `2`) |
| `f.small_card_10m` | `C13`, `D03` | **PARTIAL** | Works with `"small card payments of 100 Taka or less"`, missed `"whose amount is at most 100"` |
| `f.tr_max_60m` | `D05` | **PASS** | `12000` verified |

### 4.8 HTTP, Security & Robustness (`C18`, `C19`, D07 `curl.exe`)
- `GET /health`: **20 / 20** HTTP 200 `{"status":"ok"}`; median **`0.492s`**, max **`0.568s`** (well within 90s limit).
- Steady-state `/decide` latency: Run 1 median **`0.136s`** (max `4.202s` during cold burst / gap waits); Run 2 median **`0.316s`** (`SESSION_START`/`RULES_UPDATE` rule compilation: `0.46s–2.60s` even for 22 rules — comfortably under 8s).
- `GET/PUT/DELETE /decide`, `POST /health`, `GET /HEALTH`: `404 {"error":"NOT_FOUND"}`.
- 2 MB payload (`1.30s`), 5000-deep nested array `[[...]]`, invalid UTF-8 bytes (`\xff\xfe\x00`), `__proto__`/`constructor` pollution JSON, and SQL/prompt-injection strings inside `memo`: all safely rejected with `400` or evaluated as plain data without affecting `/health`.
- Duplicate JSON keys (`{"amount":500,"amount":100}`): `200` (last key `100` wins).

---

## 5. Prioritized Fix Recommendations

1. **Fix `counterparty.mins_since_beneficiary_add` compilation (`BUG-01`)** — Ensure the rule compiler maps `"beneficiary"` / `"added this payee as a beneficiary"` / `"minutes ... since ... added ... beneficiary"` reliably to `counterparty.mins_since_beneficiary_add` and tracks `BENEFICIARY_ADD` timestamps per `(customer.id, beneficiary.account_id)`.
2. **Fix `f.dev_fail_30m` and `f.failed_25m` mappings (`BUG-02`, `BUG-03`)** — Distinguish `"failed logins of the same device"` (`f.dev_fail_30m`, keyed by `device_id`) from customer failed logins (`f.failed_logins_{N}m`), and add the `25`-minute `f.failed_25m` keyword explicitly.
3. **Broaden phrasing patterns for `f.small_card_10m`, `f.out_new_sum_90m`, and typed boolean comparisons (`BUG-04`, `BUG-05`)** — Support `"at most 100"` / `"100 Taka or less"` for `f.small_card_10m`, `"payees never paid before"` / `"first_seen is missing or null"` for `f.out_new_sum_90m`, and preserve `"equals the number 1"` as numeric `1` regardless of how long the left-hand fact description is.
4. **Support empty string `""` in `contains_any` (`BUG-06`)** — Remove any truthiness filter (`if (!needle)`) that strips `""` from `contains_any` arrays so `contains_any: [""]` matches every present string (`memo: ""` or `"ok"`) while staying `false` when the fact is missing/`null`.
5. **Guard `seq` gap-filling against huge gaps (`BUG-07`)** — Avoid iterating `nextSeq..event.seq` one integer at a time (or cap/jump directly on gap timeout) so an unusually large `seq` cannot exhaust CPU/memory or trigger Cloudflare `1101`.
6. **Emit explicit `null` for evaluated missing facts (`BUG-08`)** — When a rule in the live ruleset references a fact that is `null`/inapplicable for the current event (or short-circuits via type mismatch), include `"<fact>": null` (or computed value) in `facts` per Problem Statement §8.2.
