import type {
  AgeBand,
  Decision,
  EntryMode,
  ErrorCode,
  EventEnvelope,
  EventType,
  Rail,
  RuleReason,
  Segment,
  Verdict,
} from "./types";
import { parseDateOnlyDays, parseDhakaTimestamp } from "./utils/canonical";

export const VALID_EVENT_TYPES = new Set<EventType>([
  "SESSION_START",
  "SESSION_END",
  "RULES_UPDATE",
  "LOGIN",
  "DEVICE_CHANGE",
  "SIM_SWAP",
  "PASSWORD_RESET",
  "BENEFICIARY_ADD",
  "ANALYST_VERDICT",
  "SALARY_CREDIT",
  "REMITTANCE_IN",
  "TRANSFER",
  "MFS_CASHOUT",
  "CARD_TXN",
  "BILL_PAY",
]);

export const MONEY_IN_TYPES = new Set<EventType>(["SALARY_CREDIT", "REMITTANCE_IN"]);
export const MONEY_OUT_TYPES = new Set<EventType>([
  "TRANSFER",
  "MFS_CASHOUT",
  "CARD_TXN",
  "BILL_PAY",
]);

const VALID_RAILS = new Set<Rail>(["NPSB", "BEFTN", "RTGS", "INTERNAL"]);
const VALID_ENTRY_MODES = new Set<EntryMode>(["ONLINE", "POS"]);
const VALID_VERDICTS = new Set<Verdict>(["FRAUD", "LEGIT"]);
const VALID_SEGMENTS = new Set<Segment>([
  "STUDENT",
  "SALARIED",
  "BUSINESS",
  "ELDERLY",
  "EXPAT_FAMILY",
  "GENERAL",
]);
const VALID_AGE_BANDS = new Set<AgeBand>(["18-25", "26-35", "36-45", "46-59", "60+"]);
const VALID_DECISIONS = new Set<Decision>(["APPROVE", "HOLD", "DECLINE"]);
const VALID_RULE_REASONS = new Set<RuleReason>([
  "ACCOUNT_TAKEOVER",
  "MULE_ACTIVITY",
  "SOCIAL_ENGINEERING_SCAM",
  "CARD_TESTING",
  "DORMANT_REACTIVATION",
  "NONE",
]);

export type ValidationResult =
  | { ok: true; event: EventEnvelope }
  | { ok: false; status: 400; error: ErrorCode };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function fail(error: ErrorCode): ValidationResult {
  return { ok: false, status: 400, error };
}

function checkRequiredString(
  obj: Record<string, unknown>,
  key: string,
  allowEmpty = false
): ValidationResult | null {
  if (!(key in obj) || obj[key] === null || obj[key] === undefined) {
    return fail("MISSING_FIELD");
  }
  const val = obj[key];
  if (typeof val !== "string") return fail("INVALID_FIELD");
  if (!allowEmpty && val.length === 0) return fail("INVALID_FIELD");
  return null;
}

function checkRequiredInt(
  obj: Record<string, unknown>,
  key: string,
  minValue: number
): ValidationResult | null {
  if (!(key in obj) || obj[key] === null || obj[key] === undefined) {
    return fail("MISSING_FIELD");
  }
  const val = obj[key];
  if (typeof val !== "number" || !Number.isSafeInteger(val) || val < minValue) {
    return fail("INVALID_FIELD");
  }
  return null;
}

function checkRequiredTimestamp(
  obj: Record<string, unknown>,
  key: string
): ValidationResult | null {
  const strErr = checkRequiredString(obj, key, false);
  if (strErr) return strErr;
  if (!parseDhakaTimestamp(obj[key] as string)) {
    return fail("INVALID_FIELD");
  }
  return null;
}

