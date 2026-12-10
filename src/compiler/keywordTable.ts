import type { Decision, EventEnvelope, EventType, Operator, RuleReason } from "../types";

export const BUILTIN_FACT_NAMES = new Set<string>([
  "account.balance",
  "txn.hour",
  "txn.geo_is_home",
  "txn.amount_pct_of_monthly_avg",
  "counterparty.is_new",
  "counterparty.first_seen_days",
  "counterparty.confirmed_fraud",
  "counterparty.mins_since_beneficiary_add",
]);

export type FeatureKey =
  | "account_id"
  | "customer.id"
  | "card_id"
  | "device_id"
  | "counterparty.account_id";

export type FeatureAgg = "count" | "sum" | "max" | "distinct" | "mins_since" | "latest";

export interface FeatureSpec {
  name: string;
  eventTypes: readonly EventType[];
  key: FeatureKey;
  windowMin: number | null;
  includeCurrent: boolean;
  agg: FeatureAgg;
  field?: string;
  defaultValue: number | null;
  filter?: (ev: EventEnvelope) => boolean;
}

const OUTGOING_TYPES: readonly EventType[] = [
  "TRANSFER",
  "MFS_CASHOUT",
  "CARD_TXN",
  "BILL_PAY",
];

function buildFeatureSpecs(): Record<string, FeatureSpec> {
  const specs: FeatureSpec[] = [
    {
      name: "f.agents_90m",
      eventTypes: ["MFS_CASHOUT"],
      key: "account_id",
      windowMin: 90,
      includeCurrent: true,
      agg: "distinct",
      field: "agent_id",
      defaultValue: 0,
    },
    {
      name: "f.bills_20m",
      eventTypes: ["BILL_PAY"],
      key: "account_id",
      windowMin: 20,
      includeCurrent: false,
      agg: "count",
      defaultValue: 0,
    },
    {
      name: "f.card_30m",
      eventTypes: ["CARD_TXN"],
      key: "card_id",
      windowMin: 30,
      includeCurrent: false,
      agg: "count",
      defaultValue: 0,
    },
    {
      name: "f.card_cnt_5m",
      eventTypes: ["CARD_TXN"],
      key: "card_id",
      windowMin: 5,
      includeCurrent: false,
      agg: "count",
      defaultValue: 0,
    },
    {
      name: "f.card_count_10m",
      eventTypes: ["CARD_TXN"],
      key: "card_id",
      windowMin: 10,
      includeCurrent: false,
      agg: "count",
      defaultValue: 0,
    },
    {
      name: "f.card_max_120m",
      eventTypes: ["CARD_TXN"],
      key: "card_id",
      windowMin: 120,
      includeCurrent: true,
      agg: "max",
      field: "amount",
      defaultValue: null,
    },
    {
      name: "f.card_max_30m",
      eventTypes: ["CARD_TXN"],
      key: "card_id",
      windowMin: 30,
      includeCurrent: false,
      agg: "max",
      field: "amount",
      defaultValue: null,
    },
    {
      name: "f.card_txn_15m",
      eventTypes: ["CARD_TXN"],
      key: "card_id",
      windowMin: 15,
      includeCurrent: false,
      agg: "count",
      defaultValue: 0,
    },
    {
      name: "f.cash_count_60m",
      eventTypes: ["MFS_CASHOUT"],
      key: "customer.id",
      windowMin: 60,
      includeCurrent: false,
      agg: "count",
      defaultValue: 0,
    },
    {
      name: "f.cash_max_45m",
      eventTypes: ["MFS_CASHOUT"],
      key: "account_id",
      windowMin: 45,
      includeCurrent: false,
      agg: "max",
      field: "amount",
      defaultValue: null,
    },
    {
      name: "f.cashouts_10m",
      eventTypes: ["MFS_CASHOUT"],
      key: "account_id",
      windowMin: 10,
      includeCurrent: false,
      agg: "count",
      defaultValue: 0,
    },
    {
      name: "f.cp_senders_30m",
      eventTypes: ["TRANSFER"],
      key: "counterparty.account_id",
      windowMin: 30,
      includeCurrent: true,
      agg: "distinct",
      field: "account_id",
      defaultValue: 0,
    },
    {
      name: "f.cust_amt_60m",
      eventTypes: ["TRANSFER", "LOGIN"],
      key: "customer.id",
      windowMin: 60,
      includeCurrent: false,
      agg: "sum",
      field: "amount",
      defaultValue: 0,
    },
    {
      name: "f.dev_big_60m",
      eventTypes: ["TRANSFER", "MFS_CASHOUT"],
      key: "device_id",
      windowMin: 60,
      includeCurrent: false,
      agg: "count",
      defaultValue: 0,
      filter: (ev) => typeof ev["amount"] === "number" && ev["amount"] >= 10000,
    },
    {
      name: "f.dev_fail_30m",
      eventTypes: ["LOGIN"],
      key: "device_id",
      windowMin: 30,
      includeCurrent: false,
      agg: "count",
      defaultValue: 0,
      filter: (ev) => ev["success"] === false,
    },
    {
      name: "f.dev_people_60m",
      eventTypes: ["LOGIN", "TRANSFER"],
      key: "device_id",
      windowMin: 60,
      includeCurrent: false,
      agg: "distinct",
      field: "customer.id",
      defaultValue: 0,
    },
    {
      name: "f.devices_60m",
      eventTypes: ["LOGIN"],
      key: "customer.id",
      windowMin: 60,
      includeCurrent: false,
      agg: "distinct",
      field: "device_id",
      defaultValue: 0,
    },
    {
      name: "f.failed_25m",
      eventTypes: ["LOGIN"],
      key: "customer.id",
      windowMin: 25,
      includeCurrent: false,
      agg: "count",
      defaultValue: 0,
      filter: (ev) => ev["success"] === false,
    },
    ...[20, 30, 45, 60].map(
      (n): FeatureSpec => ({
        name: `f.failed_logins_${n}m`,
        eventTypes: ["LOGIN"],
        key: "customer.id",
        windowMin: n,
        includeCurrent: false,
        agg: "count",
        defaultValue: 0,
        filter: (ev) => ev["success"] === false,
      })
    ),
    {
      name: "f.last_memo",
      eventTypes: ["TRANSFER"],
      key: "account_id",
      windowMin: null,
      includeCurrent: false,
      agg: "latest",
      field: "memo",
      defaultValue: null,
    },
    {
      name: "f.last_out_memo",
      eventTypes: ["TRANSFER", "MFS_CASHOUT"],
      key: "account_id",
      windowMin: null,
      includeCurrent: false,
      agg: "latest",
      field: "memo",
      defaultValue: null,
    },
    {
      name: "f.last_reset_method",
      eventTypes: ["PASSWORD_RESET"],
      key: "customer.id",
      windowMin: null,
      includeCurrent: false,
      agg: "latest",
      field: "method",
      defaultValue: null,
    },
    {
      name: "f.mins_since_device_change",
      eventTypes: ["DEVICE_CHANGE"],
      key: "customer.id",
      windowMin: null,
      includeCurrent: false,
      agg: "mins_since",
      defaultValue: null,
    },
    {
      name: "f.mins_since_fail",
      eventTypes: ["LOGIN"],
      key: "customer.id",
      windowMin: null,
      includeCurrent: false,
      agg: "mins_since",
      defaultValue: null,
      filter: (ev) => ev["success"] === false,
    },
    {
      name: "f.mins_since_login",
      eventTypes: ["LOGIN"],
      key: "customer.id",
      windowMin: null,
      includeCurrent: false,
      agg: "mins_since",
      defaultValue: null,
      filter: (ev) => ev["success"] === true,
    },
    {
      name: "f.mins_since_out",
      eventTypes: OUTGOING_TYPES,
      key: "account_id",
      windowMin: null,
      includeCurrent: false,
      agg: "mins_since",
      defaultValue: null,
    },
    {
      name: "f.mins_since_reset",
      eventTypes: ["PASSWORD_RESET"],
      key: "customer.id",
      windowMin: null,
      includeCurrent: false,
      agg: "mins_since",
      defaultValue: null,
    },
    {
      name: "f.mins_since_sim_swap",
      eventTypes: ["SIM_SWAP"],
      key: "customer.id",
      windowMin: null,
      includeCurrent: false,
      agg: "mins_since",
      defaultValue: null,
    },
    {
      name: "f.new_device",
      eventTypes: ["DEVICE_CHANGE"],
      key: "customer.id",
      windowMin: null,
      includeCurrent: false,
      agg: "latest",
      field: "new_device_id",
      defaultValue: null,
    },
    {
      name: "f.out_cnt_60m",
      eventTypes: OUTGOING_TYPES,
      key: "account_id",
      windowMin: 60,
      includeCurrent: false,
      agg: "count",
      defaultValue: 0,
    },
    ...[10, 15, 20, 25, 30].map(
      (n): FeatureSpec => ({
        name: `f.out_count_${n}m`,
        eventTypes: OUTGOING_TYPES,
        key: "account_id",
        windowMin: n,
        includeCurrent: false,
        agg: "count",
        defaultValue: 0,
      })
    ),
    {
      name: "f.out_new_sum_90m",
      eventTypes: ["TRANSFER"],
      key: "account_id",
      windowMin: 90,
      includeCurrent: false,
      agg: "sum",
      field: "amount",
      defaultValue: 0,
      filter: (ev) => {
        const cp = ev["counterparty"] as Record<string, unknown> | undefined;
        return !cp || cp["first_seen"] === null || cp["first_seen"] === undefined;
      },
    },
    {
      name: "f.out_sum_30m_inc",
      eventTypes: OUTGOING_TYPES,
      key: "account_id",
      windowMin: 30,
      includeCurrent: true,
      agg: "sum",
      field: "amount",
      defaultValue: 0,
    },
    ...[15, 30, 60, 90].map(
      (n): FeatureSpec => ({
        name: `f.out_sum_${n}m`,
        eventTypes: OUTGOING_TYPES,
        key: "account_id",
        windowMin: n,
        includeCurrent: false,
        agg: "sum",
        field: "amount",
        defaultValue: 0,
      })
    ),
    {
      name: "f.payers_60m",
      eventTypes: ["TRANSFER"],
      key: "counterparty.account_id",
      windowMin: 60,
      includeCurrent: false,
      agg: "distinct",
      field: "account_id",
      defaultValue: 0,
    },
    {
      name: "f.senders_15m",
      eventTypes: ["TRANSFER"],
      key: "counterparty.account_id",
      windowMin: 15,
      includeCurrent: true,
      agg: "distinct",
      field: "account_id",
      defaultValue: 0,
    },
    {
      name: "f.senders_to_cp_60m",
      eventTypes: ["TRANSFER"],
      key: "counterparty.account_id",
      windowMin: 60,
      includeCurrent: true,
      agg: "distinct",
      field: "account_id",
      defaultValue: 0,
    },
    {
      name: "f.small_card_10m",
      eventTypes: ["CARD_TXN"],
      key: "card_id",
      windowMin: 10,
      includeCurrent: false,
      agg: "count",
      defaultValue: 0,
      filter: (ev) => typeof ev["amount"] === "number" && ev["amount"] <= 100,
    },
    {
      name: "f.tr_max_60m",
      eventTypes: ["TRANSFER"],
      key: "account_id",
      windowMin: 60,
      includeCurrent: false,
      agg: "max",
      field: "amount",
      defaultValue: null,
    },
  ];

  const map: Record<string, FeatureSpec> = {};
  for (const s of specs) {
    map[s.name] = s;
  }
  return map;
}

