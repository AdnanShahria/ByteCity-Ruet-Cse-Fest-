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

const COMPILER_CACHE_VERSION = "nw-compiler-v2:";
const MAX_COMPILE_CONCURRENCY = 4;

/**
 * Unambiguous canonical aliases for exact-same-window/meaning misnamed facts
 * occasionally emitted by LLMs (e.g. wrong prefix or slight count/cnt spelling).
 * Never alias non-existent windows (like f.out_count_12m) so unknown concepts remain missing.
 */
export const FACT_ALIAS_MAP: Record<string, string> = {
  "f.mins_since_beneficiary_add": "counterparty.mins_since_beneficiary_add",
  "event.counterparty.mins_since_beneficiary_add": "counterparty.mins_since_beneficiary_add",
  "event.counterparty.is_new": "counterparty.is_new",
  "f.counterparty.is_new": "counterparty.is_new",
  "event.counterparty.first_seen_days": "counterparty.first_seen_days",
  "event.counterparty.confirmed_fraud": "counterparty.confirmed_fraud",
  "event.account.balance": "account.balance",
  "event.txn.hour": "txn.hour",
  "event.txn.geo_is_home": "txn.geo_is_home",
  "event.txn.amount_pct_of_monthly_avg": "txn.amount_pct_of_monthly_avg",
  "f.failed_logins_25m": "f.failed_25m",
  "f.dev_failed_logins_30m": "f.dev_fail_30m",
  "f.device_fail_30m": "f.dev_fail_30m",
  "f.device_failed_logins_30m": "f.dev_fail_30m",
  "f.out_count_60m": "f.out_cnt_60m",
  "f.card_count_5m": "f.card_cnt_5m",
  "f.card_txn_5m": "f.card_cnt_5m",
  "f.card_5m": "f.card_cnt_5m",
  "f.card_cnt_10m": "f.card_count_10m",
  "f.card_txn_10m": "f.card_count_10m",
  "f.card_10m": "f.card_count_10m",
  "f.card_count_15m": "f.card_txn_15m",
  "f.card_cnt_15m": "f.card_txn_15m",
  "f.card_15m": "f.card_txn_15m",
  "f.card_count_30m": "f.card_30m",
  "f.card_cnt_30m": "f.card_30m",
  "f.card_txn_30m": "f.card_30m",
  "f.small_card_count_10m": "f.small_card_10m",
  "f.small_card_cnt_10m": "f.small_card_10m",
  "f.small_card_txn_10m": "f.small_card_10m",
  "f.out_new_90m": "f.out_new_sum_90m",
  "f.new_out_sum_90m": "f.out_new_sum_90m",
  "f.transfer_new_sum_90m": "f.out_new_sum_90m",
  "f.mins_since_failed_login": "f.mins_since_fail",
  "f.mins_since_password_reset": "f.mins_since_reset",
  "f.mins_since_outgoing": "f.mins_since_out",
};

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Normalizes unambiguous fact aliases in place across a raw condition AST.
 */
export function normalizeConditionAliases(node: unknown): void {
  if (!isPlainObj(node)) return;
  if ("all" in node && Array.isArray(node["all"])) {
    for (const child of node["all"]) normalizeConditionAliases(child);
    return;
  }
  if ("any" in node && Array.isArray(node["any"])) {
    for (const child of node["any"]) normalizeConditionAliases(child);
    return;
  }
  if ("not" in node) {
    normalizeConditionAliases(node["not"]);
    return;
  }
  if ("fact" in node && typeof node["fact"] === "string") {
    const mapped = FACT_ALIAS_MAP[node["fact"]];
    if (mapped) {
      node["fact"] = mapped;
    }
  }
}

function collectConditionLeaves(
  node: ConditionNode,
  out: Array<{ fact: string; op: Operator; value: unknown }>
): void {
  if ("all" in node) {
    for (const child of node.all) collectConditionLeaves(child, out);
  } else if ("any" in node) {
    for (const child of node.any) collectConditionLeaves(child, out);
  } else if ("not" in node) {
    collectConditionLeaves(node.not, out);
  } else {
    out.push(node);
  }
}

