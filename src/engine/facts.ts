import {
  BUILTIN_FACT_NAMES,
  FEATURE_SPECS,
  type FeatureKey,
} from "../compiler/keywordTable";
import { MONEY_OUT_TYPES } from "../validation";
import type {
  CompiledRuleset,
  ConditionNode,
  EventEnvelope,
  HistoryEntry,
} from "../types";
import { dhakaCalendarDaysBetween, parseDhakaTimestamp } from "../utils/canonical";

export type FactValue = string | number | boolean | null;

export interface FactContext {
  availableBalance: number;
  confirmedFraudPayees: ReadonlySet<string>;
  history: readonly HistoryEntry[];
}

/**
 * Resolves dotted path on an event object (e.g. "customer.segment", "counterparty.first_seen").
 * Returns undefined if absent or null (missing). Empty string "" is present.
 * Array indexing is disallowed.
 */
export function resolveEventPath(event: EventEnvelope, dottedPath: string): unknown {
  const parts = dottedPath.split(".");
  let cur: unknown = event;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object" || Array.isArray(cur)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur === null || cur === undefined ? undefined : cur;
}

function getKeyFieldValue(event: EventEnvelope, key: FeatureKey): unknown {
  return resolveEventPath(event, key);
}

/**
 * Computes one of the 8 built-in facts. Returns null when missing/not applicable.
 */
