import { describe, expect, it } from "vitest";
import {
  repairEmptyStringListQuirk,
  validateCompiledRuleBody,
  validateSemanticsAgainstText,
} from "../src/compiler/groqCompiler";
import { evaluateRuleset } from "../src/engine/evaluator";
import { computeBuiltInFact, computeFeature } from "../src/engine/facts";
import { processEventInOrder, type SessionEngineState } from "../src/engine/pipeline";
import type {
  AccountState,
  CompiledRuleset,
  DecideSuccessBody,
  EventEnvelope,
  HistoryEntry,
} from "../src/types";
import { parseDhakaTimestamp } from "../src/utils/canonical";
import { validateRawEvent } from "../src/validation";

function makeCustomer(overrides: Record<string, unknown> = {}) {
  return {
    id: "C-1",
    segment: "SALARIED",
    age_band: "26-35",
    account_age_days: 500,
    last_active_days: 2,
    avg_monthly_out: 20000,
    home_geo: "Dhaka",
    ...overrides,
  };
}

function makeTransfer(
  seq: number,
  ts: string,
  overrides: Record<string, unknown> = {}
): EventEnvelope {
  return {
    session_id: "S-1",
    seq,
    type: "TRANSFER",
    ts,
    received_at: ts,
    customer: makeCustomer(),
    account_id: "A-1",
    amount: 5000,
    rail: "NPSB",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: {
      account_id: "X-9",
      bank: "BRAC",
      name: "Test",
      first_seen: null,
    },
    ...overrides,
  };
}

describe("Validation Matrix", () => {
  it("detects missing, invalid, unknown type, and ignores extra fields", () => {
    expect(validateRawEvent(null)).toEqual({ ok: false, status: 400, error: "MALFORMED_JSON" });
    expect(validateRawEvent([])).toEqual({ ok: false, status: 400, error: "MALFORMED_JSON" });

    expect(validateRawEvent({ seq: 1, type: "SESSION_END", ts: "2026-12-10T22:00:00+06:00", received_at: "2026-12-10T22:00:00+06:00" })).toEqual({
      ok: false,
      status: 400,
      error: "MISSING_FIELD",
    });

    expect(
      validateRawEvent({
        session_id: "S-1",
        seq: 1,
        type: "MAGIC_EVENT",
        ts: "2026-12-10T22:00:00+06:00",
        received_at: "2026-12-10T22:00:00+06:00",
      })
    ).toEqual({ ok: false, status: 400, error: "UNKNOWN_TYPE" });

    expect(
      validateRawEvent(makeTransfer(2, "2026-12-10T22:00:00Z")) // wrong timezone
    ).toEqual({ ok: false, status: 400, error: "INVALID_FIELD" });

    expect(
      validateRawEvent(makeTransfer(2, "2026-12-10T22:00:00+06:00", { amount: 0 }))
    ).toEqual({ ok: false, status: 400, error: "INVALID_FIELD" });

    // first_seen null is valid, absent key is MISSING_FIELD
    const validNullFirstSeen = validateRawEvent(
      makeTransfer(2, "2026-12-10T22:00:00+06:00", { memo: null, extra_ignored: 123 })
    );
    expect(validNullFirstSeen.ok).toBe(true);

    const missingFirstSeenKey = validateRawEvent(
      makeTransfer(2, "2026-12-10T22:00:00+06:00", {
        counterparty: { account_id: "X-1", bank: "DBBL", name: "X" },
      })
    );
    expect(missingFirstSeenKey).toEqual({ ok: false, status: 400, error: "MISSING_FIELD" });
  });
});

describe("Strict Operators, Types & Unknown Keywords", () => {
  it("enforces strict type rules, missing fact semantics, Unicode NFC contains_any, and empty lists", () => {
    const ev = makeTransfer(2, "2026-12-10T23:15:00+06:00", {
      memo: "জরুরি টাকা Send",
    });

    const ruleset: CompiledRuleset = {
      version: "T-1",
      default: { decision: "APPROVE", reason: "NONE" },
      rules: [
        {
          // boolean compared against number 1 => MUST be false
          id: "R-BOOL-NUM",
          priority: 1,
          enabled: true,
          when: { fact: "counterparty.is_new", op: "eq", value: 1 },
          then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: false },
          stop: true,
        },
        {
          // neq on missing fact => false, wrapped in not => true
          id: "R-NOT-MISSING-NEQ",
          priority: 2,
          enabled: true,
          when: {
            all: [
              { not: { fact: "unknown.risk_score", op: "neq", value: 50 } },
              { fact: "event.memo", op: "contains_any", value: ["জরুরি", "send"] },
              { fact: "event.rail", op: "not_in", value: [] },
            ],
          },
          then: { decision: "HOLD", reason: "SOCIAL_ENGINEERING_SCAM", freeze: false },
          stop: false,
        },
        {
          // Disabled rule must NOT contribute facts
          id: "R-DISABLED",
          priority: 3,
          enabled: false,
          when: { fact: "f.out_sum_60m", op: "gte", value: 1 },
          then: { decision: "DECLINE", reason: "MULE_ACTIVITY", freeze: true },
          stop: true,
        },
      ],
    };

    const res = evaluateRuleset(ruleset, ev, {
      availableBalance: 50000,
      confirmedFraudPayees: new Set(),
      history: [],
    });

    expect(res.decision).toBe("HOLD");
    expect(res.matched_rules).toEqual(["R-NOT-MISSING-NEQ"]);
    expect(res.reason_codes).toEqual(["SOCIAL_ENGINEERING_SCAM"]);
    // Only enabled built-in/keyword-table facts, NO event.*, NO unknown.*, NO disabled rule's f.out_sum_60m
    expect(res.facts).toEqual({
      "counterparty.is_new": true,
    });
  });
});

