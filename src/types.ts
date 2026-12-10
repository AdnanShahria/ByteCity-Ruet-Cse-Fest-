export type EventType =
  | "SESSION_START"
  | "SESSION_END"
  | "RULES_UPDATE"
  | "LOGIN"
  | "DEVICE_CHANGE"
  | "SIM_SWAP"
  | "PASSWORD_RESET"
  | "BENEFICIARY_ADD"
  | "ANALYST_VERDICT"
  | "SALARY_CREDIT"
  | "REMITTANCE_IN"
  | "TRANSFER"
  | "MFS_CASHOUT"
  | "CARD_TXN"
  | "BILL_PAY";

export type Decision = "APPROVE" | "HOLD" | "DECLINE";
export type ResponseDecision = Decision | "ACK";

export type FraudFamily =
  | "ACCOUNT_TAKEOVER"
  | "MULE_ACTIVITY"
  | "SOCIAL_ENGINEERING_SCAM"
  | "CARD_TESTING"
  | "DORMANT_REACTIVATION";

export type RuleReason = FraudFamily | "NONE";
export type SystemReason =
  | "ACCOUNT_FROZEN"
  | "INSUFFICIENT_FUNDS"
  | "HOLD_CAPACITY_EXCEEDED";
export type ReasonCode = RuleReason | SystemReason;

export type Rail = "NPSB" | "BEFTN" | "RTGS" | "INTERNAL";
export type EntryMode = "ONLINE" | "POS";
export type Verdict = "FRAUD" | "LEGIT";
export type Segment =
  | "STUDENT"
  | "SALARIED"
  | "BUSINESS"
  | "ELDERLY"
  | "EXPAT_FAMILY"
  | "GENERAL";
export type AgeBand = "18-25" | "26-35" | "36-45" | "46-59" | "60+";

export interface CustomerBlock {
  id: string;
  segment: Segment;
  age_band: AgeBand;
  account_age_days: number;
  last_active_days: number;
  avg_monthly_out: number;
  home_geo: string;
}

export interface CounterpartyBlock {
  account_id: string;
  bank: string;
  name: string;
  first_seen: string | null;
}

export interface BeneficiaryBlock {
  account_id: string;
  bank: string;
  name: string;
}

export interface MerchantBlock {
  id: string;
  category: string;
  country: string;
}

export interface SessionAccountConfig {
  account_id: string;
  customer_id: string;
  balance: number;
}

export interface RawRuleInput {
  id: string;
  priority: number;
  enabled: boolean;
  text: string;
}

export interface RulesetInput {
  version: string;
  default: {
    decision: Decision;
    reason: RuleReason;
  };
  rules: RawRuleInput[];
}

export interface SessionConfig {
  night_start: string;
  night_end: string;
  hold_capacity_per_hour: number;
  gap_timeout_ms: number;
  accounts: SessionAccountConfig[];
  rules: RulesetInput;
}

export interface EventEnvelope {
  session_id: string;
  seq: number;
  type: EventType;
  ts: string;
  received_at: string;
  [key: string]: unknown;
}

export type Operator =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in"
  | "not_in"
  | "contains_any"
  | "is_missing";

export type ConditionNode =
  | { fact: string; op: Operator; value: unknown }
  | { all: ConditionNode[] }
  | { any: ConditionNode[] }
  | { not: ConditionNode };

export interface CompiledRuleBody {
  when: ConditionNode;
  then: {
    decision: Decision;
    reason: RuleReason;
    freeze?: boolean;
  };
  stop: boolean;
}

export interface CompiledRule extends CompiledRuleBody {
  id: string;
  priority: number;
  enabled: boolean;
}

export interface CompiledRuleset {
  version: string;
  default: {
    decision: Decision;
    reason: RuleReason;
  };
  rules: CompiledRule[];
}

export interface FreezeAction {
  type: "FREEZE";
  account_id: string;
}

export interface DecideSuccessBody {
  decision: ResponseDecision;
  reason_codes: ReasonCode[];
  matched_rules: string[];
  actions: FreezeAction[];
  balance_after?: number;
  facts?: Record<string, string | number | boolean | null>;
  explanation?: string;
}

export type ErrorCode =
  | "MALFORMED_JSON"
  | "MISSING_FIELD"
  | "INVALID_FIELD"
  | "UNKNOWN_TYPE"
  | "UNKNOWN_SESSION"
  | "UNKNOWN_ACCOUNT"
  | "PAYLOAD_MISMATCH"
  | "STALE_SEQ"
  | "COMPILATION_FAILED";

export interface DecideErrorBody {
  error: ErrorCode;
}

export interface DecideHttpResult {
  status: number;
  body: DecideSuccessBody | DecideErrorBody;
}

export interface AccountState {
  account_id: string;
  customer_id: string;
  balance: number; // total ledger balance (settled credits - settled debits)
  reserved: number; // currently open HOLD amounts
  frozen: boolean;
}

export interface HoldRecord {
  seq: number;
  account_id: string;
  amount: number;
  rail: Rail | null;
  counterparty_account_id: string | null;
  status: "OPEN" | "RELEASED" | "CAPTURED";
}

export interface HistoryEntry {
  seq: number;
  epochSec: number;
  event: EventEnvelope;
}

export interface WorkerEnv {
  NIGHT_SESSION: DurableObjectNamespace<import("./do/NightSessionDO").NightSessionDO>;
  GROQ_API_KEY: string;
  GROQ_PRIMARY_MODEL?: string;
  GROQ_FALLBACK_MODEL?: string;
}
