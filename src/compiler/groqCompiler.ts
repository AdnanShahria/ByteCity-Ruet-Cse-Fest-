import type {
  CompiledRule,
  CompiledRuleBody,
  CompiledRuleset,
  ConditionNode,
  Decision,
  Operator,
  RawRuleInput,
  RuleReason,
  RulesetInput,
} from "../types";
import { sha256Hex } from "../utils/canonical";
import {
  BUILTIN_FACT_NAMES,
  FEATURE_SPECS,
  KEYWORD_TABLE_PROMPT,
  VALID_DECISIONS,
  VALID_OPERATORS,
  VALID_REASONS,
} from "./keywordTable";

export class CompilationFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompilationFailedError";
  }
}

export interface RuleCacheStore {
  get(textHash: string): CompiledRuleBody | null;
  set(textHash: string, body: CompiledRuleBody): void;
}

const ALLOWED_EVENT_FIELDS = new Set<string>([
  "event.type",
  "event.amount",
  "event.account_id",
  "event.customer.id",
  "event.customer.segment",
  "event.customer.age_band",
  "event.customer.account_age_days",
  "event.customer.last_active_days",
  "event.customer.avg_monthly_out",
  "event.customer.home_geo",
  "event.geo",
  "event.device_id",
  "event.rail",
  "event.memo",
  "event.counterparty.account_id",
  "event.counterparty.bank",
  "event.counterparty.name",
  "event.counterparty.first_seen",
  "event.agent_id",
  "event.card_id",
  "event.merchant.id",
  "event.merchant.category",
  "event.merchant.country",
  "event.entry_mode",
  "event.biller_category",
  "event.source",
  "event.source_country",
  "event.success",
  "event.old_device_id",
  "event.new_device_id",
  "event.method",
  "event.beneficiary.account_id",
  "event.beneficiary.bank",
  "event.beneficiary.name",
  "event.ref_seq",
  "event.verdict",
]);

// Module-level L1 cache inside isolate
const l1RuleCache = new Map<string, CompiledRuleBody>();

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function validateCondition(
  node: unknown,
  depth: number,
  allowUnknownPrefixes: boolean
): string | null {
  if (depth > 8) return "Condition nesting too deep";
  if (!isPlainObj(node)) return "Condition node must be an object";

  if ("all" in node) {
    if (!Array.isArray(node["all"])) return "'all' must be an array";
    for (const child of node["all"]) {
      const err = validateCondition(child, depth + 1, allowUnknownPrefixes);
      if (err) return err;
    }
    return null;
  }

  if ("any" in node) {
    if (!Array.isArray(node["any"])) return "'any' must be an array";
    for (const child of node["any"]) {
      const err = validateCondition(child, depth + 1, allowUnknownPrefixes);
      if (err) return err;
    }
    return null;
  }

  if ("not" in node) {
    return validateCondition(node["not"], depth + 1, allowUnknownPrefixes);
  }

  if (!("fact" in node) || typeof node["fact"] !== "string" || node["fact"].length === 0) {
    return "Leaf condition missing string 'fact'";
  }
  const fact = node["fact"];

  if (!allowUnknownPrefixes) {
    // Prevent typos/hallucinations on official prefixes; unknown concepts must use "unknown.<slug>"
    if (fact.startsWith("f.") && !(fact in FEATURE_SPECS)) {
      return `Unknown feature '${fact}'. Use exact keyword from Keyword Table or 'unknown.<name>' if the concept/window is not defined.`;
    }
    if (
      (fact.startsWith("account.") ||
        fact.startsWith("txn.") ||
        fact.startsWith("counterparty.")) &&
      !BUILTIN_FACT_NAMES.has(fact)
    ) {
      return `Unknown built-in fact '${fact}'. Use exact keyword from Keyword Table or 'unknown.<name>'.`;
    }
    if (fact.startsWith("event.") && !ALLOWED_EVENT_FIELDS.has(fact)) {
      return `Unknown event field '${fact}'. Use exact keyword from Keyword Table or 'unknown.<name>'.`;
    }
  }

  if (!("op" in node) || typeof node["op"] !== "string") {
    return "Leaf condition missing string 'op'";
  }
  const op = node["op"] as Operator;
  if (!VALID_OPERATORS.has(op)) {
    return `Invalid operator '${node["op"]}'`;
  }

  const val = node["value"];
  switch (op) {
    case "is_missing":
      break;
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      if (typeof val !== "number" || !Number.isFinite(val)) {
        return `Operator '${op}' requires a finite numeric value`;
      }
      break;
    case "in":
    case "not_in":
      if (!Array.isArray(val)) {
        return `Operator '${op}' requires an array value`;
      }
      break;
    case "contains_any":
      if (!Array.isArray(val) || val.some((x) => typeof x !== "string")) {
        return "Operator 'contains_any' requires an array of strings";
      }
      break;
    case "eq":
    case "neq":
      if (
        val !== null &&
        typeof val !== "string" &&
        typeof val !== "number" &&
        typeof val !== "boolean"
      ) {
        return `Operator '${op}' requires primitive or null value`;
      }
      break;
  }

  return null;
}