describe("Built-in Facts & Historical Features", () => {
  it("computes >32-bit pct, Dhaka calendar days, includeCurrent vs earlier-only, and last_memo", () => {
    const t0 = "2026-12-10T22:00:00+06:00";
    const t1 = "2026-12-10T22:10:00+06:00";
    const t2 = "2026-12-10T22:25:00+06:00";

    const ev0 = makeTransfer(2, t0, {
      amount: 1000,
      memo: "old memo",
      counterparty: { account_id: "X-9", bank: "B", name: "N", first_seen: "2026-12-01" },
    });
    const ev1 = makeTransfer(3, t1, {
      amount: 2000,
      memo: null, // latest earlier transfer has null memo => f.last_memo MUST be null!
      account_id: "A-2",
      counterparty: { account_id: "X-9", bank: "B", name: "N", first_seen: "2026-12-01" },
    });
    const ev2 = makeTransfer(4, t2, {
      amount: 5_000_000_000, // > 32-bit int
      customer: makeCustomer({ avg_monthly_out: 100 }),
      counterparty: { account_id: "X-9", bank: "B", name: "N", first_seen: "2026-12-01" },
    });

    const history: HistoryEntry[] = [
      { seq: 2, epochSec: parseDhakaTimestamp(t0)!.epochSec, event: ev0 },
      { seq: 3, epochSec: parseDhakaTimestamp(t1)!.epochSec, event: ev1 },
    ];

    expect(
      computeBuiltInFact("txn.amount_pct_of_monthly_avg", ev2, {
        availableBalance: 9_000_000_000,
        confirmedFraudPayees: new Set(),
        history,
      })
    ).toBe(5_000_000_000);

    expect(
      computeBuiltInFact("counterparty.first_seen_days", ev2, {
        availableBalance: 9_000_000_000,
        confirmedFraudPayees: new Set(),
        history,
      })
    ).toBe(9);

    // f.senders_to_cp_60m includes current event (A-1, A-2 -> 2 distinct)
    expect(computeFeature("f.senders_to_cp_60m", ev2, history)).toBe(2);
    // f.out_sum_30m_inc includes current event (1000 + 5_000_000_000 for A-1; A-2 excluded)
    expect(computeFeature("f.out_sum_30m_inc", ev2, history)).toBe(5_000_001_000);
    // f.out_sum_30m excludes current event (1000 for A-1)
    expect(computeFeature("f.out_sum_30m", ev2, history)).toBe(1000);

    // f.last_memo for A-2 (whose latest earlier transfer ev1 has memo: null) MUST be null
    const ev3 = makeTransfer(5, t2, { account_id: "A-2" });
    expect(computeFeature("f.last_memo", ev3, history)).toBeNull();
  });
});