/**
 * Repairs the LLM quirk where `contains any of these, ignoring case: ""`
 * (or single-element `""` in/not_in) is compiled as `[]` instead of `[""]`.
 */
export function repairEmptyStringListQuirk(node: ConditionNode, ruleText: string): void {
  if ("all" in node) {
    for (const child of node.all) repairEmptyStringListQuirk(child, ruleText);
    return;
  }
  if ("any" in node) {
    for (const child of node.any) repairEmptyStringListQuirk(child, ruleText);
    return;
  }
  if ("not" in node) {
    repairEmptyStringListQuirk(node.not, ruleText);
    return;
  }

  if (!Array.isArray(node.value) || node.value.length > 0) return;

  if (
    node.op === "contains_any" &&
    /contains\s+any\s+of\s+these[^.]*""/i.test(ruleText) &&
    !/contains\s+any\s+of\s+an\s+empty\s+list/i.test(ruleText)
  ) {
    node.value = [""];
    return;
  }

  if (
    (node.op === "in" || node.op === "not_in") &&
    !/\bempty\s+list\b/i.test(ruleText) &&
    /(?:one|none)\s+of(?:\s+these)?:\s*""/i.test(ruleText)
  ) {
    node.value = [""];
  }
}

function leafHasExactValue(
  leaves: ReadonlyArray<{ fact: string; op: Operator; value: unknown }>,
  expected: number | string
): boolean {
  for (const leaf of leaves) {
    if (typeof leaf.value === typeof expected && leaf.value === expected) {
      return true;
    }
    if (Array.isArray(leaf.value)) {
      for (const item of leaf.value) {
        if (typeof item === typeof expected && item === expected) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Validates key semantic invariants of a compiled rule against the source English text
 * so known LLM traps are caught on the primary attempt and corrected in fallback.
 */
export function validateSemanticsAgainstText(
  body: CompiledRuleBody,
  ruleText: string
): string | null {
  const leaves: Array<{ fact: string; op: Operator; value: unknown }> = [];
  collectConditionLeaves(body.when, leaves);

  const hasFact = (name: string) => leaves.some((l) => l.fact === name);

  // BUG-02: Device-scoped 30m failed logins must map to f.dev_fail_30m, not f.failed_logins_30m
  if (
    hasFact("f.failed_logins_30m") &&
    !hasFact("f.dev_fail_30m") &&
    /(?:failed\s+logins?[^.]{0,80}same\s+device|logins?\s*(?:\(LOGIN\)\s*)?(?:on|of|from)\s+(?:the\s+)?same\s+device[^.]{0,80}(?:failed|success\s+equals\s+false)|same\s+device[^.]{0,80}failed\s+logins?)/i.test(
      ruleText
    )
  ) {
    return "Rule asks for failed logins on the same device in 30 minutes: use 'f.dev_fail_30m', NOT 'f.failed_logins_30m'.";
  }

  // BUG-05: Strict typed literals ("the number N", "the string \"S\"")
  const numRe = /\bthe\s+number\s+(-?\d+)\b/gi;
  let numMatch: RegExpExecArray | null;
  while ((numMatch = numRe.exec(ruleText)) !== null) {
    const expectedNum = Number(numMatch[1]);
    if (!leafHasExactValue(leaves, expectedNum)) {
      return `Text specifies 'the number ${expectedNum}', so the compiled condition must use JSON number ${expectedNum} (never boolean true/false or a string).`;
    }
  }

  const strRe = /\bthe\s+string\s+"([^"]*)"/gi;
  let strMatch: RegExpExecArray | null;
  while ((strMatch = strRe.exec(ruleText)) !== null) {
    const expectedStr = strMatch[1]!;
    if (!leafHasExactValue(leaves, expectedStr)) {
      return `Text specifies 'the string "${expectedStr}"', so the compiled condition must use JSON string "${expectedStr}".`;
    }
  }

  // Safety net if AST fell back to any unrecognized/unknown fact
  const textNoOutgoingList = ruleText.replace(
    /\(?\s*(?:a\s+)?transfers?,\s*MFS\s+cash-?outs?,\s*card\s+payments?\s+or\s+bill\s+payments?\s*\)?/gi,
    ""
  );

  if (
    /(?:added[^.]{0,60}\bbeneficiary\b|\bbeneficiary\b[^.]{0,60}\badded\b)/i.test(ruleText) &&
    /\bminutes?\b/i.test(ruleText) &&
    !hasFact("counterparty.mins_since_beneficiary_add")
  ) {
    return "Minutes since customer last added this payee as a beneficiary must use built-in fact 'counterparty.mins_since_beneficiary_add'.";
  }

  if (
    /(?:(?:fail(?:ed)?\s+(?:to\s+)?log\s*ins?|log\s*ins?[^,.;]{0,50}success\s+equals\s+false)[^,.;]{0,70}\b25\s+minutes?\b|\b25\s+minutes?\b[^,.;]{0,70}(?:fail(?:ed)?\s+(?:to\s+)?log\s*ins?|success\s+equals\s+false))/i.test(
      ruleText
    ) &&
    !hasFact("f.failed_25m")
  ) {
    return "Customer failed logins in 25 minutes must use feature 'f.failed_25m'.";
  }

  if (
    /\b10\s+minutes?\b/i.test(textNoOutgoingList) &&
    /\bcard\b/i.test(textNoOutgoingList) &&
    /(?:at\s+most\s+100|no\s+more\s+than\s+100|100(?:\s+Taka)?\s+or\s+less|small\s+card)/i.test(
      textNoOutgoingList
    ) &&
    !hasFact("f.small_card_10m")
  ) {
    return "Small card payments (amount <= 100) of the same card in 10 minutes must use feature 'f.small_card_10m'.";
  }

  if (
    /\b90\s+minutes?\b/i.test(textNoOutgoingList) &&
    /(?:sum|total)[^.]{0,60}\btransfers\b[^.]{0,80}(?:never\s+paid\s+before|first_seen\s+is\s+missing|new\s+payees?)/i.test(
      textNoOutgoingList
    ) &&
    !hasFact("f.out_new_sum_90m")
  ) {
    return "Sum of earlier transfers of the same account to new payees in 90 minutes must use feature 'f.out_new_sum_90m'.";
  }

  if (
    /\b60\s+minutes?\b/i.test(ruleText) &&
    /\b(?:different|distinct)\b/i.test(ruleText) &&
    /\bpayee\b[^.]{0,120}(?:not\s+counting|does\s+not\s+count|doesn't\s+count)/i.test(ruleText) &&
    !hasFact("f.payers_60m")
  ) {
    return "Distinct accounts transferring to the same payee in 60 minutes (current event does NOT count) must use feature 'f.payers_60m'.";
  }

  // Deterministic §1.7 stop & freeze guards
  if (/don['’]t\s+check\s+any\s+further\s+rules/i.test(ruleText) && body.stop !== true) {
    return "Text says 'don't check any further rules', so 'stop' must be true.";
  }
  if (/keep\s+checking\s+the\s+rest/i.test(ruleText) && body.stop !== false) {
    return "Text says 'keep checking the rest', so 'stop' must be false.";
  }
  if (
    /\bfreeze\s+the\s+account\b/i.test(ruleText) &&
    body.then.decision === "DECLINE" &&
    body.then.freeze !== true
  ) {
    return "Text says 'and freeze the account' on a DECLINE rule, so 'then.freeze' must be true.";
  }
  if (!/\bfreeze\s+the\s+account\b/i.test(ruleText) && body.then.freeze === true) {
    return "Text does NOT say 'freeze the account', so 'then.freeze' must be false.";
  }

  return null;
}

function validateCondition(
  node: unknown,
  depth: number,
  allowUnknownPrefixes: boolean
): string | null {
  if (depth > 8) return "Condition nesting too deep";
  if (!isPlainObj(node)) return "Condition node must be an object";

  const nodeKinds =
    ("all" in node ? 1 : 0) +
    ("any" in node ? 1 : 0) +
    ("not" in node ? 1 : 0) +
    ("fact" in node ? 1 : 0);
  if (nodeKinds > 1) {
    return "Condition node must have exactly one of 'all', 'any', 'not', or 'fact'";
  }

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

  normalizeConditionAliases(raw["when"]);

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

async function fetchGroqWithRetry(
  apiKey: string,
  payload: Record<string, unknown>,
  timeoutMs: number
): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 100) {
      throw new Error("Groq request budget exhausted");
    }
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(remaining),
    });

    if (res.ok) return res;

    const retryable = res.status === 429 || res.status >= 500;
    const retryAfterHeader = res.headers.get("retry-after");
    const errText = await res.text().catch(() => "");
    const timeLeft = deadline - Date.now();
    if (!retryable || attempt === maxAttempts - 1 || timeLeft <= 500) {
      throw new Error(`Groq HTTP ${res.status}: ${errText.slice(0, 300)}`);
    }

    let delayMs = 250 * (attempt + 1);
    if (retryAfterHeader) {
      const parsedSec = Number(retryAfterHeader);
      if (Number.isFinite(parsedSec) && parsedSec > 0) {
        delayMs = Math.ceil(parsedSec * 1000);
      }
    }
    const clampedDelay = Math.min(delayMs, Math.max(0, timeLeft - 400));
    if (clampedDelay > 0) {
      await new Promise((r) => setTimeout(r, clampedDelay));
    }
  }
  throw new Error("Groq request failed after retry");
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

  const res = await fetchGroqWithRetry(apiKey, payload, timeoutMs);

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

  let body: CompiledRuleBody;
  const validated = validateCompiledRuleBody(parsed, false);
  if (validated.ok) {
    body = validated.body;
  } else if (allowUnknownPrefixesFallback) {
    const relaxed = validateCompiledRuleBody(parsed, true);
    if (!relaxed.ok) {
      throw new Error(relaxed.error);
    }
    body = relaxed.body;
  } else {
    throw new Error(validated.error);
  }

  repairEmptyStringListQuirk(body.when, ruleText);

  if (!allowUnknownPrefixesFallback) {
    const semanticErr = validateSemanticsAgainstText(body, ruleText);
    if (semanticErr) {
      throw new Error(semanticErr);
    }
  }

  return body;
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
  const textHash = await sha256Hex(COMPILER_CACHE_VERSION + rule.text);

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
    const body = await callGroqCompile(opts.apiKey, primary, rule.text, null, 3800, false);
    l1RuleCache.set(textHash, body);
    opts.cacheStore?.set(textHash, body);
    return { id: rule.id, priority: rule.priority, enabled: rule.enabled, ...body };
  } catch (err) {
    lastErr = err instanceof Error ? err.message : String(err);
  }

  // Fallback attempt with error feedback (allows intentional unknown prefixes to gracefully resolve to missing)
  try {
    const body = await callGroqCompile(opts.apiKey, fallback, rule.text, lastErr, 3000, true);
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
 * Compiles all enabled rules in a ruleset with bounded concurrency using L1/L2 cache + Groq Structured Output.
 */
export async function compileRuleset(
  ruleset: RulesetInput,
  opts: CompileOptions
): Promise<CompiledRuleset> {
  const enabledRules = ruleset.rules.filter((r) => r.enabled);
  const compiledEnabled = new Array<CompiledRule>(enabledRules.length);
  let nextIdx = 0;

  const workerCount = Math.min(MAX_COMPILE_CONCURRENCY, enabledRules.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= enabledRules.length) break;
        compiledEnabled[idx] = await compileSingleRule(enabledRules[idx]!, opts);
      }
    })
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