export function validateCompiledRuleBody(
  raw: unknown,
  allowUnknownPrefixes = false
): { ok: true; body: CompiledRuleBody } | { ok: false; error: string } {
  if (!isPlainObj(raw)) return { ok: false, error: "Compiled rule must be a JSON object" };

  const condErr = validateCondition(raw["when"], 1, allowUnknownPrefixes);
  if (condErr) return { ok: false, error: condErr };

  if (!isPlainObj(raw["then"])) return { ok: false, error: "'then' must be an object" };
  const thenObj = raw["then"];
  const decision = thenObj["decision"] as Decision;
  const reason = thenObj["reason"] as RuleReason;

  if (!VALID_DECISIONS.has(decision)) {
    return { ok: false, error: `Invalid then.decision '${String(thenObj["decision"])}'` };
  }
  if (!VALID_REASONS.has(reason)) {
    return { ok: false, error: `Invalid then.reason '${String(thenObj["reason"])}'` };
  }

  let freeze = false;
  if ("freeze" in thenObj && thenObj["freeze"] !== undefined) {
    if (typeof thenObj["freeze"] !== "boolean") {
      return { ok: false, error: "'then.freeze' must be boolean" };
    }
    freeze = decision === "DECLINE" ? thenObj["freeze"] : false;
  }

  if (typeof raw["stop"] !== "boolean") {
    return { ok: false, error: "'stop' must be boolean" };
  }

  return {
    ok: true,
    body: {
      when: raw["when"] as ConditionNode,
      then: { decision, reason, freeze },
      stop: raw["stop"],
    },
  };
}

async function callGroqCompile(
  apiKey: string,
  model: string,
  ruleText: string,
  feedback: string | null,
  timeoutMs: number,
  allowUnknownPrefixesFallback = false
): Promise<CompiledRuleBody> {
  const userMessage = feedback
    ? `Compile this rule text to JSON:\n"${ruleText}"\n\nPrevious attempt failed validation: ${feedback}\nFix it and return ONLY the valid JSON object.`
    : `Compile this rule text to JSON:\n"${ruleText}"`;

  const payload: Record<string, unknown> = {
    model,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: KEYWORD_TABLE_PROMPT },
      { role: "user", content: userMessage },
    ],
  };

  if (model.startsWith("openai/gpt-oss")) {
    payload["reasoning_effort"] = "low";
  } else if (model.startsWith("qwen/")) {
    payload["reasoning_effort"] = "none";
  }

  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Groq HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }

  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = json.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("Groq returned empty content");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(`Groq returned invalid JSON: ${content.slice(0, 200)}`);
  }

  const validated = validateCompiledRuleBody(parsed, false);
  if (!validated.ok) {
    if (allowUnknownPrefixesFallback) {
      const relaxed = validateCompiledRuleBody(parsed, true);
      if (relaxed.ok) return relaxed.body;
    }
    throw new Error(validated.error);
  }

  return validated.body;
}

export interface CompileOptions {
  apiKey: string;
  primaryModel?: string;
  fallbackModel?: string;
  cacheStore?: RuleCacheStore;
}

async function compileSingleRule(
  rule: RawRuleInput,
  opts: CompileOptions
): Promise<CompiledRule> {
  const textHash = await sha256Hex(rule.text);

  const l1 = l1RuleCache.get(textHash);
  if (l1) {
    return {
      id: rule.id,
      priority: rule.priority,
      enabled: rule.enabled,
      ...l1,
    };
  }

  const l2 = opts.cacheStore?.get(textHash);
  if (l2) {
    l1RuleCache.set(textHash, l2);
    return {
      id: rule.id,
      priority: rule.priority,
      enabled: rule.enabled,
      ...l2,
    };
  }

  if (!opts.apiKey) {
    throw new CompilationFailedError("GROQ_API_KEY is not configured");
  }

  const primary = opts.primaryModel || "openai/gpt-oss-20b";
  const fallback = opts.fallbackModel || "openai/gpt-oss-120b";

  let lastErr: string | null = null;
  try {
    const body = await callGroqCompile(opts.apiKey, primary, rule.text, null, 4000, false);
    l1RuleCache.set(textHash, body);
    opts.cacheStore?.set(textHash, body);
    return { id: rule.id, priority: rule.priority, enabled: rule.enabled, ...body };
  } catch (err) {
    lastErr = err instanceof Error ? err.message : String(err);
  }

  // Fallback attempt with error feedback (allows intentional unknown prefixes to gracefully resolve to missing)
  try {
    const body = await callGroqCompile(opts.apiKey, fallback, rule.text, lastErr, 3200, true);
    l1RuleCache.set(textHash, body);
    opts.cacheStore?.set(textHash, body);
    return { id: rule.id, priority: rule.priority, enabled: rule.enabled, ...body };
  } catch (err2) {
    const msg2 = err2 instanceof Error ? err2.message : String(err2);
    throw new CompilationFailedError(
      `Failed to compile rule ${rule.id}: primary=[${lastErr}] fallback=[${msg2}]`
    );
  }
}

/**
 * Compiles all enabled rules in a ruleset in parallel using L1/L2 cache + Groq Structured Output.
 */
export async function compileRuleset(
  ruleset: RulesetInput,
  opts: CompileOptions
): Promise<CompiledRuleset> {
  const enabledRules = ruleset.rules.filter((r) => r.enabled);
  const compiledEnabled = await Promise.all(
    enabledRules.map((rule) => compileSingleRule(rule, opts))
  );

  return {
    version: ruleset.version,
    default: {
      decision: ruleset.default.decision,
      reason: ruleset.default.reason,
    },
    rules: compiledEnabled,
  };
}