describe("Bank Mechanics: INTERNAL holds, verdicts, freeze, and hold capacity", () => {
  it("handles INTERNAL transfer hold -> LEGIT credit vs FRAUD release & confirmed_fraud, freeze, and capacity overflow", () => {
    const accounts = new Map<string, AccountState>([
      ["A-1", { account_id: "A-1", customer_id: "C-1", balance: 10000, reserved: 0, frozen: false }],
      ["A-2", { account_id: "A-2", customer_id: "C-2", balance: 1000, reserved: 0, frozen: false }],
    ]);

    const ruleset: CompiledRuleset = {
      version: "B-1",
      default: { decision: "APPROVE", reason: "NONE" },
      rules: [
        {
          id: "R-HOLD-LARGE",
          priority: 10,
          enabled: true,
          when: { fact: "event.amount", op: "gte", value: 4000 },
          then: { decision: "HOLD", reason: "MULE_ACTIVITY", freeze: false },
          stop: true,
        },
      ],
    };

    const state: SessionEngineState = {
      accounts,
      holds: new Map(),
      hourlyHolds: new Map(),
      confirmedFraudPayees: new Set(),
      history: [],
      holdCapacityPerHour: 1,
      liveRuleset: ruleset,
    };

    // seq 2: INTERNAL transfer 4000 => HOLD (uses hour's 1/1 capacity; A-2 NOT credited yet)
    const r2 = processEventInOrder(
      makeTransfer(2, "2026-12-10T22:05:00+06:00", {
        amount: 4000,
        rail: "INTERNAL",
        counterparty: { account_id: "A-2", bank: "Byte City", name: "C2", first_seen: null },
      }),
      state
    );
    expect((r2.http.body as DecideSuccessBody).decision).toBe("HOLD");
    expect((r2.http.body as DecideSuccessBody).balance_after).toBe(6000);
    expect(accounts.get("A-2")!.balance).toBe(1000);

    // seq 3: another 4000 transfer in same hour => HOLD turned into APPROVE (HOLD_CAPACITY_EXCEEDED)
    const r3 = processEventInOrder(
      makeTransfer(3, "2026-12-10T22:10:00+06:00", {
        amount: 4000,
        rail: "INTERNAL",
        counterparty: { account_id: "A-2", bank: "Byte City", name: "C2", first_seen: null },
      }),
      state
    );
    const b3 = r3.http.body as DecideSuccessBody;
    expect(b3.decision).toBe("APPROVE");
    expect(b3.reason_codes).toEqual(["HOLD_CAPACITY_EXCEEDED"]);
    expect(b3.matched_rules).toEqual(["R-HOLD-LARGE"]);
    expect(b3.balance_after).toBe(2000);
    expect(accounts.get("A-2")!.balance).toBe(5000); // immediate internal credit

    // seq 4: ANALYST_VERDICT LEGIT on seq 2 => captures 4000 and credits A-2
    processEventInOrder(
      {
        session_id: "S-1",
        seq: 4,
        type: "ANALYST_VERDICT",
        ts: "2026-12-10T22:12:00+06:00",
        received_at: "2026-12-10T22:12:00+06:00",
        ref_seq: 2,
        verdict: "LEGIT",
      },
      state
    );
    expect(accounts.get("A-1")!.balance).toBe(2000);
    expect(accounts.get("A-1")!.reserved).toBe(0);
    expect(accounts.get("A-2")!.balance).toBe(9000);

    // seq 5: ANALYST_VERDICT FRAUD on seq 3 (already APPROVED) => marks A-2 as confirmed_fraud
    processEventInOrder(
      {
        session_id: "S-1",
        seq: 5,
        type: "ANALYST_VERDICT",
        ts: "2026-12-10T22:13:00+06:00",
        received_at: "2026-12-10T22:13:00+06:00",
        ref_seq: 3,
        verdict: "FRAUD",
      },
      state
    );
    expect(state.confirmedFraudPayees.has("A-2")).toBe(true);
  });

  it("rejects hallucinated feature names in AST validator", () => {
    const bad = validateCompiledRuleBody({
      when: { fact: "f.out_count_12m", op: "gte", value: 1 },
      then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
      stop: false,
    });
    expect(bad.ok).toBe(false);

    const goodUnknown = validateCompiledRuleBody({
      when: { fact: "unknown.out_count_12m", op: "gte", value: 1 },
      then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
      stop: false,
    });
    expect(goodUnknown.ok).toBe(true);

    // Relaxed fallback validation accepts unknown prefix when primary strict check fails
    const relaxedUnknown = validateCompiledRuleBody(
      {
        when: { fact: "f.out_count_12m", op: "gte", value: 1 },
        then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
        stop: false,
      },
      true
    );
    expect(relaxedUnknown.ok).toBe(true);
  });

  it("normalizes known fact aliases while still rejecting invalid windows", () => {
    const cases: Array<[string, string]> = [
      ["f.mins_since_beneficiary_add", "counterparty.mins_since_beneficiary_add"],
      ["f.failed_logins_25m", "f.failed_25m"],
      ["event.counterparty.is_new", "counterparty.is_new"],
      ["f.out_count_60m", "f.out_cnt_60m"],
      ["f.card_count_5m", "f.card_cnt_5m"],
    ];
    for (const [alias, canonical] of cases) {
      const res = validateCompiledRuleBody({
        when: { fact: alias, op: "gte", value: 1 },
        then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
        stop: false,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect((res.body.when as { fact: string }).fact).toBe(canonical);
      }
    }

    const badWindow = validateCompiledRuleBody({
      when: { fact: "f.out_count_12m", op: "gte", value: 1 },
      then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
      stop: false,
    });
    expect(badWindow.ok).toBe(false);
  });

  it("detects semantic traps in validateSemanticsAgainstText", () => {
    expect(
      validateSemanticsAgainstText(
        {
          when: { fact: "f.failed_logins_30m", op: "gte", value: 1 },
          then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
          stop: false,
        },
        "If the number of earlier failed logins on the same device in the 30 minutes before this event is 1 or more, hold it for the analysts as an account takeover and keep checking the rest."
      )
    ).toContain("f.dev_fail_30m");

    expect(
      validateSemanticsAgainstText(
        {
          when: { fact: "counterparty.is_new", op: "eq", value: true },
          then: { decision: "DECLINE", reason: "MULE_ACTIVITY", freeze: false },
          stop: true,
        },
        "If whether this is a transfer to a payee the customer has never paid before equals the number 1, decline it as mule activity and don't check any further rules."
      )
    ).toContain("number 1");

    expect(
      validateSemanticsAgainstText(
        {
          when: { fact: "event.amount", op: "eq", value: 7000 },
          then: { decision: "HOLD", reason: "MULE_ACTIVITY", freeze: false },
          stop: false,
        },
        'If the amount equals the string "7000", hold it for the analysts as mule activity and keep checking the rest.'
      )
    ).toContain('"7000"');
  });

  it("repairs contains_any empty string quirk while preserving true empty lists", () => {
    const cond1 = { fact: "event.memo", op: "contains_any" as const, value: [] };
    repairEmptyStringListQuirk(
      cond1,
      'If the memo contains any of these, ignoring case: "", hold it for the analysts as a social engineering scam and keep checking the rest.'
    );
    expect(cond1.value).toEqual([""]);

    const cond2 = { fact: "event.rail", op: "in" as const, value: [] };
    repairEmptyStringListQuirk(
      cond2,
      "If the transfer rail is one of an empty list of values, which is never true, decline it as mule activity, and don't check any further rules."
    );
    expect(cond2.value).toEqual([]);

    const compound = {
      all: [
        { fact: "event.rail", op: "in" as const, value: [] },
        { fact: "event.memo", op: "contains_any" as const, value: [] },
      ],
    };
    repairEmptyStringListQuirk(
      compound,
      'If the transfer rail is one of an empty list of values, which is never true, and the memo contains any of these, ignoring case: "", decline it as mule activity, and don\'t check any further rules.'
    );
    expect(compound.all[0]!.value).toEqual([]);
    expect(compound.all[1]!.value).toEqual([""]);
  });

  it("evaluates contains_any [''], mins_since_beneficiary_add, f.dev_fail_30m, f.failed_25m, and explicit null facts", () => {
    const tBen = "2026-12-10T22:00:00+06:00";
    const tFail = "2026-12-10T22:10:00+06:00";
    const tOldFail = "2026-12-10T21:40:00+06:00"; // 40m before tTxn (outside 25m/30m)
    const tTxn = "2026-12-10T22:20:00+06:00";

    const history: HistoryEntry[] = [
      {
        seq: 2,
        epochSec: parseDhakaTimestamp(tOldFail)!.epochSec,
        event: {
          session_id: "S-1",
          seq: 2,
          type: "LOGIN",
          ts: tOldFail,
          received_at: tOldFail,
          customer: makeCustomer(),
          device_id: "D-1",
          geo: "Dhaka",
          success: false,
        },
      },
      {
        seq: 3,
        epochSec: parseDhakaTimestamp(tBen)!.epochSec,
        event: {
          session_id: "S-1",
          seq: 3,
          type: "BENEFICIARY_ADD",
          ts: tBen,
          received_at: tBen,
          customer: makeCustomer(),
          beneficiary: { account_id: "X-9", bank: "BRAC", name: "Test" },
        },
      },
      {
        seq: 4,
        epochSec: parseDhakaTimestamp(tFail)!.epochSec,
        event: {
          session_id: "S-1",
          seq: 4,
          type: "LOGIN",
          ts: tFail,
          received_at: tFail,
          customer: makeCustomer(),
          device_id: "D-1",
          geo: "Dhaka",
          success: false,
        },
      },
    ];

    const ruleset: CompiledRuleset = {
      version: "R-BUGS",
      default: { decision: "APPROVE", reason: "NONE" },
      rules: [
        {
          id: "R-EMPTY-CONTAINS",
          priority: 1,
          enabled: true,
          when: { fact: "event.memo", op: "contains_any", value: [""] },
          then: { decision: "HOLD", reason: "SOCIAL_ENGINEERING_SCAM", freeze: false },
          stop: false,
        },
        {
          id: "R-BEN",
          priority: 2,
          enabled: true,
          when: { fact: "counterparty.mins_since_beneficiary_add", op: "lte", value: 30 },
          then: { decision: "DECLINE", reason: "SOCIAL_ENGINEERING_SCAM", freeze: false },
          stop: false,
        },
        {
          id: "R-DEV-FAIL",
          priority: 3,
          enabled: true,
          when: { fact: "f.dev_fail_30m", op: "gte", value: 1 },
          then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
          stop: false,
        },
        {
          id: "R-FAIL-25M",
          priority: 4,
          enabled: true,
          when: { fact: "f.failed_25m", op: "gte", value: 1 },
          then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
          stop: false,
        },
        {
          id: "R-SMALL-CARD",
          priority: 5,
          enabled: true,
          when: { fact: "f.small_card_10m", op: "gte", value: 2 },
          then: { decision: "HOLD", reason: "CARD_TESTING", freeze: false },
          stop: false,
        },
        {
          id: "R-IS-NEW-NUM",
          priority: 6,
          enabled: true,
          when: { fact: "counterparty.is_new", op: "eq", value: 1 },
          then: { decision: "DECLINE", reason: "MULE_ACTIVITY", freeze: false },
          stop: false,
        },
      ],
    };

    const transferOkMemo = makeTransfer(5, tTxn, { memo: "ok" });
    const resOk = evaluateRuleset(ruleset, transferOkMemo, {
      availableBalance: 50000,
      confirmedFraudPayees: new Set(),
      history,
    });
    expect(resOk.matched_rules).toEqual(["R-EMPTY-CONTAINS", "R-BEN", "R-DEV-FAIL", "R-FAIL-25M"]);
    expect(resOk.facts).toEqual({
      "counterparty.mins_since_beneficiary_add": 20,
      "f.dev_fail_30m": 1,
      "f.failed_25m": 1,
      "f.small_card_10m": null,
      "counterparty.is_new": true,
    });

    const transferEmptyMemo = makeTransfer(5, tTxn, { memo: "" });
    const resEmpty = evaluateRuleset(ruleset, transferEmptyMemo, {
      availableBalance: 50000,
      confirmedFraudPayees: new Set(),
      history,
    });
    expect(resEmpty.matched_rules).toContain("R-EMPTY-CONTAINS");

    const transferNullMemo = makeTransfer(5, tTxn, { memo: null });
    const resNull = evaluateRuleset(ruleset, transferNullMemo, {
      availableBalance: 50000,
      confirmedFraudPayees: new Set(),
      history,
    });
    expect(resNull.matched_rules).not.toContain("R-EMPTY-CONTAINS");

    const cardNoDevice: EventEnvelope = {
      session_id: "S-1",
      seq: 5,
      type: "CARD_TXN",
      ts: tTxn,
      received_at: tTxn,
      customer: makeCustomer(),
      account_id: "A-1",
      amount: 100,
      card_id: "CARD-1",
      entry_mode: "ONLINE",
      merchant: { id: "M-1", category: "GROCERY", country: "BD" },
    };
    const resCard = evaluateRuleset(ruleset, cardNoDevice, {
      availableBalance: 50000,
      confirmedFraudPayees: new Set(),
      history,
    });
    expect(resCard.matched_rules).toEqual(["R-FAIL-25M"]);
    expect(resCard.facts).toEqual({
      "counterparty.mins_since_beneficiary_add": null,
      "f.dev_fail_30m": null,
      "f.failed_25m": 1,
      "f.small_card_10m": 0,
      "counterparty.is_new": null,
    });
  });

  it("accepts large safe-integer seq like 9999999999999 and rejects >= Number.MAX_SAFE_INTEGER", () => {
    const validLarge = validateRawEvent({
      session_id: "S-1",
      seq: 9999999999999,
      type: "LOGIN",
      ts: "2026-12-10T22:00:00+06:00",
      received_at: "2026-12-10T22:00:00+06:00",
      customer: makeCustomer(),
      device_id: "D-1",
      geo: "Dhaka",
      success: true,
    });
    expect(validLarge.ok).toBe(true);

    const unsafeSeq = validateRawEvent({
      session_id: "S-1",
      seq: Number.MAX_SAFE_INTEGER,
      type: "LOGIN",
      ts: "2026-12-10T22:00:00+06:00",
      received_at: "2026-12-10T22:00:00+06:00",
      customer: makeCustomer(),
      device_id: "D-1",
      geo: "Dhaka",
      success: true,
    });
    expect(unsafeSeq).toEqual({ ok: false, status: 400, error: "INVALID_FIELD" });
  });

  it("enforces received_at >= ts while allowing equal or later received_at", () => {
    const earlierRec = validateRawEvent(
      makeTransfer(2, "2026-12-10T22:10:00+06:00", {
        received_at: "2026-12-10T22:09:59+06:00",
      })
    );
    expect(earlierRec).toEqual({ ok: false, status: 400, error: "INVALID_FIELD" });

    const equalRec = validateRawEvent(
      makeTransfer(2, "2026-12-10T22:10:00+06:00", {
        received_at: "2026-12-10T22:10:00+06:00",
      })
    );
    expect(equalRec.ok).toBe(true);

    const laterRec = validateRawEvent(
      makeTransfer(2, "2026-12-10T22:10:00+06:00", {
        received_at: "2026-12-10T22:10:05+06:00",
      })
    );
    expect(laterRec.ok).toBe(true);
  });

  it("does not false-positive in validateSemanticsAgainstText on compound rules and enforces stop/freeze", () => {
    // 1. f.out_count_10m + txn.amount_pct_of_monthly_avg >= 100
    expect(
      validateSemanticsAgainstText(
        {
          when: {
            all: [
              { fact: "f.out_count_10m", op: "gte", value: 1 },
              { fact: "txn.amount_pct_of_monthly_avg", op: "gte", value: 100 },
            ],
          },
          then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
          stop: false,
        },
        "If the number of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 10 minutes before this event is 1 or more, and the amount percentage of monthly average is 100 or more, hold it for the analysts as an account takeover and keep checking the rest."
      )
    ).toBeNull();

    // 2. f.out_sum_90m + counterparty.is_new
    expect(
      validateSemanticsAgainstText(
        {
          when: {
            all: [
              { fact: "f.out_sum_90m", op: "gte", value: 10000 },
              { fact: "counterparty.is_new", op: "eq", value: true },
            ],
          },
          then: { decision: "DECLINE", reason: "MULE_ACTIVITY", freeze: false },
          stop: true,
        },
        "If the sum of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 90 minutes before this event is 10000 or more, and it's a transfer to a payee they have never paid before, decline it as mule activity and don't check any further rules."
      )
    ).toBeNull();

    // 3. f.out_count_25m + f.mins_since_fail
    expect(
      validateSemanticsAgainstText(
        {
          when: {
            all: [
              { fact: "f.out_count_25m", op: "gte", value: 1 },
              { fact: "f.mins_since_fail", op: "lte", value: 40 },
            ],
          },
          then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
          stop: false,
        },
        "If the number of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 25 minutes before this event is 1 or more, and the minutes since the latest failed login is 40 or less, hold it for the analysts as an account takeover and keep checking the rest."
      )
    ).toBeNull();

    // 4. memo containing "beneficiary" + f.mins_since_sim_swap
    expect(
      validateSemanticsAgainstText(
        {
          when: {
            all: [
              { fact: "event.memo", op: "contains_any", value: ["beneficiary"] },
              { fact: "f.mins_since_sim_swap", op: "lte", value: 15 },
            ],
          },
          then: { decision: "HOLD", reason: "SOCIAL_ENGINEERING_SCAM", freeze: false },
          stop: false,
        },
        'If the memo contains any of these, ignoring case: "beneficiary", and the customer\'s SIM was swapped 15 minutes ago or less, hold it for the analysts as a social engineering scam and keep checking the rest.'
      )
    ).toBeNull();

    // 5. f.senders_to_cp_60m + f.out_count_10m ("does not count")
    expect(
      validateSemanticsAgainstText(
        {
          when: {
            all: [
              { fact: "f.senders_to_cp_60m", op: "gte", value: 2 },
              { fact: "f.out_count_10m", op: "gte", value: 1 },
            ],
          },
          then: { decision: "HOLD", reason: "MULE_ACTIVITY", freeze: false },
          stop: false,
        },
        "If the number of different accounts transferring to the same payee account in the 60 minutes before this event, including the current event, is 2 or more, and the number of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this event, which does not count the current event, is 1 or more, hold it for the analysts as mule activity and keep checking the rest."
      )
    ).toBeNull();

    // Catch wrong stop and freeze flags
    expect(
      validateSemanticsAgainstText(
        {
          when: { fact: "event.amount", op: "gte", value: 1000 },
          then: { decision: "DECLINE", reason: "MULE_ACTIVITY", freeze: false },
          stop: false,
        },
        "If the amount is 1000 or more, decline it as mule activity and don't check any further rules."
      )
    ).toContain("stop");

    expect(
      validateSemanticsAgainstText(
        {
          when: { fact: "event.amount", op: "gte", value: 1000 },
          then: { decision: "DECLINE", reason: "MULE_ACTIVITY", freeze: false },
          stop: true,
        },
        "If the amount is 1000 or more, decline it as mule activity and freeze the account, and don't check any further rules."
      )
    ).toContain("freeze");

    expect(
      validateSemanticsAgainstText(
        {
          when: { fact: "event.amount", op: "gte", value: 1000 },
          then: { decision: "DECLINE", reason: "MULE_ACTIVITY", freeze: true },
          stop: true,
        },
        "If the amount is 1000 or more, decline it as mule activity and don't check any further rules."
      )
    ).toContain("freeze");
  });
});

describe("Remaining Spec Coverage: Dhaka Midnight, History on Declines, Verdicts, Features & Operators", () => {
  it("handles Dhaka vs UTC midnight boundary, card_max_30m vs 120m, dev_big_60m, cust_amt_60m, and missing operators", () => {
    // 2026-12-11T00:05:00+06:00 is 2026-12-10T18:05:00Z (Dhaka calendar day = Dec 11, UTC = Dec 10)
    const midnightDhaka = "2026-12-11T00:05:00+06:00";
    const tPrior = "2026-12-10T23:50:00+06:00";

    const transferAtMidnight = makeTransfer(5, midnightDhaka, {
      amount: 10000,
      memo: "",
      counterparty: { account_id: "X-9", bank: "B", name: "N", first_seen: "2026-12-10" },
    });

    const history: HistoryEntry[] = [
      {
        seq: 2,
        epochSec: parseDhakaTimestamp(tPrior)!.epochSec,
        event: {
          session_id: "S-1",
          seq: 2,
          type: "LOGIN",
          ts: tPrior,
          received_at: tPrior,
          customer: makeCustomer(),
          device_id: "D-1",
          geo: "Dhaka",
          success: true,
        },
      },
      {
        seq: 3,
        epochSec: parseDhakaTimestamp(tPrior)!.epochSec,
        event: makeTransfer(3, tPrior, { amount: 9999 }), // < 10000: excluded from f.dev_big_60m, included in f.cust_amt_60m
      },
      {
        seq: 4,
        epochSec: parseDhakaTimestamp(tPrior)!.epochSec,
        event: makeTransfer(4, tPrior, { amount: 10000 }), // == 10000: included in f.dev_big_60m
      },
    ];

    expect(
      computeBuiltInFact("counterparty.first_seen_days", transferAtMidnight, {
        availableBalance: 50000,
        confirmedFraudPayees: new Set(),
        history,
      })
    ).toBe(1);
    expect(
      computeBuiltInFact("txn.hour", transferAtMidnight, {
        availableBalance: 50000,
        confirmedFraudPayees: new Set(),
        history,
      })
    ).toBe(0);

    expect(computeFeature("f.dev_big_60m", transferAtMidnight, history)).toBe(1);
    expect(computeFeature("f.cust_amt_60m", transferAtMidnight, history)).toBe(19999);

    const cardTxn: EventEnvelope = {
      session_id: "S-1",
      seq: 6,
      type: "CARD_TXN",
      ts: midnightDhaka,
      received_at: midnightDhaka,
      customer: makeCustomer(),
      account_id: "A-1",
      amount: 750,
      card_id: "CARD-99",
      entry_mode: "POS",
      merchant: { id: "M-1", category: "GROCERY", country: "BD" },
    };
    expect(computeFeature("f.card_max_30m", cardTxn, history)).toBeNull();
    expect(computeFeature("f.card_max_120m", cardTxn, history)).toBe(750);

    const ruleset: CompiledRuleset = {
      version: "OPS-1",
      default: { decision: "HOLD", reason: "CARD_TESTING" },
      rules: [
        {
          id: "R-ANY-EMPTY",
          priority: 1,
          enabled: true,
          when: { any: [] },
          then: { decision: "DECLINE", reason: "MULE_ACTIVITY", freeze: true },
          stop: true,
        },
        {
          id: "R-NOT-IN-MISSING",
          priority: 2,
          enabled: true,
          when: { fact: "event.merchant.country", op: "not_in", value: [] }, // missing on TRANSFER => false
          then: { decision: "DECLINE", reason: "CARD_TESTING", freeze: false },
          stop: true,
        },
        {
          id: "R-IS-MISSING-EMPTY-MEMO",
          priority: 3,
          enabled: true,
          when: { fact: "event.memo", op: "is_missing", value: null }, // "" is present => false
          then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: false },
          stop: true,
        },
        {
          id: "R-NOT-NEQ-MISSING",
          priority: 4,
          enabled: true,
          when: { not: { fact: "event.merchant.country", op: "neq", value: "BD" } }, // missing neq => false; not => true
          then: { decision: "APPROVE", reason: "SOCIAL_ENGINEERING_SCAM", freeze: false },
          stop: false,
        },
      ],
    };

    const evalTransfer = evaluateRuleset(ruleset, transferAtMidnight, {
      availableBalance: 50000,
      confirmedFraudPayees: new Set(),
      history,
    });
    expect(evalTransfer.decision).toBe("APPROVE");
    expect(evalTransfer.matched_rules).toEqual(["R-NOT-NEQ-MISSING"]);
    expect(evalTransfer.reason_codes).toEqual(["SOCIAL_ENGINEERING_SCAM"]);

    const evalCard = evaluateRuleset(ruleset, cardTxn, {
      availableBalance: 50000,
      confirmedFraudPayees: new Set(),
      history,
    });
    expect(evalCard.decision).toBe("DECLINE");
    expect(evalCard.matched_rules).toEqual(["R-NOT-IN-MISSING"]);
  });

  it("includes Step 2/3 declines in history, ignores dropped/future verdicts, and settles held INTERNAL transfer after freeze", () => {
    const accounts = new Map<string, AccountState>([
      ["A-1", { account_id: "A-1", customer_id: "C-1", balance: 5000, reserved: 0, frozen: false }],
      ["A-2", { account_id: "A-2", customer_id: "C-2", balance: 1000, reserved: 0, frozen: true }],
    ]);

    const ruleset: CompiledRuleset = {
      version: "VERDICT-1",
      default: { decision: "APPROVE", reason: "NONE" },
      rules: [
        {
          id: "R-HOLD-INTERNAL",
          priority: 1,
          enabled: true,
          when: { fact: "event.rail", op: "eq", value: "INTERNAL" },
          then: { decision: "HOLD", reason: "MULE_ACTIVITY", freeze: false },
          stop: true,
        },
      ],
    };

    const state: SessionEngineState = {
      accounts,
      holds: new Map(),
      hourlyHolds: new Map(),
      confirmedFraudPayees: new Set(),
      history: [],
      holdCapacityPerHour: 5,
      liveRuleset: ruleset,
    };

    // seq 2: HELD INTERNAL transfer A-1 -> A-2 (even though A-2 is frozen)
    const r2 = processEventInOrder(
      makeTransfer(2, "2026-12-10T22:05:00+06:00", {
        amount: 3000,
        rail: "INTERNAL",
        counterparty: { account_id: "A-2", bank: "Byte City", name: "C2", first_seen: null },
      }),
      state
    );
    expect((r2.http.body as DecideSuccessBody).decision).toBe("HOLD");

    // seq 3: INSUFFICIENT_FUNDS (Step 3 decline: available=2000 < 4000) still enters history!
    const r3 = processEventInOrder(
      makeTransfer(3, "2026-12-10T22:06:00+06:00", {
        amount: 4000,
        counterparty: { account_id: "X-INSUFF", bank: "DBBL", name: "Bad", first_seen: null },
      }),
      state
    );
    expect((r3.http.body as DecideSuccessBody).reason_codes).toEqual(["INSUFFICIENT_FUNDS"]);
    expect(computeFeature("f.out_count_10m", makeTransfer(4, "2026-12-10T22:07:00+06:00"), state.history)).toBe(2);

    // Freeze A-1, then Step 2 ACCOUNT_FROZEN also enters history
    accounts.get("A-1")!.frozen = true;
    const r4 = processEventInOrder(
      makeTransfer(4, "2026-12-10T22:07:00+06:00", {
        amount: 500,
        counterparty: { account_id: "X-FROZ", bank: "DBBL", name: "Froz", first_seen: null },
      }),
      state
    );
    expect((r4.http.body as DecideSuccessBody).reason_codes).toEqual(["ACCOUNT_FROZEN"]);
    expect(computeFeature("f.out_count_10m", makeTransfer(5, "2026-12-10T22:08:00+06:00"), state.history)).toBe(3);

    // seq 5: FRAUD verdict on seq 3 (INSUFFICIENT_FUNDS declined transfer) marks X-INSUFF as confirmed_fraud
    processEventInOrder(
      {
        session_id: "S-1",
        seq: 5,
        type: "ANALYST_VERDICT",
        ts: "2026-12-10T22:08:00+06:00",
        received_at: "2026-12-10T22:08:00+06:00",
        ref_seq: 3,
        verdict: "FRAUD",
      },
      state
    );
    expect(state.confirmedFraudPayees.has("X-INSUFF")).toBe(true);

    // seq 6: FRAUD verdict on dropped/future seq 99 is a complete no-op
    processEventInOrder(
      {
        session_id: "S-1",
        seq: 6,
        type: "ANALYST_VERDICT",
        ts: "2026-12-10T22:09:00+06:00",
        received_at: "2026-12-10T22:09:00+06:00",
        ref_seq: 99,
        verdict: "FRAUD",
      },
      state
    );
    expect(accounts.get("A-1")!.balance).toBe(5000);
    expect(accounts.get("A-1")!.reserved).toBe(3000);

    // seq 7: LEGIT verdict on held seq 2 captures A-1 and credits frozen A-2!
    processEventInOrder(
      {
        session_id: "S-1",
        seq: 7,
        type: "ANALYST_VERDICT",
        ts: "2026-12-10T22:10:00+06:00",
        received_at: "2026-12-10T22:10:00+06:00",
        ref_seq: 2,
        verdict: "LEGIT",
      },
      state
    );
    expect(accounts.get("A-1")!.balance).toBe(2000);
    expect(accounts.get("A-1")!.reserved).toBe(0);
    expect(accounts.get("A-2")!.balance).toBe(4000);
  });
});