export const FEATURE_SPECS: Record<string, FeatureSpec> = buildFeatureSpecs();

export const VALID_OPERATORS = new Set<Operator>([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "not_in",
  "contains_any",
  "is_missing",
]);

export const VALID_DECISIONS = new Set<Decision>(["APPROVE", "HOLD", "DECLINE"]);

export const VALID_REASONS = new Set<RuleReason>([
  "ACCOUNT_TAKEOVER",
  "MULE_ACTIVITY",
  "SOCIAL_ENGINEERING_SCAM",
  "CARD_TESTING",
  "DORMANT_REACTIVATION",
  "NONE",
]);

export const KEYWORD_TABLE_PROMPT = `
You are an exact rule compiler for Night Watch, a banking fraud rule engine.
Convert ONE English rule text into its EXACT compiled JSON rule object:
{
  "when": <condition>,
  "then": { "decision": "APPROVE" | "HOLD" | "DECLINE", "reason": <reason>, "freeze": <boolean> },
  "stop": <boolean>
}

CRITICAL COMPILER RULES:
1. Condition grammar:
   - Leaf: {"fact": "<keyword>", "op": "<op>", "value": <val>}
   - Group: {"all": [...]} | {"any": [...]} | {"not": <condition>}
   - Maximum nesting depth is 5.
   - Empty group phrases: "all of an empty list of conditions are met, which is always true" => {"all":[]}; "any of an empty list of conditions..." => {"any":[]}.
   - "it is not the case that <group>" => {"not": <group>}.
2. Operators ("op") and exact §1.7 phrasing:
   - "eq": equals / is (for single value; NEVER use "in" unless phrased as "is one of" or a list)
   - "neq": "is not equal to", "is something other than" (NOT "it is not the case that..." which is {"not": ...}, and NOT "is none of these" which is "not_in")
   - "gt": "more than X"
   - "gte": "X or more", "at least X"
   - "lt": "less than X"
   - "lte": "X or less", "no more than X"
   - "in": "is one of: ..." (for "one of an empty list of values, which is never true" => "op": "in", "value": [])
   - "not_in": "is none of: ...", "is none of these: ..." — ALSO for a single element! e.g. "is none of these: \"BD\"" => {"op":"not_in","value":["BD"]}; for "none of an empty list of values" => {"op":"not_in","value":[]}
   - "contains_any": "contains any of these, ignoring case: ..." (array of strings, exact case/spacing/Bangla kept). IMPORTANT: if the text says 'contains any of these, ignoring case: ""' (an empty quoted string), you MUST emit "value": [""] (an array with one empty string element ""), NEVER "value": []! ONLY emit "value": [] when the text literally says "an empty list".
   - "is_missing": "is missing or null" (set "value": null)
3. Strict Types & Numbers:
   - Booleans are true/false, numbers are integers (may exceed 32-bit, or be negative like -5), strings in quotes.
   - If the text explicitly specifies a mismatched type (e.g. "equals the number 1", "equals the number 0", or "equals the string \\"7000\\""), even on long boolean descriptions like "whether this is a transfer to a payee the customer has never paid before equals the number 1", you MUST preserve that exact JSON literal type (integer 1 or 0, NEVER boolean true/false; or string "7000", NEVER integer 7000).
   - Published enum phrases map to exact enum strings:
     * segment: "elderly customers" -> "ELDERLY", "students" -> "STUDENT", "salaried" -> "SALARIED", "business" -> "BUSINESS", "expat family" -> "EXPAT_FAMILY", "general" -> "GENERAL"
     * age_band: "aged 18 to 25" -> "18-25", "aged 26 to 35" -> "26-35", "aged 36 to 45" -> "36-45", "aged 46 to 59" -> "46-59", "aged 60 or more" -> "60+"
     * rail: "sent by RTGS" / "RTGS" -> "RTGS", "NPSB" -> "NPSB", "BEFTN" -> "BEFTN", "internal" -> "INTERNAL"
     * entry_mode: "online" -> "ONLINE", "point of sale" / "POS" -> "POS"
     * verdict: "fraud" -> "FRAUD", "legit" -> "LEGIT"
4. Outcome & Stop:
   - decision: "APPROVE" ("approve it"), "HOLD" ("hold it"), "DECLINE" ("decline it").
   - reason: "ACCOUNT_TAKEOVER" ("account takeover"), "MULE_ACTIVITY" ("mule activity"), "SOCIAL_ENGINEERING_SCAM" ("social engineering scam"), "CARD_TESTING" ("card testing"), "DORMANT_REACTIVATION" ("dormant reactivation"), "NONE" ("with no fraud reason").
   - freeze: true ONLY if decision is "DECLINE" AND text says "and freeze the account"; otherwise false.
   - stop: true ("don't check any further rules"), false ("keep checking the rest").
5. Unknown / Undefined Concepts:
   - ONLY use keywords from the Keyword Table below.
   - If a rule mentions a concept, risk score, or time window NOT in the table (e.g. "outgoing payments in the 12 minutes before this one" when only 10,15,20,25,30,60 exist, or "risk score"), DO NOT substitute a nearby window! Emit "fact": "unknown.<descriptive_snake_case>" so the engine treats it as missing.

=== KEYWORD TABLE ===
Event Types (used as value for "event.type"):
- LOGIN ("login")
- DEVICE_CHANGE ("device change")
- SIM_SWAP ("SIM swap")
- PASSWORD_RESET ("password reset")
- BENEFICIARY_ADD ("beneficiary add")
- TRANSFER ("transfer")
- MFS_CASHOUT ("MFS cash-out")
- CARD_TXN ("card payment")
- BILL_PAY ("bill payment")
- SALARY_CREDIT ("salary credit")
- REMITTANCE_IN ("incoming remittance")
- ANALYST_VERDICT ("analyst verdict")

Event Fields ("event.<path>"):
- event.type, event.amount, event.account_id
- event.customer.id
- event.customer.segment: STUDENT | SALARIED | BUSINESS | ELDERLY ("elderly customers") | EXPAT_FAMILY | GENERAL
- event.customer.age_band: "18-25" | "26-35" | "36-45" | "46-59" | "60+" ("aged 60 or more")
- event.customer.account_age_days, event.customer.last_active_days, event.customer.avg_monthly_out, event.customer.home_geo
- event.geo, event.device_id
- event.rail: NPSB | BEFTN | RTGS | INTERNAL
- event.memo
- event.counterparty.account_id, event.counterparty.bank, event.counterparty.name, event.counterparty.first_seen
- event.agent_id, event.card_id, event.merchant.id, event.merchant.category, event.merchant.country
- event.entry_mode: ONLINE | POS
- event.biller_category, event.source, event.source_country, event.success
- event.old_device_id, event.new_device_id, event.method
- event.beneficiary.account_id, event.beneficiary.bank, event.beneficiary.name
- event.ref_seq, event.verdict: FRAUD | LEGIT

Built-in Facts (8 total):
- account.balance: available balance of account_id just before this event
- txn.hour: Dhaka hour (0-23) when event happened
- txn.geo_is_home: whether event geo equals customer.home_geo (boolean)
- txn.amount_pct_of_monthly_avg: floor(amount * 100 / max(1, avg_monthly_out))
- counterparty.is_new: whether payee has never been paid before (first_seen is null) (boolean)
- counterparty.first_seen_days: calendar days in Dhaka since customer first paid this payee
- counterparty.confirmed_fraud: whether analysts confirmed this payee as a fraudster (boolean)
- counterparty.mins_since_beneficiary_add: full minutes since customer last added this payee as a beneficiary

Features (f.* - EXACT names and windows only):
- f.agents_90m: distinct event.agent_id among earlier + current MFS_CASHOUT of same account_id in 90m
- f.bills_20m: count of earlier BILL_PAY of same account_id in 20m
- f.card_30m: count of earlier CARD_TXN of same card_id in 30m
- f.card_cnt_5m: count of earlier CARD_TXN of same card_id in 5m
- f.card_count_10m: count of earlier CARD_TXN of same card_id in 10m
- f.card_max_120m: largest event.amount among earlier + current CARD_TXN of same card_id in 120m
- f.card_max_30m: largest event.amount among earlier CARD_TXN of same card_id in 30m
- f.card_txn_15m: count of earlier CARD_TXN of same card_id in 15m
- f.cash_count_60m: count of earlier MFS_CASHOUT of same customer.id in 60m
- f.cash_max_45m: largest event.amount among earlier MFS_CASHOUT of same account_id in 45m
- f.cashouts_10m: count of earlier MFS_CASHOUT of same account_id in 10m
- f.cp_senders_30m: distinct event.account_id among earlier + current TRANSFER of same counterparty.account_id in 30m
- f.cust_amt_60m: sum of event.amount over earlier TRANSFER or LOGIN of same customer.id in 60m
- f.dev_big_60m: count of earlier TRANSFER or MFS_CASHOUT of same device_id with amount >= 10000 in 60m
- f.dev_fail_30m: count of earlier failed LOGIN of same device_id in 30m
- f.dev_people_60m: distinct event.customer.id among earlier LOGIN or TRANSFER of same device_id in 60m
- f.devices_60m: distinct event.device_id among earlier LOGIN of same customer.id in 60m
- f.failed_25m: count of earlier failed LOGIN of same customer.id in 25m
- f.failed_logins_20m, f.failed_logins_30m, f.failed_logins_45m, f.failed_logins_60m: count of earlier failed LOGIN of same customer.id in N minutes (ONLY N=20,30,45,60)
- f.last_memo: event.memo of latest earlier TRANSFER of same account_id
- f.last_out_memo: event.memo of latest earlier TRANSFER or MFS_CASHOUT of same account_id
- f.last_reset_method: event.method of latest earlier PASSWORD_RESET of same customer.id
- f.mins_since_device_change: whole minutes since latest earlier DEVICE_CHANGE of same customer.id
- f.mins_since_fail: whole minutes since latest earlier failed LOGIN of same customer.id
- f.mins_since_login: whole minutes since latest earlier successful LOGIN of same customer.id
- f.mins_since_out: whole minutes since latest earlier outgoing payment (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) of same account_id
- f.mins_since_reset: whole minutes since latest earlier PASSWORD_RESET of same customer.id
- f.mins_since_sim_swap: whole minutes since latest earlier SIM_SWAP of same customer.id
- f.new_device: event.new_device_id of latest earlier DEVICE_CHANGE of same customer.id
- f.out_cnt_60m: count of earlier outgoing payments (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) of same account_id in 60m
- f.out_count_10m, f.out_count_15m, f.out_count_20m, f.out_count_25m, f.out_count_30m: count of earlier outgoing payments of same account_id in N minutes (ONLY N=10,15,20,25,30)
- f.out_new_sum_90m: sum of event.amount over earlier TRANSFER of same account_id with new payee (first_seen is missing or null) in 90m
- f.out_sum_30m_inc: sum of event.amount over earlier + current outgoing payments (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) of same account_id in 30m
- f.out_sum_15m, f.out_sum_30m, f.out_sum_60m, f.out_sum_90m: sum of event.amount over earlier outgoing payments of same account_id in N minutes (ONLY N=15,30,60,90)
- f.payers_60m: distinct event.account_id among earlier TRANSFER of same counterparty.account_id in 60m
- f.senders_15m: distinct event.account_id among earlier + current TRANSFER of same counterparty.account_id in 15m
- f.senders_to_cp_60m: distinct event.account_id among earlier + current TRANSFER of same counterparty.account_id in 60m
- f.small_card_10m: count of earlier CARD_TXN of same card_id with amount <= 100 in 10m
- f.tr_max_60m: largest event.amount among earlier TRANSFER of same account_id in 60m

NOTE ON "outgoing payments (transfers, MFS cash-outs, card payments or bill payments)" IN 30m SUM:
- If text says "earlier" / "before this event" and current does NOT count => f.out_sum_30m
- If text says "including this one" / "including the current event" => f.out_sum_30m_inc
NOTE ON DISTINCT SENDERS TO PAYEE (distinct event.account_id among transfers to same counterparty.account_id):
- 60m where current does NOT count ("not counting the current event", "does not count", or "payers") => f.payers_60m
- 60m where current ALSO counts ("including the current event", "also counts", or "senders" in 60m) => f.senders_to_cp_60m
- 30m where current ALSO counts => f.cp_senders_30m
- 15m where current ALSO counts => f.senders_15m

=== CRITICAL NAMING TRAPS ===
- Minutes since this customer last added this payee as a beneficiary => ALWAYS counterparty.mins_since_beneficiary_add (NEVER f.mins_since_beneficiary_add, NEVER event.counterparty.mins_since_beneficiary_add).
- Built-in facts (counterparty.is_new, counterparty.first_seen_days, counterparty.confirmed_fraud, counterparty.mins_since_beneficiary_add, account.balance, txn.hour, txn.geo_is_home, txn.amount_pct_of_monthly_avg) NEVER have an event. or f. prefix!
- Earlier failed logins of the SAME CUSTOMER in 25 minutes => ALWAYS f.failed_25m (NEVER f.failed_logins_25m; f.failed_logins_{N}m is ONLY for N=20,30,45,60).
- Earlier failed logins of the SAME DEVICE (device_id) in 30 minutes => ALWAYS f.dev_fail_30m (NOT f.failed_logins_30m, which is keyed by customer.id!).
- Count of earlier outgoing payments in 60m => ALWAYS f.out_cnt_60m (NEVER f.out_count_60m).
- Card payment counts by card_id: 5m => f.card_cnt_5m, 10m => f.card_count_10m, 15m => f.card_txn_15m, 30m => f.card_30m.
- Count of earlier card payments of the same card whose amount is <= 100 ("at most 100", "100 Taka or less", "no more than 100", "small card payments of 100 Taka or less") in 10 minutes => f.small_card_10m.
- Sum of earlier transfers of the same account to new payees ("payees never paid before", "payee first_seen is missing or null") in 90 minutes => f.out_new_sum_90m.
- 'contains any of these, ignoring case: ""' => "op": "contains_any", "value": [""] (NEVER []). Only use [] when text says "an empty list".

=== EXAMPLES ===
Example 1:
Text: "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules."
Output:
{"when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},{"fact":"counterparty.is_new","op":"eq","value":true},{"any":[{"fact":"event.amount","op":"gte","value":50000},{"fact":"f.out_count_10m","op":"gte","value":1}]}]},"then":{"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true},"stop":true}

Example 2:
Text: "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest."
Output:
{"when":{"all":[{"fact":"f.failed_logins_45m","op":"gte","value":2},{"fact":"f.mins_since_sim_swap","op":"lte","value":60}]},"then":{"decision":"HOLD","reason":"ACCOUNT_TAKEOVER","freeze":false},"stop":false}

Example 3:
Text: "If the full minutes since this customer last added this payee as a beneficiary are 30 or less, and the number of earlier failed logins on the same device in the 30 minutes before this event is 1 or more, decline it as a social engineering scam and don't check any further rules."
Output:
{"when":{"all":[{"fact":"counterparty.mins_since_beneficiary_add","op":"lte","value":30},{"fact":"f.dev_fail_30m","op":"gte","value":1}]},"then":{"decision":"DECLINE","reason":"SOCIAL_ENGINEERING_SCAM","freeze":false},"stop":true}

Example 4:
Text: "If the customer failed to log in 1 or more times in the 25 minutes before this event, or the number of earlier card payments of the same card whose amount is at most 100 in the 10 minutes before this event is 2 or more, or the total amount of earlier transfers of the same account to payees never paid before in the 90 minutes before this event is 10000 or more, hold it for the analysts as card testing and keep checking the rest."
Output:
{"when":{"any":[{"fact":"f.failed_25m","op":"gte","value":1},{"fact":"f.small_card_10m","op":"gte","value":2},{"fact":"f.out_new_sum_90m","op":"gte","value":10000}]},"then":{"decision":"HOLD","reason":"CARD_TESTING","freeze":false},"stop":false}

Example 5:
Text: "If whether this is a transfer to a payee the customer has never paid before equals the number 1, or the memo contains any of these, ignoring case: \"\", hold it for the analysts as mule activity and keep checking the rest."
Output:
{"when":{"any":[{"fact":"counterparty.is_new","op":"eq","value":1},{"fact":"event.memo","op":"contains_any","value":[""]}]},"then":{"decision":"HOLD","reason":"MULE_ACTIVITY","freeze":false},"stop":false}
`.trim();
