import type {
  AccountState,
  CompiledRuleset,
  DecideHttpResult,
  DecideSuccessBody,
  EventEnvelope,
  FreezeAction,
  HistoryEntry,
  HoldRecord,
  Rail,
  ReasonCode,
  Verdict,
} from "../types";
import { parseDhakaTimestamp } from "../utils/canonical";
import { MONEY_IN_TYPES, MONEY_OUT_TYPES } from "../validation";
import { evaluateRuleset } from "./evaluator";
import type { FactValue } from "./facts";

export interface SessionEngineState {
  accounts: Map<string, AccountState>;
  holds: Map<number, HoldRecord>;
  hourlyHolds: Map<string, number>;
  confirmedFraudPayees: Set<string>;
  history: HistoryEntry[];
  holdCapacityPerHour: number;
  liveRuleset: CompiledRuleset;
}

export interface PipelineOutcome {
  http: DecideHttpResult;
  accountUpdates: AccountState[];
  holdUpsert?: HoldRecord;
  hourlyHoldUpdate?: { hourKey: string; count: number };
  newConfirmedFraudPayee?: string;
  historyEntry: HistoryEntry;
}

function ackResponse(): DecideHttpResult {
  return {
    status: 200,
    body: {
      decision: "ACK",
      reason_codes: ["NONE"],
      matched_rules: [],
      actions: [],
    },
  };
}

function formatFactsForExplanation(facts: Record<string, FactValue>): string {
  const entries = Object.entries(facts);
  if (entries.length === 0) return "none";
  return entries
    .map(([k, v]) => `${k}=${v === null ? "null" : String(v)}`)
    .join(", ");
}

/**
 * Pure deterministic execution of one validated, ordered event against the session's current state.
 * Mutates the passed in-memory SessionEngineState and returns deltas for atomic SQLite persistence.
 */
