import type {
  CompiledRule,
  CompiledRuleset,
  ConditionNode,
  Decision,
  EventEnvelope,
  Operator,
  ReasonCode,
} from "../types";
import {
  extractReferencedFacts,
  resolveFact,
  type FactContext,
  type FactValue,
} from "./facts";

export interface EvaluationResult {
  decision: Decision;
  reason_codes: ReasonCode[];
  matched_rules: string[];
  shouldFreeze: boolean;
  facts: Record<string, FactValue>;
}

const DECISION_SEVERITY: Record<Decision, number> = {
  APPROVE: 1,
  HOLD: 2,
  DECLINE: 3,
};

function evaluateLeaf(
  factVal: FactValue | undefined,
  op: Operator,
  target: unknown
): boolean {
  if (op === "is_missing") {
    return factVal === undefined || factVal === null;
  }

  // §1.4: For every operator except is_missing, missing or null fact is always false (even neq/not_in)
  if (factVal === undefined || factVal === null) {
    return false;
  }

  switch (op) {
    case "eq": {
      if (typeof factVal !== typeof target) return false;
      return factVal === target;
    }
    case "neq": {
      // §1.4: Type mismatch on neq is false
      if (typeof factVal !== typeof target) return false;
      return factVal !== target;
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (typeof factVal !== "number" || typeof target !== "number") return false;
      if (!Number.isFinite(factVal) || !Number.isFinite(target)) return false;
      if (op === "gt") return factVal > target;
      if (op === "gte") return factVal >= target;
      if (op === "lt") return factVal < target;
      return factVal <= target;
    }
    case "in": {
      if (!Array.isArray(target)) return false;
      for (const item of target) {
        if (typeof item === typeof factVal && item === factVal) return true;
      }
      return false;
    }
    case "not_in": {
      if (!Array.isArray(target)) return false;
      for (const item of target) {
        if (typeof item === typeof factVal && item === factVal) return false;
      }
      return true;
    }
    case "contains_any": {
      if (typeof factVal !== "string" || !Array.isArray(target)) return false;
      const haystack = factVal.normalize("NFC").toLowerCase();
      for (const item of target) {
        if (typeof item !== "string") continue;
        const needle = item.normalize("NFC").toLowerCase();
        if (haystack.includes(needle)) return true;
      }
      return false;
    }
    default:
      return false;
  }
}

export function evaluateCondition(
  node: ConditionNode,
  event: EventEnvelope,
  ctx: FactContext,
  cache: Map<string, FactValue>
): boolean {
  if ("all" in node) {
    for (const child of node.all) {
      if (!evaluateCondition(child, event, ctx, cache)) return false;
    }
    return true;
  }
  if ("any" in node) {
    for (const child of node.any) {
      if (evaluateCondition(child, event, ctx, cache)) return true;
    }
    return false;
  }
  if ("not" in node) {
    return !evaluateCondition(node.not, event, ctx, cache);
  }
  const factVal = resolveFact(node.fact, event, ctx, cache);
  return evaluateLeaf(factVal, node.op, node.value);
}

export function sortRulesForEvaluation(rules: readonly CompiledRule[]): CompiledRule[] {
  return rules
    .filter((r) => r.enabled)
    .slice()
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

/**
 * Evaluates a live compiled ruleset against a money-out event.
 * Also computes the exact `facts` map for all built-in facts and features referenced by enabled rules.
 */
export function evaluateRuleset(
  ruleset: CompiledRuleset,
  event: EventEnvelope,
  ctx: FactContext
): EvaluationResult {
  const factCache = new Map<string, FactValue>();

  // Compute all facts referenced by enabled rules first (so facts object is complete and deterministic)
  const referenced = extractReferencedFacts(ruleset);
  const facts: Record<string, FactValue> = {};
  for (const name of referenced) {
    const val = resolveFact(name, event, ctx, factCache);
    facts[name] = val === undefined ? null : val;
  }

  const ordered = sortRulesForEvaluation(ruleset.rules);
  const matched: CompiledRule[] = [];

  for (const rule of ordered) {
    if (evaluateCondition(rule.when, event, ctx, factCache)) {
      matched.push(rule);
      if (rule.stop) break;
    }
  }

  if (matched.length === 0) {
    return {
      decision: ruleset.default.decision,
      reason_codes: [ruleset.default.reason],
      matched_rules: [],
      shouldFreeze: false,
      facts,
    };
  }

  let finalDecision: Decision = "APPROVE";
  for (const r of matched) {
    if (DECISION_SEVERITY[r.then.decision] > DECISION_SEVERITY[finalDecision]) {
      finalDecision = r.then.decision;
    }
  }

  const reasons: ReasonCode[] = [];
  const seenReasons = new Set<ReasonCode>();
  for (const r of matched) {
    if (r.then.reason !== "NONE" && !seenReasons.has(r.then.reason)) {
      seenReasons.add(r.then.reason);
      reasons.push(r.then.reason);
    }
  }
  if (reasons.length === 0) {
    reasons.push("NONE");
  }

  const shouldFreeze =
    finalDecision === "DECLINE" &&
    matched.some((r) => r.then.decision === "DECLINE" && r.then.freeze === true);

  return {
    decision: finalDecision,
    reason_codes: reasons,
    matched_rules: matched.map((r) => r.id),
    shouldFreeze,
    facts,
  };
}