function checkCustomerBlock(obj: Record<string, unknown>): ValidationResult | null {
  if (!("customer" in obj) || obj["customer"] === null || obj["customer"] === undefined) {
    return fail("MISSING_FIELD");
  }
  const c = obj["customer"];
  if (!isPlainObject(c)) return fail("INVALID_FIELD");

  const checks: Array<ValidationResult | null> = [
    checkRequiredString(c, "id"),
    checkRequiredString(c, "segment"),
    checkRequiredString(c, "age_band"),
    checkRequiredInt(c, "account_age_days", 0),
    checkRequiredInt(c, "last_active_days", 0),
    checkRequiredInt(c, "avg_monthly_out", 0),
    checkRequiredString(c, "home_geo"),
  ];
  for (const err of checks) {
    if (err) return err;
  }

  if (!VALID_SEGMENTS.has(c["segment"] as Segment)) return fail("INVALID_FIELD");
  if (!VALID_AGE_BANDS.has(c["age_band"] as AgeBand)) return fail("INVALID_FIELD");
  return null;
}

function checkOptionalMemo(obj: Record<string, unknown>): ValidationResult | null {
  if (!("memo" in obj) || obj["memo"] === null || obj["memo"] === undefined) {
    return null;
  }
  if (typeof obj["memo"] !== "string") return fail("INVALID_FIELD");
  return null;
}

function checkRuleset(rules: unknown): ValidationResult | null {
  if (!isPlainObject(rules)) return fail("INVALID_FIELD");
  const verErr = checkRequiredString(rules, "version", true);
  if (verErr) return verErr;

  if (!("default" in rules) || rules["default"] === null || rules["default"] === undefined) {
    return fail("MISSING_FIELD");
  }
  const def = rules["default"];
  if (!isPlainObject(def)) return fail("INVALID_FIELD");
  const decErr = checkRequiredString(def, "decision");
  if (decErr) return decErr;
  const rsnErr = checkRequiredString(def, "reason");
  if (rsnErr) return rsnErr;
  if (!VALID_DECISIONS.has(def["decision"] as Decision)) return fail("INVALID_FIELD");
  if (!VALID_RULE_REASONS.has(def["reason"] as RuleReason)) return fail("INVALID_FIELD");

  if (!("rules" in rules) || rules["rules"] === null || rules["rules"] === undefined) {
    return fail("MISSING_FIELD");
  }
  if (!Array.isArray(rules["rules"])) return fail("INVALID_FIELD");
  for (const r of rules["rules"]) {
    if (!isPlainObject(r)) return fail("INVALID_FIELD");
    const idErr = checkRequiredString(r, "id");
    if (idErr) return idErr;
    const prioErr = checkRequiredInt(r, "priority", Number.MIN_SAFE_INTEGER);
    if (prioErr) return prioErr;
    if (!("enabled" in r) || r["enabled"] === null || r["enabled"] === undefined) {
      return fail("MISSING_FIELD");
    }
    if (typeof r["enabled"] !== "boolean") return fail("INVALID_FIELD");
    const txtErr = checkRequiredString(r, "text");
    if (txtErr) return txtErr;
  }
  return null;
}

