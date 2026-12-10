import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { compileRuleset } from "../src/compiler/groqCompiler";
import { processEventInOrder, type SessionEngineState } from "../src/engine/pipeline";
import type {
  AccountState,
  CompiledRuleset,
  DecideSuccessBody,
  EventEnvelope,
  RulesetInput,
  SessionConfig,
} from "../src/types";

interface Night0Delivery {
  event: EventEnvelope;
  wave: string;
  block?: number;
  status: number;
  body: DecideSuccessBody;
}

interface Night0File {
  night: string;
  waves: Array<{ kind: string; order: number[] }>;
  deliveries: Night0Delivery[];
}

function loadGroqKeyFromDevVars(): string | null {
  try {
    const content = readFileSync(resolve(process.cwd(), ".dev.vars"), "utf8");
    const m = /^GROQ_API_KEY=(.+)$/m.exec(content);
    return m ? m[1]!.trim() : null;
  } catch {
    return process.env["GROQ_API_KEY"] ?? null;
  }
}

function loadNight0(): Night0File {
  const raw = readFileSync(
    resolve(process.cwd(), "problem-set/Night_Watch_Night_0.json"),
    "utf8"
  );
  return JSON.parse(raw) as Night0File;
}

function runReplay(
  deliveries: Night0Delivery[],
  rulesetMap: Map<number, CompiledRuleset>
) {
  // Sort by seq to simulate DO ordering reconstruction
  const ordered = deliveries.slice().sort((a, b) => a.event.seq - b.event.seq);
  const startEvent = ordered[0]!.event;
  const cfg = startEvent["config"] as SessionConfig;

  const accounts = new Map<string, AccountState>();
  for (const a of cfg.accounts) {
    accounts.set(a.account_id, {
      account_id: a.account_id,
      customer_id: a.customer_id,
      balance: a.balance,
      reserved: 0,
      frozen: false,
    });
  }

  const state: SessionEngineState = {
    accounts,
    holds: new Map(),
    hourlyHolds: new Map(),
    confirmedFraudPayees: new Set(),
    history: [],
    holdCapacityPerHour: cfg.hold_capacity_per_hour,
    liveRuleset: rulesetMap.get(startEvent.seq)!,
  };

  for (const d of ordered) {
    if (d.event.type === "RULES_UPDATE") {
      state.liveRuleset = rulesetMap.get(d.event.seq)!;
    }
    const outcome = processEventInOrder(d.event, state);
    expect(outcome.http.status).toBe(d.status);

    const actual = outcome.http.body as DecideSuccessBody;
    expect(actual.decision).toBe(d.body.decision);
    expect(actual.reason_codes).toEqual(d.body.reason_codes);
    expect(actual.matched_rules).toEqual(d.body.matched_rules);
    expect(actual.actions).toEqual(d.body.actions);
    if (d.body.balance_after !== undefined) {
      expect(actual.balance_after).toBe(d.body.balance_after);
    }
    if (d.body.facts !== undefined) {
      expect(actual.facts).toEqual(d.body.facts);
    }
  }
}

describe("Night 0 (P-03) Exact Replay", () => {
  it("matches every expected response field-by-field with reference compiled rules", () => {
    const night0 = loadNight0();
    const rulesetMap = new Map<number, CompiledRuleset>();

    rulesetMap.set(1, {
      version: "R-1",
      default: { decision: "APPROVE", reason: "NONE" },
      rules: [
        {
          id: "R-ATO-02",
          priority: 10,
          enabled: true,
          when: {
            all: [
              { fact: "f.mins_since_sim_swap", op: "lte", value: 60 },
              { fact: "counterparty.is_new", op: "eq", value: true },
              {
                any: [
                  { fact: "event.amount", op: "gte", value: 50000 },
                  { fact: "f.out_count_10m", op: "gte", value: 1 },
                ],
              },
            ],
          },
          then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true },
          stop: true,
        },
      ],
    });

    rulesetMap.set(5, {
      version: "R-2",
      default: { decision: "APPROVE", reason: "NONE" },
      rules: [
        {
          id: "R-ATO-02",
          priority: 10,
          enabled: true,
          when: {
            all: [
              { fact: "f.mins_since_sim_swap", op: "lte", value: 60 },
              { fact: "counterparty.is_new", op: "eq", value: true },
              {
                any: [
                  { fact: "event.amount", op: "gte", value: 50000 },
                  { fact: "f.out_count_10m", op: "gte", value: 1 },
                ],
              },
            ],
          },
          then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true },
          stop: true,
        },
        {
          id: "R-ATO-03",
          priority: 20,
          enabled: true,
          when: {
            all: [
              { fact: "f.failed_logins_45m", op: "gte", value: 2 },
              { fact: "f.mins_since_sim_swap", op: "lte", value: 60 },
            ],
          },
          then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
          stop: false,
        },
      ],
    });

    runReplay(night0.deliveries, rulesetMap);
  });

  it("compiles Night 0 English rules live via Groq API and matches Night 0 100%", async () => {
    const apiKey = loadGroqKeyFromDevVars();
    if (!apiKey) {
      throw new Error("GROQ_API_KEY missing in .dev.vars");
    }

    const night0 = loadNight0();
    const rulesetMap = new Map<number, CompiledRuleset>();

    for (const d of night0.deliveries) {
      if (d.event.type === "SESSION_START") {
        const cfg = d.event["config"] as SessionConfig;
        const compiled = await compileRuleset(cfg.rules, { apiKey });
        rulesetMap.set(d.event.seq, compiled);
      } else if (d.event.type === "RULES_UPDATE") {
        const rules = d.event["rules"] as RulesetInput;
        const compiled = await compileRuleset(rules, { apiKey });
        rulesetMap.set(d.event.seq, compiled);
      }
    }

    runReplay(night0.deliveries, rulesetMap);
  });
});