export function processEventInOrder(
  event: EventEnvelope,
  state: SessionEngineState
): PipelineOutcome {
  const parsedTs = parseDhakaTimestamp(event.ts)!;
  const historyEntry: HistoryEntry = {
    seq: event.seq,
    epochSec: parsedTs.epochSec,
    event,
  };

  // Non-money events
  if (!MONEY_IN_TYPES.has(event.type) && !MONEY_OUT_TYPES.has(event.type)) {
    let newConfirmedFraudPayee: string | undefined;
    let holdUpsert: HoldRecord | undefined;
    const accountUpdates: AccountState[] = [];

    if (event.type === "ANALYST_VERDICT") {
      const refSeq = event["ref_seq"] as number;
      const verdict = event["verdict"] as Verdict;

      const hold = state.holds.get(refSeq);
      if (hold && hold.status === "OPEN") {
        const sender = state.accounts.get(hold.account_id);
        if (sender) {
          if (verdict === "FRAUD") {
            sender.reserved -= hold.amount;
            hold.status = "RELEASED";
            accountUpdates.push({ ...sender });
            holdUpsert = { ...hold };
          } else {
            // LEGIT: capture reservation into final debit
            sender.reserved -= hold.amount;
            sender.balance -= hold.amount;
            hold.status = "CAPTURED";
            accountUpdates.push({ ...sender });
            holdUpsert = { ...hold };

            if (hold.rail === "INTERNAL" && hold.counterparty_account_id) {
              const receiver = state.accounts.get(hold.counterparty_account_id);
              if (receiver) {
                receiver.balance += hold.amount;
                accountUpdates.push({ ...receiver });
              }
            }
          }
        }
      }

      if (verdict === "FRAUD") {
        const refHistory = state.history.find((h) => h.seq === refSeq);
        if (refHistory && refHistory.event.type === "TRANSFER") {
          const cp = refHistory.event["counterparty"] as
            | { account_id?: string }
            | undefined;
          if (cp?.account_id && !state.confirmedFraudPayees.has(cp.account_id)) {
            state.confirmedFraudPayees.add(cp.account_id);
            newConfirmedFraudPayee = cp.account_id;
          }
        }
      }
    }

    state.history.push(historyEntry);
    return {
      http: ackResponse(),
      accountUpdates,
      holdUpsert,
      newConfirmedFraudPayee,
      historyEntry,
    };
  }

  const accountId = event["account_id"] as string;
  const amount = event["amount"] as number;
  const account = state.accounts.get(accountId)!;

  // Step 1: Money coming in (SALARY_CREDIT, REMITTANCE_IN)
  if (MONEY_IN_TYPES.has(event.type)) {
    account.balance += amount;
    const balanceAfter = account.balance - account.reserved;
    state.history.push(historyEntry);

    const body: DecideSuccessBody = {
      decision: "APPROVE",
      reason_codes: ["NONE"],
      matched_rules: [],
      actions: [],
      balance_after: balanceAfter,
      explanation: `APPROVE incoming ${event.type} of ${amount} Taka to ${accountId}.`,
    };
    return {
      http: { status: 200, body },
      accountUpdates: [{ ...account }],
      historyEntry,
    };
  }

  // Money-out events: Steps 2-7
  const availableBefore = account.balance - account.reserved;

  // Step 2: Frozen account check
  if (account.frozen) {
    state.history.push(historyEntry);
    const body: DecideSuccessBody = {
      decision: "DECLINE",
      reason_codes: ["ACCOUNT_FROZEN"],
      matched_rules: [],
      actions: [],
      balance_after: availableBefore,
      explanation: `DECLINE ${event.type} of ${amount} Taka: account ${accountId} is frozen.`,
    };
    return {
      http: { status: 200, body },
      accountUpdates: [],
      historyEntry,
    };
  }

  // Step 3: Funds check
  if (availableBefore < amount) {
    state.history.push(historyEntry);
    const body: DecideSuccessBody = {
      decision: "DECLINE",
      reason_codes: ["INSUFFICIENT_FUNDS"],
      matched_rules: [],
      actions: [],
      balance_after: availableBefore,
      explanation: `DECLINE ${event.type} of ${amount} Taka: available balance ${availableBefore} is below ${amount}.`,
    };
    return {
      http: { status: 200, body },
      accountUpdates: [],
      historyEntry,
    };
  }

  // Step 4: Rule engine
  const evalResult = evaluateRuleset(state.liveRuleset, event, {
    availableBalance: availableBefore,
    confirmedFraudPayees: state.confirmedFraudPayees,
    history: state.history,
  });

  let finalDecision = evalResult.decision;
  let finalReasons: ReasonCode[] = evalResult.reason_codes;
  const matchedRules = evalResult.matched_rules;

  // Step 5: Hold capacity (Dhaka hour of held event)
  let hourlyHoldUpdate: { hourKey: string; count: number } | undefined;
  if (finalDecision === "HOLD") {
    const used = state.hourlyHolds.get(parsedTs.hourKey) ?? 0;
    if (used >= state.holdCapacityPerHour) {
      finalDecision = "APPROVE";
      finalReasons = ["HOLD_CAPACITY_EXCEEDED"];
    } else {
      const nextCount = used + 1;
      state.hourlyHolds.set(parsedTs.hourKey, nextCount);
      hourlyHoldUpdate = { hourKey: parsedTs.hourKey, count: nextCount };
    }
  }

  // Step 6: Freeze
  const actions: FreezeAction[] = [];
  if (finalDecision === "DECLINE" && evalResult.shouldFreeze) {
    account.frozen = true;
    actions.push({ type: "FREEZE", account_id: accountId });
  }

  // Step 7: Apply money effect & store
  const accountUpdates: AccountState[] = [];
  let holdUpsert: HoldRecord | undefined;

  if (finalDecision === "APPROVE") {
    account.balance -= amount;
    accountUpdates.push({ ...account });

    if (event.type === "TRANSFER" && event["rail"] === "INTERNAL") {
      const cp = event["counterparty"] as { account_id: string };
      const receiver = state.accounts.get(cp.account_id);
      if (receiver) {
        receiver.balance += amount;
        accountUpdates.push({ ...receiver });
      }
    }
  } else if (finalDecision === "HOLD") {
    account.reserved += amount;
    accountUpdates.push({ ...account });

    const rail = event.type === "TRANSFER" ? (event["rail"] as Rail) : null;
    const cpId =
      event.type === "TRANSFER"
        ? ((event["counterparty"] as { account_id: string }).account_id ?? null)
        : null;

    holdUpsert = {
      seq: event.seq,
      account_id: accountId,
      amount,
      rail,
      counterparty_account_id: cpId,
      status: "OPEN",
    };
    state.holds.set(event.seq, holdUpsert);
  } else if (actions.length > 0) {
    // DECLINE with FREEZE still needs to persist frozen=true
    accountUpdates.push({ ...account });
  }

  const balanceAfter = account.balance - account.reserved;
  state.history.push(historyEntry);

  const ruleText = matchedRules.length > 0 ? matchedRules.join(", ") : "default";
  const explanation = `${finalDecision} by ${ruleText} (${finalReasons.join(", ")}); facts: ${formatFactsForExplanation(evalResult.facts)}.`;

  const body: DecideSuccessBody = {
    decision: finalDecision,
    reason_codes: finalReasons,
    matched_rules: matchedRules,
    actions,
    balance_after: balanceAfter,
    facts: evalResult.facts,
    explanation,
  };

  return {
    http: { status: 200, body },
    accountUpdates,
    holdUpsert,
    hourlyHoldUpdate,
    historyEntry,
  };
}
