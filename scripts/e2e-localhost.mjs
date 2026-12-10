import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const BASE_URL = process.env.BASE_URL ?? "http://127.0.0.1:8787";

async function postDecide(payload) {
  const t0 = performance.now();
  const res = await fetch(`${BASE_URL}/decide`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
  const ms = performance.now() - t0;
  const body = await res.json();
  return { status: res.status, body, ms };
}

async function waitForHealth() {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.status === 200) {
        const json = await res.json();
        assert.deepEqual(json, { status: "ok" });
        return;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Server did not become healthy in time");
}

async function testNight0Live() {
  console.log("\n[1/4] Replaying Night_Watch_Night_0.json against localhost Worker + live Groq...");
  const night0 = JSON.parse(
    readFileSync(resolve(process.cwd(), "problem-set/Night_Watch_Night_0.json"), "utf8")
  );

  // Send SESSION_START (seq 1) alone first as grader does
  const d0 = night0.deliveries[0];
  const r0 = await postDecide(d0.event);
  assert.equal(r0.status, d0.status);
  assert.deepEqual(r0.body, d0.body);
  console.log(`  seq 1 (${d0.event.type}) -> ${r0.status} in ${r0.ms.toFixed(1)} ms`);

  // seq 2
  const d1 = night0.deliveries[1];
  const r1 = await postDecide(d1.event);
  assert.equal(r1.status, d1.status);
  assert.deepEqual(r1.body, d1.body);
  console.log(`  seq 2 (${d1.event.type}) -> ${r1.status} in ${r1.ms.toFixed(1)} ms`);

  // Out-of-order wave: send delivery[2] (seq 3) and delivery[3] (seq 4) in order [4, 3] concurrently (50ms stagger)
  const seq3Deliv = night0.deliveries[2];
  const seq4Deliv = night0.deliveries[3];
  const p4 = postDecide(seq4Deliv.event);
  await new Promise((r) => setTimeout(r, 50));
  const p3 = postDecide(seq3Deliv.event);

  const [r4, r3] = await Promise.all([p4, p3]);
  assert.equal(r4.status, seq4Deliv.status);
  assert.deepEqual(r4.body, seq4Deliv.body);
  assert.equal(r3.status, seq3Deliv.status);
  assert.deepEqual(r3.body, seq3Deliv.body);
  console.log(
    `  OOO wave [4, 3] -> seq 4 (${r4.ms.toFixed(1)} ms), seq 3 (${r3.ms.toFixed(1)} ms)`
  );

  // seq 5 (RULES_UPDATE), seq 6 (TRANSFER), seq 7 (SESSION_END)
  for (let i = 4; i < night0.deliveries.length; i++) {
    const d = night0.deliveries[i];
    const r = await postDecide(d.event);
    assert.equal(r.status, d.status);
    assert.equal(r.body.decision, d.body.decision);
    assert.deepEqual(r.body.reason_codes, d.body.reason_codes);
    assert.deepEqual(r.body.matched_rules, d.body.matched_rules);
    assert.deepEqual(r.body.actions, d.body.actions);
    if (d.body.balance_after !== undefined) {
      assert.equal(r.body.balance_after, d.body.balance_after);
    }
    if (d.body.facts !== undefined) {
      assert.deepEqual(r.body.facts, d.body.facts);
    }
    console.log(`  seq ${d.event.seq} (${d.event.type}) -> ${r.status} ${r.body.decision} in ${r.ms.toFixed(1)} ms`);
  }
}

async function testConcurrencyBurst() {
  console.log("\n[2/4] Testing 25-request concurrency burst on one account (balance=10000, each=1000)...");
  const sid = `CONC-${Date.now()}`;
  const start = await postDecide({
    session_id: sid,
    seq: 1,
    type: "SESSION_START",
    ts: "2026-12-10T22:00:00+06:00",
    received_at: "2026-12-10T22:00:00+06:00",
    config: {
      night_start: "2026-12-10T22:00:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 1500,
      accounts: [{ account_id: "A-CONC", customer_id: "C-CONC", balance: 10000 }],
      rules: {
        version: "R-CONC",
        default: { decision: "APPROVE", reason: "NONE" },
        rules: [],
      },
    },
  });
  assert.equal(start.status, 200);

  const requests = [];
  for (let seq = 2; seq <= 26; seq++) {
    const sec = String(seq).padStart(2, "0");
    const ts = `2026-12-10T22:01:${sec}+06:00`;
    requests.push(
      postDecide({
        session_id: sid,
        seq,
        type: "BILL_PAY",
        ts,
        received_at: ts,
        customer: {
          id: "C-CONC",
          segment: "GENERAL",
          age_band: "26-35",
          account_age_days: 100,
          last_active_days: 1,
          avg_monthly_out: 10000,
          home_geo: "Dhaka",
        },
        account_id: "A-CONC",
        amount: 1000,
        biller_category: "ELECTRICITY",
      })
    );
  }

  const results = await Promise.all(requests);
  const approved = results.filter((r) => r.body.decision === "APPROVE").length;
  const insufficient = results.filter(
    (r) => r.body.decision === "DECLINE" && r.body.reason_codes[0] === "INSUFFICIENT_FUNDS"
  ).length;
  assert.equal(approved, 10);
  assert.equal(insufficient, 15);
  assert.equal(results[24].body.balance_after, 0);
  console.log(`  25 concurrent requests resolved cleanly: ${approved} APPROVED, ${insufficient} INSUFFICIENT_FUNDS, final balance=0`);
}

async function testGapTimeoutIdempotencyAndErrors() {
  console.log("\n[3/4] Testing gap timeout (1500ms), late STALE_SEQ (409), duplicate idempotency, and PAYLOAD_MISMATCH...");
  const sid = `GAP-${Date.now()}`;
  const start = await postDecide({
    session_id: sid,
    seq: 1,
    type: "SESSION_START",
    ts: "2026-12-10T22:00:00+06:00",
    received_at: "2026-12-10T22:00:00+06:00",
    config: {
      night_start: "2026-12-10T22:00:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 1500,
      accounts: [{ account_id: "A-GAP", customer_id: "C-GAP", balance: 5000 }],
      rules: { version: "G-1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
    },
  });
  assert.equal(start.status, 200);

  // Skip seq=2, send seq=3
  const bill3 = {
    session_id: sid,
    seq: 3,
    type: "BILL_PAY",
    ts: "2026-12-10T22:05:00+06:00",
    received_at: "2026-12-10T22:05:00+06:00",
    customer: {
      id: "C-GAP",
      segment: "GENERAL",
      age_band: "26-35",
      account_age_days: 100,
      last_active_days: 1,
      avg_monthly_out: 5000,
      home_geo: "Dhaka",
    },
    account_id: "A-GAP",
    amount: 1000,
    biller_category: "GAS",
  };
  const r3 = await postDecide(bill3);
  assert.equal(r3.status, 200);
  assert.equal(r3.body.decision, "APPROVE");
  assert.equal(r3.body.balance_after, 4000);
  assert.ok(r3.ms >= 1400 && r3.ms < 4000, `Expected ~1500ms wait, got ${r3.ms}ms`);
  console.log(`  seq 3 waited ${r3.ms.toFixed(1)} ms for dropped seq 2 and proceeded`);

  // Late arrival of dropped seq=2 => 409 STALE_SEQ
  const late2 = await postDecide({ ...bill3, seq: 2, ts: "2026-12-10T22:02:00+06:00", received_at: "2026-12-10T22:02:00+06:00" });
  assert.equal(late2.status, 409);
  assert.equal(late2.body.error, "STALE_SEQ");

  // Duplicate seq=3 => identical cached 200 response
  const dup3 = await postDecide(bill3);
  assert.equal(dup3.status, 200);
  assert.deepEqual(dup3.body, r3.body);

  // Payload mismatch on seq=3 => 409 PAYLOAD_MISMATCH
  const mismatch3 = await postDecide({ ...bill3, amount: 2000 });
  assert.equal(mismatch3.status, 409);
  assert.equal(mismatch3.body.error, "PAYLOAD_MISMATCH");

  // Payload mismatch on seq=3 with tampered account_id => MUST be 409 PAYLOAD_MISMATCH (not 400 UNKNOWN_ACCOUNT)
  const mismatchAcc3 = await postDecide({ ...bill3, account_id: "A-TAMPERED" });
  assert.equal(mismatchAcc3.status, 409);
  assert.equal(mismatchAcc3.body.error, "PAYLOAD_MISMATCH");

  // Validation checks
  const malformed = await postDecide("{bad json");
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error, "MALFORMED_JSON");

  const unknownAcc = await postDecide({ ...bill3, seq: 4, account_id: "A-NOPE" });
  assert.equal(unknownAcc.status, 400);
  assert.equal(unknownAcc.body.error, "UNKNOWN_ACCOUNT");
  console.log("  409 STALE_SEQ, duplicate idempotency, 409 PAYLOAD_MISMATCH, 400 errors all passed");
}

async function testSessionIsolation() {
  console.log("\n[4/5] Testing parallel multi-session isolation...");
  const makeStart = (sid, bal) =>
    postDecide({
      session_id: sid,
      seq: 1,
      type: "SESSION_START",
      ts: "2026-12-10T22:00:00+06:00",
      received_at: "2026-12-10T22:00:00+06:00",
      config: {
        night_start: "2026-12-10T22:00:00+06:00",
        night_end: "2026-12-11T04:00:00+06:00",
        hold_capacity_per_hour: 5,
        gap_timeout_ms: 1500,
        accounts: [{ account_id: "A-SHARED-NAME", customer_id: "C-1", balance: bal }],
        rules: { version: "ISO", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
      },
    });

  const sA = `ISO-A-${Date.now()}`;
  const sB = `ISO-B-${Date.now()}`;
  await Promise.all([makeStart(sA, 5000), makeStart(sB, 20000)]);

  const pay = (sid, amount) =>
    postDecide({
      session_id: sid,
      seq: 2,
      type: "BILL_PAY",
      ts: "2026-12-10T22:05:00+06:00",
      received_at: "2026-12-10T22:05:00+06:00",
      customer: {
        id: "C-1",
        segment: "GENERAL",
        age_band: "26-35",
        account_age_days: 100,
        last_active_days: 1,
        avg_monthly_out: 10000,
        home_geo: "Dhaka",
      },
      account_id: "A-SHARED-NAME",
      amount,
      biller_category: "WATER",
    });

  const [rA, rB] = await Promise.all([pay(sA, 1000), pay(sB, 3000)]);
  assert.equal(rA.body.balance_after, 4000);
  assert.equal(rB.body.balance_after, 17000);
  console.log("  Sessions isolated cleanly (A balance_after=4000, B balance_after=17000)");
}

async function testReport1BugRegressions() {
  console.log("\n[5/5] Testing BUG-07 (huge seq 9999999999999), BUG-01 (beneficiary_add), and BUG-06 (empty contains_any)...");

  // 1) BUG-07: huge seq gap skip without hang/crash
  const sidHuge = `HUGE-${Date.now()}`;
  const startHuge = await postDecide({
    session_id: sidHuge,
    seq: 1,
    type: "SESSION_START",
    ts: "2026-12-10T22:00:00+06:00",
    received_at: "2026-12-10T22:00:00+06:00",
    config: {
      night_start: "2026-12-10T22:00:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 1500,
      accounts: [{ account_id: "A-HUGE", customer_id: "C-HUGE", balance: 10000 }],
      rules: { version: "H-1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
    },
  });
  assert.equal(startHuge.status, 200);

  const loginHuge = await postDecide({
    session_id: sidHuge,
    seq: 9999999999999,
    type: "LOGIN",
    ts: "2026-12-10T22:05:00+06:00",
    received_at: "2026-12-10T22:05:00+06:00",
    customer: {
      id: "C-HUGE",
      segment: "GENERAL",
      age_band: "26-35",
      account_age_days: 100,
      last_active_days: 1,
      avg_monthly_out: 10000,
      home_geo: "Dhaka",
    },
    device_id: "D-1",
    geo: "Dhaka",
    success: true,
  });
  assert.equal(loginHuge.status, 200);
  assert.equal(loginHuge.body.decision, "ACK");
  assert.ok(loginHuge.ms >= 1400 && loginHuge.ms < 4500, `Expected ~1.5s gap skip, got ${loginHuge.ms}ms`);

  const stale2 = await postDecide({
    session_id: sidHuge,
    seq: 2,
    type: "SIM_SWAP",
    ts: "2026-12-10T22:01:00+06:00",
    received_at: "2026-12-10T22:01:00+06:00",
    customer: {
      id: "C-HUGE",
      segment: "GENERAL",
      age_band: "26-35",
      account_age_days: 100,
      last_active_days: 1,
      avg_monthly_out: 10000,
      home_geo: "Dhaka",
    },
  });
  assert.equal(stale2.status, 409);
  assert.equal(stale2.body.error, "STALE_SEQ");

  const nextHuge = await postDecide({
    session_id: sidHuge,
    seq: 10000000000000,
    type: "SESSION_END",
    ts: "2026-12-10T22:06:00+06:00",
    received_at: "2026-12-10T22:06:00+06:00",
  });
  assert.equal(nextHuge.status, 200);
  assert.equal(nextHuge.body.decision, "ACK");

  // 2) BUG-01 + BUG-06 live E2E
  const sidRules = `BUGS-${Date.now()}`;
  const startRules = await postDecide({
    session_id: sidRules,
    seq: 1,
    type: "SESSION_START",
    ts: "2026-12-10T22:00:00+06:00",
    received_at: "2026-12-10T22:00:00+06:00",
    config: {
      night_start: "2026-12-10T22:00:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 1500,
      accounts: [{ account_id: "A-BUG", customer_id: "C-BUG", balance: 100000 }],
      rules: {
        version: "BUGS-E2E",
        default: { decision: "APPROVE", reason: "NONE" },
        rules: [
          {
            id: "B4-BEN",
            priority: 1,
            enabled: true,
            text: "If the full minutes since this customer last added this payee as a beneficiary are 30 or less, decline it as a social engineering scam and don't check any further rules.",
          },
          {
            id: "R-EMPTY-CONTAINS",
            priority: 2,
            enabled: true,
            text: 'If the memo contains any of these, ignoring case: "", hold it for the analysts as a social engineering scam and keep checking the rest.',
          },
        ],
      },
    },
  });
  assert.equal(startRules.status, 200);

  const cust = {
    id: "C-BUG",
    segment: "GENERAL",
    age_band: "26-35",
    account_age_days: 100,
    last_active_days: 1,
    avg_monthly_out: 10000,
    home_geo: "Dhaka",
  };

  const benAdd = await postDecide({
    session_id: sidRules,
    seq: 2,
    type: "BENEFICIARY_ADD",
    ts: "2026-12-10T22:05:00+06:00",
    received_at: "2026-12-10T22:05:00+06:00",
    customer: cust,
    beneficiary: { account_id: "X-BEN-1", bank: "DBBL", name: "Payee" },
  });
  assert.equal(benAdd.status, 200);

  const txBen = await postDecide({
    session_id: sidRules,
    seq: 3,
    type: "TRANSFER",
    ts: "2026-12-10T22:25:00+06:00",
    received_at: "2026-12-10T22:25:00+06:00",
    customer: cust,
    account_id: "A-BUG",
    amount: 5000,
    rail: "NPSB",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: { account_id: "X-BEN-1", bank: "DBBL", name: "Payee", first_seen: null },
    memo: "ok",
  });
  assert.equal(txBen.status, 200);
  assert.equal(txBen.body.decision, "DECLINE");
  assert.deepEqual(txBen.body.matched_rules, ["B4-BEN"]);
  assert.equal(txBen.body.facts["counterparty.mins_since_beneficiary_add"], 20);

  const txEmptyOk = await postDecide({
    session_id: sidRules,
    seq: 4,
    type: "TRANSFER",
    ts: "2026-12-10T22:26:00+06:00",
    received_at: "2026-12-10T22:26:00+06:00",
    customer: cust,
    account_id: "A-BUG",
    amount: 1000,
    rail: "NPSB",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: { account_id: "X-OTHER", bank: "DBBL", name: "Other", first_seen: null },
    memo: "",
  });
  assert.equal(txEmptyOk.status, 200);
  assert.equal(txEmptyOk.body.decision, "HOLD");
  assert.deepEqual(txEmptyOk.body.matched_rules, ["R-EMPTY-CONTAINS"]);

  console.log("  BUG-07 huge seq gap skip, BUG-01 beneficiary_add, and BUG-06 empty contains_any all passed!");
}

async function main() {
  await waitForHealth();
  console.log(`Health check OK at ${BASE_URL}/health`);
  await testNight0Live();
  await testConcurrencyBurst();
  await testGapTimeoutIdempotencyAndErrors();
  await testSessionIsolation();
  await testReport1BugRegressions();
  console.log("\nALL E2E CHECKS PASSED!");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