export function validateRawEvent(body: unknown): ValidationResult {
  if (!isPlainObject(body)) {
    return fail("MALFORMED_JSON");
  }

  // Envelope checks
  const sessionErr = checkRequiredString(body, "session_id");
  if (sessionErr) return sessionErr;

  const seqErr = checkRequiredInt(body, "seq", 1);
  if (seqErr) return seqErr;
  if ((body["seq"] as number) >= Number.MAX_SAFE_INTEGER) {
    return fail("INVALID_FIELD");
  }

  if (!("type" in body) || body["type"] === null || body["type"] === undefined) {
    return fail("MISSING_FIELD");
  }
  if (typeof body["type"] !== "string") {
    return fail("INVALID_FIELD");
  }
  if (!VALID_EVENT_TYPES.has(body["type"] as EventType)) {
    return fail("UNKNOWN_TYPE");
  }

  const tsErr = checkRequiredTimestamp(body, "ts");
  if (tsErr) return tsErr;

  const recErr = checkRequiredTimestamp(body, "received_at");
  if (recErr) return recErr;

  const parsedTs = parseDhakaTimestamp(body["ts"] as string)!;
  const parsedRec = parseDhakaTimestamp(body["received_at"] as string)!;
  if (parsedRec.epochSec < parsedTs.epochSec) {
    return fail("INVALID_FIELD");
  }

  const type = body["type"] as EventType;

  switch (type) {
    case "SESSION_START": {
      if (!("config" in body) || body["config"] === null || body["config"] === undefined) {
        return fail("MISSING_FIELD");
      }
      const cfg = body["config"];
      if (!isPlainObject(cfg)) return fail("INVALID_FIELD");

      const err =
        checkRequiredTimestamp(cfg, "night_start") ||
        checkRequiredTimestamp(cfg, "night_end") ||
        checkRequiredInt(cfg, "hold_capacity_per_hour", 0) ||
        checkRequiredInt(cfg, "gap_timeout_ms", 0);
      if (err) return err;

      if (!("accounts" in cfg) || cfg["accounts"] === null || cfg["accounts"] === undefined) {
        return fail("MISSING_FIELD");
      }
      if (!Array.isArray(cfg["accounts"])) return fail("INVALID_FIELD");
      for (const acc of cfg["accounts"]) {
        if (!isPlainObject(acc)) return fail("INVALID_FIELD");
        const accErr =
          checkRequiredString(acc, "account_id") ||
          checkRequiredString(acc, "customer_id") ||
          checkRequiredInt(acc, "balance", 0);
        if (accErr) return accErr;
      }

      if (!("rules" in cfg) || cfg["rules"] === null || cfg["rules"] === undefined) {
        return fail("MISSING_FIELD");
      }
      const rulesErr = checkRuleset(cfg["rules"]);
      if (rulesErr) return rulesErr;
      break;
    }

    case "SESSION_END":
      break;

    case "RULES_UPDATE": {
      if (!("rules" in body) || body["rules"] === null || body["rules"] === undefined) {
        return fail("MISSING_FIELD");
      }
      const rulesErr = checkRuleset(body["rules"]);
      if (rulesErr) return rulesErr;
      break;
    }

    case "LOGIN": {
      const err =
        checkCustomerBlock(body) ||
        checkRequiredString(body, "device_id") ||
        checkRequiredString(body, "geo");
      if (err) return err;
      if (!("success" in body) || body["success"] === null || body["success"] === undefined) {
        return fail("MISSING_FIELD");
      }
      if (typeof body["success"] !== "boolean") return fail("INVALID_FIELD");
      break;
    }

    case "DEVICE_CHANGE": {
      const err =
        checkCustomerBlock(body) ||
        checkRequiredString(body, "old_device_id") ||
        checkRequiredString(body, "new_device_id");
      if (err) return err;
      break;
    }

    case "SIM_SWAP": {
      const err = checkCustomerBlock(body);
      if (err) return err;
      break;
    }

    case "PASSWORD_RESET": {
      const err =
        checkCustomerBlock(body) ||
        checkRequiredString(body, "device_id") ||
        checkRequiredString(body, "method");
      if (err) return err;
      break;
    }

    case "BENEFICIARY_ADD": {
      const custErr = checkCustomerBlock(body);
      if (custErr) return custErr;
      if (!("beneficiary" in body) || body["beneficiary"] === null || body["beneficiary"] === undefined) {
        return fail("MISSING_FIELD");
      }
      const b = body["beneficiary"];
      if (!isPlainObject(b)) return fail("INVALID_FIELD");
      const bErr =
        checkRequiredString(b, "account_id") ||
        checkRequiredString(b, "bank", true) ||
        checkRequiredString(b, "name", true);
      if (bErr) return bErr;
      break;
    }

    case "ANALYST_VERDICT": {
      const refErr = checkRequiredInt(body, "ref_seq", 1);
      if (refErr) return refErr;
      const vErr = checkRequiredString(body, "verdict");
      if (vErr) return vErr;
      if (!VALID_VERDICTS.has(body["verdict"] as Verdict)) return fail("INVALID_FIELD");
      break;
    }

    case "SALARY_CREDIT": {
      const err =
        checkCustomerBlock(body) ||
        checkRequiredString(body, "account_id") ||
        checkRequiredInt(body, "amount", 1) ||
        checkRequiredString(body, "source");
      if (err) return err;
      break;
    }

    case "REMITTANCE_IN": {
      const err =
        checkCustomerBlock(body) ||
        checkRequiredString(body, "account_id") ||
        checkRequiredInt(body, "amount", 1) ||
        checkRequiredString(body, "source_country");
      if (err) return err;
      break;
    }

    case "TRANSFER": {
      const err =
        checkCustomerBlock(body) ||
        checkRequiredString(body, "account_id") ||
        checkRequiredInt(body, "amount", 1) ||
        checkRequiredString(body, "rail") ||
        checkRequiredString(body, "device_id") ||
        checkRequiredString(body, "geo") ||
        checkOptionalMemo(body);
      if (err) return err;
      if (!VALID_RAILS.has(body["rail"] as Rail)) return fail("INVALID_FIELD");

      if (!("counterparty" in body) || body["counterparty"] === null || body["counterparty"] === undefined) {
        return fail("MISSING_FIELD");
      }
      const cp = body["counterparty"];
      if (!isPlainObject(cp)) return fail("INVALID_FIELD");
      const cpErr =
        checkRequiredString(cp, "account_id") ||
        checkRequiredString(cp, "bank", true) ||
        checkRequiredString(cp, "name", true);
      if (cpErr) return cpErr;

      // counterparty.first_seen key itself is required; value may be null or YYYY-MM-DD
      if (!("first_seen" in cp) || cp["first_seen"] === undefined) {
        return fail("MISSING_FIELD");
      }
      if (cp["first_seen"] !== null) {
        if (typeof cp["first_seen"] !== "string" || parseDateOnlyDays(cp["first_seen"]) === null) {
          return fail("INVALID_FIELD");
        }
      }
      break;
    }

    case "MFS_CASHOUT": {
      const err =
        checkCustomerBlock(body) ||
        checkRequiredString(body, "account_id") ||
        checkRequiredInt(body, "amount", 1) ||
        checkRequiredString(body, "agent_id") ||
        checkRequiredString(body, "geo") ||
        checkOptionalMemo(body);
      if (err) return err;
      break;
    }

    case "CARD_TXN": {
      const err =
        checkCustomerBlock(body) ||
        checkRequiredString(body, "account_id") ||
        checkRequiredInt(body, "amount", 1) ||
        checkRequiredString(body, "card_id") ||
        checkRequiredString(body, "entry_mode");
      if (err) return err;
      if (!VALID_ENTRY_MODES.has(body["entry_mode"] as EntryMode)) return fail("INVALID_FIELD");

      if (!("merchant" in body) || body["merchant"] === null || body["merchant"] === undefined) {
        return fail("MISSING_FIELD");
      }
      const m = body["merchant"];
      if (!isPlainObject(m)) return fail("INVALID_FIELD");
      const mErr =
        checkRequiredString(m, "id") ||
        checkRequiredString(m, "category") ||
        checkRequiredString(m, "country");
      if (mErr) return mErr;
      break;
    }

    case "BILL_PAY": {
      const err =
        checkCustomerBlock(body) ||
        checkRequiredString(body, "account_id") ||
        checkRequiredInt(body, "amount", 1) ||
        checkRequiredString(body, "biller_category");
      if (err) return err;
      break;
    }
  }

  return { ok: true, event: body as EventEnvelope };
}

export function validateAccountMembership(
  event: EventEnvelope,
  accountIds: ReadonlySet<string>
): ErrorCode | null {
  if (MONEY_IN_TYPES.has(event.type) || MONEY_OUT_TYPES.has(event.type)) {
    const accountId = event["account_id"] as string;
    if (!accountIds.has(accountId)) {
      return "UNKNOWN_ACCOUNT";
    }
    if (event.type === "TRANSFER" && event["rail"] === "INTERNAL") {
      const cp = event["counterparty"] as { account_id: string };
      if (!accountIds.has(cp.account_id)) {
        return "UNKNOWN_ACCOUNT";
      }
    }
  }
  return null;
}