export function computeBuiltInFact(
  name: string,
  event: EventEnvelope,
  ctx: FactContext
): FactValue {
  const isMoneyOut = MONEY_OUT_TYPES.has(event.type);
  const parsedTs = parseDhakaTimestamp(event.ts);

  switch (name) {
    case "account.balance": {
      if (!isMoneyOut) return null;
      return ctx.availableBalance;
    }
    case "txn.hour": {
      if (!isMoneyOut || !parsedTs) return null;
      return parsedTs.hour;
    }
    case "txn.geo_is_home": {
      if (!isMoneyOut) return null;
      const geo = event["geo"];
      if (typeof geo !== "string") return null;
      const homeGeo = resolveEventPath(event, "customer.home_geo");
      if (typeof homeGeo !== "string") return null;
      return geo === homeGeo;
    }
    case "txn.amount_pct_of_monthly_avg": {
      if (!isMoneyOut) return null;
      const amount = event["amount"];
      const avg = resolveEventPath(event, "customer.avg_monthly_out");
      if (typeof amount !== "number" || typeof avg !== "number") return null;
      // Use BigInt to safely handle >32-bit integers without precision loss
      const denom = avg > 1 ? BigInt(avg) : 1n;
      const pct = (BigInt(amount) * 100n) / denom;
      return Number(pct);
    }
    case "counterparty.is_new": {
      if (event.type !== "TRANSFER") return null;
      const cp = event["counterparty"] as Record<string, unknown> | undefined;
      if (!cp) return null;
      return cp["first_seen"] === null || cp["first_seen"] === undefined;
    }
    case "counterparty.first_seen_days": {
      if (event.type !== "TRANSFER" || !parsedTs) return null;
      const cp = event["counterparty"] as Record<string, unknown> | undefined;
      if (!cp || typeof cp["first_seen"] !== "string") return null;
      return dhakaCalendarDaysBetween(cp["first_seen"], parsedTs.dateStr);
    }
    case "counterparty.confirmed_fraud": {
      if (event.type !== "TRANSFER") return null;
      const cp = event["counterparty"] as Record<string, unknown> | undefined;
      if (!cp || typeof cp["account_id"] !== "string") return null;
      return ctx.confirmedFraudPayees.has(cp["account_id"]);
    }
    case "counterparty.mins_since_beneficiary_add": {
      if (event.type !== "TRANSFER" || !parsedTs) return null;
      const custId = resolveEventPath(event, "customer.id");
      const cpAccountId = resolveEventPath(event, "counterparty.account_id");
      if (typeof custId !== "string" || typeof cpAccountId !== "string") return null;

      for (let i = ctx.history.length - 1; i >= 0; i--) {
        const entry = ctx.history[i]!;
        if (entry.event.type !== "BENEFICIARY_ADD") continue;
        if (resolveEventPath(entry.event, "customer.id") !== custId) continue;
        if (resolveEventPath(entry.event, "beneficiary.account_id") !== cpAccountId) continue;
        return Math.floor((parsedTs.epochSec - entry.epochSec) / 60);
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * Computes a Keyword Table feature f.<name> over the session history (in seq order).
 * Returns null if the feature is undefined, the current event lacks the key, or the result is missing.
 */
export function computeFeature(
  name: string,
  event: EventEnvelope,
  history: readonly HistoryEntry[]
): FactValue {
  const spec = FEATURE_SPECS[name];
  if (!spec) return null;

  const currentKeyVal = getKeyFieldValue(event, spec.key);
  if (currentKeyVal === undefined) {
    // §1.6 item 3: If the current event has no value at the feature's key, the feature is missing.
    return null;
  }

  const parsedTs = parseDhakaTimestamp(event.ts);
  if (!parsedTs) return null;
  const curEpochSec = parsedTs.epochSec;
  const minEpochSec =
    spec.windowMin !== null ? curEpochSec - spec.windowMin * 60 : Number.NEGATIVE_INFINITY;

  const matches: HistoryEntry[] = [];

  for (let i = 0; i < history.length; i++) {
    const entry = history[i]!;
    if (!spec.eventTypes.includes(entry.event.type)) continue;
    if (entry.epochSec < minEpochSec || entry.epochSec > curEpochSec) continue;
    const pastKeyVal = getKeyFieldValue(entry.event, spec.key);
    if (pastKeyVal === undefined || pastKeyVal !== currentKeyVal) continue;
    if (spec.filter && !spec.filter(entry.event)) continue;
    matches.push(entry);
  }

  if (spec.includeCurrent && spec.eventTypes.includes(event.type)) {
    if (!spec.filter || spec.filter(event)) {
      matches.push({ seq: event.seq, epochSec: curEpochSec, event });
    }
  }

  if (matches.length === 0) {
    return spec.defaultValue;
  }

  switch (spec.agg) {
    case "count":
      return matches.length;

    case "sum": {
      let total = 0n;
      for (const m of matches) {
        const v = spec.field ? resolveEventPath(m.event, spec.field) : undefined;
        if (typeof v === "number" && Number.isInteger(v)) {
          total += BigInt(v);
        }
      }
      return Number(total);
    }

    case "max": {
      let best: number | null = null;
      for (const m of matches) {
        const v = spec.field ? resolveEventPath(m.event, spec.field) : undefined;
        if (typeof v === "number") {
          if (best === null || v > best) best = v;
        }
      }
      return best;
    }

    case "distinct": {
      const seen = new Set<string>();
      for (const m of matches) {
        const v = spec.field ? resolveEventPath(m.event, spec.field) : undefined;
        if (v !== undefined) {
          seen.add(`${typeof v}:${String(v)}`);
        }
      }
      return seen.size;
    }

    case "mins_since": {
      const latest = matches[matches.length - 1]!;
      return Math.floor((curEpochSec - latest.epochSec) / 60);
    }

    case "latest": {
      const latest = matches[matches.length - 1]!;
      const v = spec.field ? resolveEventPath(latest.event, spec.field) : undefined;
      if (v === undefined) return null;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        return v;
      }
      return null;
    }
  }
}

/**
 * Resolves any fact keyword (event.*, built-in fact, f.* feature, or unknown).
 * Unknown keywords return undefined (missing).
 */
export function resolveFact(
  factName: string,
  event: EventEnvelope,
  ctx: FactContext,
  cache?: Map<string, FactValue>
): FactValue | undefined {
  if (factName.startsWith("event.")) {
    const val = resolveEventPath(event, factName.slice(6));
    if (val === undefined) return undefined;
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      return val;
    }
    return undefined;
  }

  if (cache?.has(factName)) {
    const cached = cache.get(factName)!;
    return cached === null ? undefined : cached;
  }

  let result: FactValue = null;
  if (BUILTIN_FACT_NAMES.has(factName)) {
    result = computeBuiltInFact(factName, event, ctx);
  } else if (factName in FEATURE_SPECS) {
    result = computeFeature(factName, event, ctx.history);
  } else {
    return undefined;
  }

  cache?.set(factName, result);
  return result === null ? undefined : result;
}

function collectConditionFacts(node: ConditionNode, out: Set<string>): void {
  if ("all" in node) {
    for (const child of node.all) collectConditionFacts(child, out);
  } else if ("any" in node) {
    for (const child of node.any) collectConditionFacts(child, out);
  } else if ("not" in node) {
    collectConditionFacts(node.not, out);
  } else {
    const f = node.fact;
    if (BUILTIN_FACT_NAMES.has(f) || f in FEATURE_SPECS) {
      out.add(f);
    }
  }
}

/**
 * Extracts every built-in fact and Keyword Table feature read by enabled rules.
 * Excludes event.* fields, disabled rules' facts, and unknown keywords.
 */
export function extractReferencedFacts(ruleset: CompiledRuleset): string[] {
  const out = new Set<string>();
  for (const rule of ruleset.rules) {
    if (!rule.enabled) continue;
    collectConditionFacts(rule.when, out);
  }
  return Array.from(out);
}
