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
  }, 30_000);

  it("compiles all BUG-01..BUG-06 phrasings from test report 1 accurately via live Groq", async () => {
    const apiKey = loadGroqKey();

    const rulesetInput: RulesetInput = {
      version: "BUG-REPRO-1",
      default: { decision: "APPROVE", reason: "NONE" },
      rules: [
        {
          id: "B1-A",
          priority: 1,
          enabled: true,
          text: "If the full minutes since this customer last added this payee as a beneficiary are 30 or less, decline it as a social engineering scam and don't check any further rules.",
        },
        {
          id: "B1-B",
          priority: 2,
          enabled: true,
          text: "If Full minutes that had passed, when this event happened, since this customer last added this payee as a beneficiary is 30 or less, decline it as a social engineering scam and don't check any further rules.",
        },
        {
          id: "B1-C",
          priority: 3,
          enabled: true,
          text: "If the customer added this payee as a beneficiary 30 minutes ago or less, decline it as a social engineering scam and don't check any further rules.",
        },
        {
          id: "B2-DEV-FAIL",
          priority: 4,
          enabled: true,
          text: "If the number of earlier failed logins on the same device in the 30 minutes before this event is 1 or more, hold it for the analysts as an account takeover and keep checking the rest.",
        },
        {
          id: "B3-F25-A",
          priority: 5,
          enabled: true,
          text: "If the customer failed to log in 1 or more times in the 25 minutes before this event, hold it for the analysts as an account takeover and keep checking the rest.",
        },
        {
          id: "B3-F25-B",
          priority: 6,
          enabled: true,
          text: "If the number of earlier logins of the same customer whose success equals false in the 25 minutes before this event is 1 or more, hold it for the analysts as an account takeover and keep checking the rest.",
        },
        {
          id: "B4-SMALL-CARD",
          priority: 7,
          enabled: true,
          text: "If the number of earlier card payments of the same card whose amount is at most 100 in the 10 minutes before this event is 2 or more, hold it for the analysts as card testing and keep checking the rest.",
        },
        {
          id: "B4-OUT-NEW",
          priority: 8,
          enabled: true,
          text: "If the total amount of earlier transfers of the same account to payees never paid before in the 90 minutes before this event is 10000 or more, hold it for the analysts as mule activity and keep checking the rest.",
        },
        {
          id: "B5-BOOL-NUM1",
          priority: 9,
          enabled: true,
          text: "If whether this is a transfer to a payee the customer has never paid before equals the number 1, decline it as mule activity and don't check any further rules.",
        },
        {
          id: "B6-EMPTY-STR",
          priority: 10,
          enabled: true,
          text: 'If the memo contains any of these, ignoring case: "", hold it for the analysts as a social engineering scam and keep checking the rest.',
        },
      ],
    };

    const compiled = await compileRuleset(rulesetInput, { apiKey });
    expect(compiled.rules.length).toBe(10);
    const byId = new Map(compiled.rules.map((r) => [r.id, r]));

    expect(JSON.stringify(byId.get("B1-A")!.when)).toContain("counterparty.mins_since_beneficiary_add");
    expect(JSON.stringify(byId.get("B1-B")!.when)).toContain("counterparty.mins_since_beneficiary_add");
    expect(JSON.stringify(byId.get("B1-C")!.when)).toContain("counterparty.mins_since_beneficiary_add");
    expect(JSON.stringify(byId.get("B2-DEV-FAIL")!.when)).toContain("f.dev_fail_30m");
    expect(JSON.stringify(byId.get("B2-DEV-FAIL")!.when)).not.toContain("f.failed_logins_30m");
    expect(JSON.stringify(byId.get("B3-F25-A")!.when)).toContain("f.failed_25m");
    expect(JSON.stringify(byId.get("B3-F25-B")!.when)).toContain("f.failed_25m");
    expect(JSON.stringify(byId.get("B4-SMALL-CARD")!.when)).toContain("f.small_card_10m");
    expect(JSON.stringify(byId.get("B4-OUT-NEW")!.when)).toContain("f.out_new_sum_90m");
    expect(byId.get("B5-BOOL-NUM1")!.when).toEqual({
      fact: "counterparty.is_new",
      op: "eq",
      value: 1,
    });
    expect(byId.get("B6-EMPTY-STR")!.when).toEqual({
      fact: "event.memo",
      op: "contains_any",
      value: [""],
    });

    // End-to-end rule evaluation against compiled ruleset
    const benTs = "2026-12-10T22:00:00+06:00";
    const txnTs = "2026-12-10T22:20:00+06:00";
    const transferEvent: EventEnvelope = {
      session_id: "BUG-TEST",
      seq: 3,
      type: "TRANSFER",
      ts: txnTs,
      received_at: txnTs,
      customer: {
        id: "C-1",
        segment: "GENERAL",
        age_band: "26-35",
        account_age_days: 200,
        last_active_days: 1,
        avg_monthly_out: 20000,
        home_geo: "Dhaka",
      },
      account_id: "A-1",
      amount: 5000,
      rail: "NPSB",
      device_id: "D-1",
      geo: "Dhaka",
      counterparty: {
        account_id: "X-NEW",
        bank: "EBL",
        name: "Payee",
        first_seen: null,
      },
      memo: "ok",
    };

    const benHistory: HistoryEntry[] = [
      {
        seq: 2,
        epochSec: parseDhakaTimestamp(benTs)!.epochSec,
        event: {
          session_id: "BUG-TEST",
          seq: 2,
          type: "BENEFICIARY_ADD",
          ts: benTs,
          received_at: benTs,
          customer: transferEvent["customer"],
          beneficiary: { account_id: "X-NEW", bank: "EBL", name: "Payee" },
        },
      },
    ];

    const res = evaluateRuleset(compiled, transferEvent, {
      availableBalance: 100000,
      confirmedFraudPayees: new Set(),
      history: benHistory,
    });
    expect(res.decision).toBe("DECLINE");
    expect(res.matched_rules).toEqual(["B1-A"]);
    expect(res.facts["counterparty.mins_since_beneficiary_add"]).toBe(20);
    expect(res.facts["f.dev_fail_30m"]).toBe(0);
    expect(res.facts["f.failed_25m"]).toBe(0);
    expect(res.facts["f.small_card_10m"]).toBeNull();
    expect(res.facts["f.out_new_sum_90m"]).toBe(0);
    expect(res.facts["counterparty.is_new"]).toBe(true);

    // Test B5 + B6 directly
    const b5b6Res = evaluateRuleset(
      {
        version: "T",
        default: { decision: "APPROVE", reason: "NONE" },
        rules: [byId.get("B5-BOOL-NUM1")!, byId.get("B6-EMPTY-STR")!],
      },
      transferEvent,
      { availableBalance: 100000, confirmedFraudPayees: new Set(), history: [] }
    );
    expect(b5b6Res.decision).toBe("HOLD");
    expect(b5b6Res.matched_rules).toEqual(["B6-EMPTY-STR"]);
    expect(b5b6Res.facts["counterparty.is_new"]).toBe(true);
  }, 30_000);

  it("compiles event.type rules, confusable feature pairs, and compound false-positive guards via live Groq", async () => {
    const apiKey = loadGroqKey();

    const rulesetInput: RulesetInput = {
      version: "CONFUSABLE-1",
      default: { decision: "APPROVE", reason: "NONE" },
      rules: [
        {
          id: "C-EVT-TYPES",
          priority: 1,
          enabled: true,
          text: "If the event type is one of: card payment, MFS cash-out, bill payment, hold it for the analysts as card testing and keep checking the rest.",
        },
        {
          id: "C-SUM-30M-EXCL",
          priority: 2,
          enabled: true,
          text: "If the sum of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 30 minutes before this event, not counting the current event, is 50000 or more, hold it for the analysts as mule activity and keep checking the rest.",
        },
        {
          id: "C-SUM-30M-INC",
          priority: 3,
          enabled: true,
          text: "If the sum of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 30 minutes before this event, including the current event, is 50000 or more, hold it for the analysts as mule activity and keep checking the rest.",
        },
        {
          id: "C-LAST-MEMO",
          priority: 4,
          enabled: true,
          text: 'If the memo of the latest earlier transfer of the same account contains any of these, ignoring case: "gift", hold it for the analysts as a social engineering scam and keep checking the rest.',
        },
        {
          id: "C-LAST-OUT-MEMO",
          priority: 5,
          enabled: true,
          text: 'If the memo of the latest earlier transfer or MFS cash-out of the same account contains any of these, ignoring case: "cash", hold it for the analysts as mule activity and keep checking the rest.',
        },
        {
          id: "C-CARD-MAX-30-120",
          priority: 6,
          enabled: true,
          text: "If both the largest amount among earlier card payments of the same card in the 30 minutes before this event (not counting the current event) is 1000 or more and the largest amount among earlier card payments of the same card in the 120 minutes before this event (including the current event) is 5000 or more, decline it as card testing and don't check any further rules.",
        },
        {
          id: "C-DEV-PEOPLE-VS-DEVICES",
          priority: 7,
          enabled: true,
          text: "If the number of different customers among earlier logins or transfers of the same device in the 60 minutes before this event is 2 or more, or the number of different devices among earlier logins of the same customer in the 60 minutes before this event is 3 or more, hold it for the analysts as an account takeover and keep checking the rest.",
        },
        {
          id: "C-TRAP-OUT10-PCT100",
          priority: 8,
          enabled: true,
          text: "If the number of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 10 minutes before this event is 1 or more and the amount percentage of monthly average is 100 or more, hold it for the analysts as an account takeover and keep checking the rest.",
        },
        {
          id: "C-TRAP-OUT90-ISNEW",
          priority: 9,
          enabled: true,
          text: "If the sum of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 90 minutes before this event is 10000 or more and it's a transfer to a payee they have never paid before, decline it as mule activity and don't check any further rules.",
        },
      ],
    };

    const compiled = await compileRuleset(rulesetInput, { apiKey });
    expect(compiled.rules.length).toBe(9);
    const byId = new Map(compiled.rules.map((r) => [r.id, r]));

    expect(byId.get("C-EVT-TYPES")!.when).toEqual({
      fact: "event.type",
      op: "in",
      value: ["CARD_TXN", "MFS_CASHOUT", "BILL_PAY"],
    });
    expect(JSON.stringify(byId.get("C-SUM-30M-EXCL")!.when)).toContain('"f.out_sum_30m"');
    expect(JSON.stringify(byId.get("C-SUM-30M-INC")!.when)).toContain('"f.out_sum_30m_inc"');
    expect(JSON.stringify(byId.get("C-LAST-MEMO")!.when)).toContain('"f.last_memo"');
    expect(JSON.stringify(byId.get("C-LAST-OUT-MEMO")!.when)).toContain('"f.last_out_memo"');

    const cardMaxStr = JSON.stringify(byId.get("C-CARD-MAX-30-120")!.when);
    expect(cardMaxStr).toContain('"f.card_max_30m"');
    expect(cardMaxStr).toContain('"f.card_max_120m"');

    const devStr = JSON.stringify(byId.get("C-DEV-PEOPLE-VS-DEVICES")!.when);
    expect(devStr).toContain('"f.dev_people_60m"');
    expect(devStr).toContain('"f.devices_60m"');

    const trap1Str = JSON.stringify(byId.get("C-TRAP-OUT10-PCT100")!.when);
    expect(trap1Str).toContain('"f.out_count_10m"');
    expect(trap1Str).toContain('"txn.amount_pct_of_monthly_avg"');
    expect(trap1Str).not.toContain('"f.small_card_10m"');

    const trap2Str = JSON.stringify(byId.get("C-TRAP-OUT90-ISNEW")!.when);
    expect(trap2Str).toContain('"f.out_sum_90m"');
    expect(trap2Str).toContain('"counterparty.is_new"');
    expect(trap2Str).not.toContain('"f.out_new_sum_90m"');
  }, 30_000);
});
