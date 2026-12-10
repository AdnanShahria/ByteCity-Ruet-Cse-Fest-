import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { compileRuleset } from "../src/compiler/groqCompiler";
import { evaluateRuleset } from "../src/engine/evaluator";
import type { EventEnvelope, HistoryEntry, RulesetInput } from "../src/types";
import { parseDhakaTimestamp } from "../src/utils/canonical";

function loadGroqKey(): string {
  try {
    const content = readFileSync(resolve(process.cwd(), ".dev.vars"), "utf8");
    const m = /^GROQ_API_KEY=(.+)$/m.exec(content);
    if (m) return m[1]!.trim();
  } catch {
    // fallback to env
  }
  const envKey = process.env["GROQ_API_KEY"];
  if (!envKey) throw new Error("GROQ_API_KEY missing");
  return envKey;
}

describe("Groq Compiler Stress Test (12 Hard §1.7 English Rules)", () => {
  it("compiles all 12 hard edge-case English rules accurately in parallel", async () => {
    const apiKey = loadGroqKey();

    const rulesetInput: RulesetInput = {
      version: "STRESS-1",
      default: { decision: "APPROVE", reason: "NONE" },
      rules: [
        {
          id: "S-01-OUTCOME-FIRST-NOT",
          priority: 1,
          enabled: true,
          text: "Decline it as a social engineering scam and keep checking the rest when it is not the case that both the event city equals the customer's home city and the customer is aged 60 or more.",
        },
        {
          id: "S-02-TYPE-MISMATCH",
          priority: 2,
          enabled: true,
          text: "If whether the payee is new equals the number 1, then decline it as an account takeover and freeze the account, and don't check any further rules.",
        },
        {
          id: "S-03-SINGLE-NOT-IN",
          priority: 3,
          enabled: true,
          text: "If the merchant's country is none of these: \"BD\", hold it for the analysts as card testing, and keep checking the rest.",
        },
        {
          id: "S-04-EMPTY-IN",
          priority: 4,
          enabled: true,
          text: "If the transfer rail is one of an empty list of values, which is never true, decline it as mule activity, and don't check any further rules.",
        },
        {
          id: "S-05-EMPTY-ALL",
          priority: 5,
          enabled: true,
          text: "If all of an empty list of conditions are met, which is always true, approve it with no fraud reason, and keep checking the rest.",
        },
        {
          id: "S-06-BANGLA-CONTAINS",
          priority: 6,
          enabled: true,
          text: "If the memo contains any of these, ignoring case: \"জরুরি\", \"bkash fee\", hold it for the analysts as a social engineering scam, and keep checking the rest.",
        },
        {
          id: "S-07-UNKNOWN-WINDOW",
          priority: 7,
          enabled: true,
          text: "If the account has made 3 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 12 minutes before this one, decline it as mule activity, and don't check any further rules.",
        },
        {
          id: "S-08-SUM-30M-INC",
          priority: 8,
          enabled: true,
          text: "If the sum of outgoing payment amounts (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 30 minutes before this event, including the current event, is 100000 Taka or more, hold it for the analysts as dormant reactivation, and keep checking the rest.",
        },
        {
          id: "S-09-IS-MISSING",
          priority: 9,
          enabled: true,
          text: "If the customer's latest SIM swap is missing or null, approve it with no fraud reason, and keep checking the rest.",
        },
        {
          id: "S-10-ENUMS-ELDERLY-RTGS",
          priority: 10,
          enabled: true,
          text: "If the customer segment is elderly customers and the transfer is sent by RTGS and the amount is more than 25000 Taka, hold it for the analysts as a social engineering scam, and keep checking the rest.",
        },
        {
          id: "S-11-PAYERS-VS-SENDERS",
          priority: 11,
          enabled: true,
          text: "If the number of different accounts that transferred to this same payee account in the 60 minutes before this event, not counting the current event, is at least 3, decline it as mule activity and freeze the account, and don't check any further rules.",
        },
        {
          id: "S-12-NEGATIVE-NUMBER",
          priority: 12,
          enabled: true,
          text: "If the customer's account balance before this event is less than -5 Taka, decline it as card testing, and don't check any further rules.",
        },
      ],
    };

    const compiled = await compileRuleset(rulesetInput, { apiKey });
    expect(compiled.rules.length).toBe(12);

    const byId = new Map(compiled.rules.map((r) => [r.id, r]));

    // S-01: DECLINE SOCIAL_ENGINEERING_SCAM, freeze=false, stop=false
    expect(byId.get("S-01-OUTCOME-FIRST-NOT")!.then).toEqual({
      decision: "DECLINE",
      reason: "SOCIAL_ENGINEERING_SCAM",
      freeze: false,
    });
    expect(byId.get("S-01-OUTCOME-FIRST-NOT")!.stop).toBe(false);

    // S-02: Type mismatch preserved (number 1) -> must NOT match a new counterparty transfer!
    const transferNew: EventEnvelope = {
      session_id: "STRESS",
      seq: 2,
      type: "TRANSFER",
      ts: "2026-12-10T23:00:00+06:00",
      received_at: "2026-12-10T23:00:00+06:00",
      customer: {
        id: "C-1",
        segment: "ELDERLY",
        age_band: "60+",
        account_age_days: 500,
        last_active_days: 1,
        avg_monthly_out: 20000,
        home_geo: "Dhaka",
      },
      account_id: "A-1",
      amount: 30000,
      rail: "RTGS",
      device_id: "D-1",
      geo: "Dhaka",
      counterparty: {
        account_id: "X-1",
        bank: "EBL",
        name: "Payee",
        first_seen: null,
      },
      memo: "এটা জরুরি",
    };

    const s02Res = evaluateRuleset(
      { version: "T", default: { decision: "APPROVE", reason: "NONE" }, rules: [byId.get("S-02-TYPE-MISMATCH")!] },
      transferNew,
      { availableBalance: 100000, confirmedFraudPayees: new Set(), history: [] }
    );
    expect(s02Res.matched_rules).toEqual([]);

    // S-03: single-element not_in ["BD"]
    const s03 = byId.get("S-03-SINGLE-NOT-IN")!;
    expect(s03.when).toEqual({ fact: "event.merchant.country", op: "not_in", value: ["BD"] });

    // S-04: empty list in [] -> never matches
    const s04Res = evaluateRuleset(
      { version: "T", default: { decision: "APPROVE", reason: "NONE" }, rules: [byId.get("S-04-EMPTY-IN")!] },
      transferNew,
      { availableBalance: 100000, confirmedFraudPayees: new Set(), history: [] }
    );
    expect(s04Res.matched_rules).toEqual([]);

    // S-05: empty all [] -> always matches
    const s05Res = evaluateRuleset(
      { version: "T", default: { decision: "DECLINE", reason: "NONE" }, rules: [byId.get("S-05-EMPTY-ALL")!] },
      transferNew,
      { availableBalance: 100000, confirmedFraudPayees: new Set(), history: [] }
    );
    expect(s05Res.matched_rules).toEqual(["S-05-EMPTY-ALL"]);
    expect(s05Res.decision).toBe("APPROVE");

    // S-06: Bangla contains_any
    const s06Res = evaluateRuleset(
      { version: "T", default: { decision: "APPROVE", reason: "NONE" }, rules: [byId.get("S-06-BANGLA-CONTAINS")!] },
      transferNew,
      { availableBalance: 100000, confirmedFraudPayees: new Set(), history: [] }
    );
    expect(s06Res.matched_rules).toEqual(["S-06-BANGLA-CONTAINS"]);

    // S-07: Unknown 12m window MUST NOT match even with 3 earlier outgoing payments in 10m!
    const history3: HistoryEntry[] = [1, 2, 3].map((i) => ({
      seq: i + 1,
      epochSec: parseDhakaTimestamp("2026-12-10T22:55:00+06:00")!.epochSec,
      event: { ...transferNew, seq: i + 1, ts: "2026-12-10T22:55:00+06:00" },
    }));
    const s07Res = evaluateRuleset(
      { version: "T", default: { decision: "APPROVE", reason: "NONE" }, rules: [byId.get("S-07-UNKNOWN-WINDOW")!] },
      { ...transferNew, seq: 10 },
      { availableBalance: 100000, confirmedFraudPayees: new Set(), history: history3 }
    );
    expect(s07Res.matched_rules).toEqual([]);
    expect(s07Res.facts).toEqual({});

    // S-08: must pick f.out_sum_30m_inc
    expect(JSON.stringify(byId.get("S-08-SUM-30M-INC")!.when)).toContain("f.out_sum_30m_inc");

    // S-09: is_missing on f.mins_since_sim_swap -> matches when no SIM swap
    const s09Res = evaluateRuleset(
      { version: "T", default: { decision: "HOLD", reason: "NONE" }, rules: [byId.get("S-09-IS-MISSING")!] },
      transferNew,
      { availableBalance: 100000, confirmedFraudPayees: new Set(), history: [] }
    );
    expect(s09Res.matched_rules).toEqual(["S-09-IS-MISSING"]);

    // S-10: ELDERLY + RTGS + amount > 25000 -> matches transferNew (30000)
    const s10Res = evaluateRuleset(
      { version: "T", default: { decision: "APPROVE", reason: "NONE" }, rules: [byId.get("S-10-ENUMS-ELDERLY-RTGS")!] },
      transferNew,
      { availableBalance: 100000, confirmedFraudPayees: new Set(), history: [] }
    );
    expect(s10Res.matched_rules).toEqual(["S-10-ENUMS-ELDERLY-RTGS"]);

    // S-11: must pick f.payers_60m (not f.senders_to_cp_60m)
    expect(JSON.stringify(byId.get("S-11-PAYERS-VS-SENDERS")!.when)).toContain("f.payers_60m");
    expect(byId.get("S-11-PAYERS-VS-SENDERS")!.then.freeze).toBe(true);

    // S-12: negative number -5
    expect(JSON.stringify(byId.get("S-12-NEGATIVE-NUMBER")!.when)).toContain("-5");
  });
});
