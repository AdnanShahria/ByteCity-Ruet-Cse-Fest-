import { DurableObject } from "cloudflare:workers";
import {
  CompilationFailedError,
  compileRuleset,
  type RuleCacheStore,
} from "../compiler/groqCompiler";
import { processEventInOrder, type SessionEngineState } from "../engine/pipeline";
import type {
  AccountState,
  CompiledRuleBody,
  CompiledRuleset,
  DecideHttpResult,
  ErrorCode,
  EventEnvelope,
  HistoryEntry,
  HoldRecord,
  RulesetInput,
  SessionConfig,
  WorkerEnv,
} from "../types";
import { parseDhakaTimestamp } from "../utils/canonical";
import { validateAccountMembership } from "../validation";

interface PendingSlot {
  seq: number;
  event: EventEnvelope;
  canonicalPayload: string;
  precompiledRulesetPromise?: Promise<CompiledRuleset>;
  resolve: (res: DecideHttpResult) => void;
  promise: Promise<DecideHttpResult>;
}

const EMPTY_RULESET: CompiledRuleset = {
  version: "EMPTY",
  default: { decision: "APPROVE", reason: "NONE" },
  rules: [],
};

function errResult(status: number, error: ErrorCode): DecideHttpResult {
  return { status, body: { error } };
}

export class NightSessionDO extends DurableObject<WorkerEnv> {
  private initialized = false;
  private nextSeq = 1;
  private gapTimeoutMs = 1500;

  private accountIds = new Set<string>();
  private engineState: SessionEngineState = {
    accounts: new Map(),
    holds: new Map(),
    hourlyHolds: new Map(),
    confirmedFraudPayees: new Set(),
    history: [],
    holdCapacityPerHour: 0,
    liveRuleset: EMPTY_RULESET,
  };

  private responses = new Map<
    number,
    { canonicalPayload: string; result: DecideHttpResult }
  >();
  private skippedSeqs = new Set<number>();
  private sqlRuleCache = new Map<string, CompiledRuleBody>();

  // Volatile ordering/concurrency coordinators (reset cleanly on DO wakeup)
  private pendingBySeq = new Map<number, PendingSlot>();
  private inFlightBySeq = new Map<number, PendingSlot>();
  private gapTimer: ReturnType<typeof setTimeout> | null = null;
  private gapTimerForSeq: number | null = null;
  private processChain: Promise<void> = Promise.resolve();
  private sessionStartInFlight: {
    canonicalPayload: string;
    promise: Promise<DecideHttpResult>;
  } | null = null;

  private readonly cacheStore: RuleCacheStore = {
    get: (textHash) => this.sqlRuleCache.get(textHash) ?? null,
    set: (textHash, body) => {
      this.sqlRuleCache.set(textHash, body);
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO rule_cache (text_hash, compiled_json) VALUES (?, ?)",
        textHash,
        JSON.stringify(body)
      );
    },
  };

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.initSchemaAndRehydrate();
    });
  }

  private initSchemaAndRehydrate(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS accounts (
        account_id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        balance INTEGER NOT NULL,
        reserved INTEGER NOT NULL,
        frozen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS holds (
        seq INTEGER PRIMARY KEY,
        account_id TEXT NOT NULL,
        amount INTEGER NOT NULL,
        rail TEXT,
        counterparty_account_id TEXT,
        status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hourly_holds (
        hour_key TEXT PRIMARY KEY,
        count INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS confirmed_fraud (
        payee_id TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS history (
        seq INTEGER PRIMARY KEY,
        event_json TEXT NOT NULL,
        epoch_sec INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS responses (
        seq INTEGER PRIMARY KEY,
        canonical_payload TEXT NOT NULL,
        status INTEGER NOT NULL,
        body_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS skipped_seqs (
        seq INTEGER PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS rule_cache (
        text_hash TEXT PRIMARY KEY,
        compiled_json TEXT NOT NULL
      );
    `);

    const metaRows = sql.exec<{ k: string; v: string }>("SELECT k, v FROM meta").toArray();
    const meta = new Map<string, string>();
    for (const row of metaRows) meta.set(row.k, row.v);

    if (meta.get("initialized") !== "1") {
      return;
    }

    this.initialized = true;
    this.nextSeq = Number(meta.get("next_seq") ?? "1");
    this.gapTimeoutMs = Number(meta.get("gap_timeout_ms") ?? "1500");
    this.engineState.holdCapacityPerHour = Number(
      meta.get("hold_capacity_per_hour") ?? "0"
    );
    const rulesetJson = meta.get("live_ruleset_json");
    if (rulesetJson) {
      this.engineState.liveRuleset = JSON.parse(rulesetJson) as CompiledRuleset;
    }

    for (const row of sql
      .exec<{
        account_id: string;
        customer_id: string;
        balance: number;
        reserved: number;
        frozen: number;
      }>("SELECT * FROM accounts")
      .toArray()) {
      const acc: AccountState = {
        account_id: row.account_id,
        customer_id: row.customer_id,
        balance: row.balance,
        reserved: row.reserved,
        frozen: row.frozen === 1,
      };
      this.engineState.accounts.set(acc.account_id, acc);
      this.accountIds.add(acc.account_id);
    }

    for (const row of sql
      .exec<{
        seq: number;
        account_id: string;
        amount: number;
        rail: string | null;
        counterparty_account_id: string | null;
        status: string;
      }>("SELECT * FROM holds")
      .toArray()) {
      this.engineState.holds.set(row.seq, {
        seq: row.seq,
        account_id: row.account_id,
        amount: row.amount,
        rail: (row.rail as HoldRecord["rail"]) ?? null,
        counterparty_account_id: row.counterparty_account_id,
        status: row.status as HoldRecord["status"],
      });
    }

    for (const row of sql
      .exec<{ hour_key: string; count: number }>("SELECT * FROM hourly_holds")
      .toArray()) {
      this.engineState.hourlyHolds.set(row.hour_key, row.count);
    }

    for (const row of sql
      .exec<{ payee_id: string }>("SELECT * FROM confirmed_fraud")
      .toArray()) {
      this.engineState.confirmedFraudPayees.add(row.payee_id);
    }

    for (const row of sql
      .exec<{ seq: number; event_json: string; epoch_sec: number }>(
        "SELECT * FROM history ORDER BY seq ASC"
      )
      .toArray()) {
      this.engineState.history.push({
        seq: row.seq,
        epochSec: row.epoch_sec,
        event: JSON.parse(row.event_json) as EventEnvelope,
      });
    }

    for (const row of sql
      .exec<{
        seq: number;
        canonical_payload: string;
        status: number;
        body_json: string;
      }>("SELECT * FROM responses")
      .toArray()) {
      this.responses.set(row.seq, {
        canonicalPayload: row.canonical_payload,
        result: {
          status: row.status,
          body: JSON.parse(row.body_json) as DecideHttpResult["body"],
        },
      });
    }

    for (const row of sql
      .exec<{ seq: number }>("SELECT seq FROM skipped_seqs")
      .toArray()) {
      this.skippedSeqs.add(row.seq);
    }

    for (const row of sql
      .exec<{ text_hash: string; compiled_json: string }>("SELECT * FROM rule_cache")
      .toArray()) {
      this.sqlRuleCache.set(
        row.text_hash,
        JSON.parse(row.compiled_json) as CompiledRuleBody
      );
    }
  }

  private async compileRulesetWithEnv(rules: RulesetInput): Promise<CompiledRuleset> {
    return compileRuleset(rules, {
      apiKey: this.env.GROQ_API_KEY ?? "",
      primaryModel: this.env.GROQ_PRIMARY_MODEL,
      fallbackModel: this.env.GROQ_FALLBACK_MODEL,
      cacheStore: this.cacheStore,
    });
  }

  private persistResponse(
    seq: number,
    canonicalPayload: string,
    result: DecideHttpResult
  ): void {
    this.responses.set(seq, { canonicalPayload, result });
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO responses (seq, canonical_payload, status, body_json) VALUES (?, ?, ?, ?)",
      seq,
      canonicalPayload,
      result.status,
      JSON.stringify(result.body)
    );
  }

  private setNextSeq(next: number): void {
    this.nextSeq = next;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO meta (k, v) VALUES ('next_seq', ?)",
      String(next)
    );
  }

  private clearGapTimer(): void {
    if (this.gapTimer !== null) {
      clearTimeout(this.gapTimer);
      this.gapTimer = null;
      this.gapTimerForSeq = null;
    }
  }

  private ensureGapTimer(): void {
    if (this.pendingBySeq.size === 0) {
      this.clearGapTimer();
      return;
    }
    if (this.pendingBySeq.has(this.nextSeq) || this.inFlightBySeq.has(this.nextSeq)) {
      this.clearGapTimer();
      return;
    }
    if (this.gapTimer !== null && this.gapTimerForSeq === this.nextSeq) {
      return;
    }

    this.clearGapTimer();
    const targetGapSeq = this.nextSeq;
    this.gapTimerForSeq = targetGapSeq;
    const waitMs = Math.max(0, this.gapTimeoutMs);

    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      this.gapTimerForSeq = null;
      this.enqueueGapSkip(targetGapSeq);
    }, waitMs);
  }

  private enqueueGapSkip(targetGapSeq: number): void {
    this.processChain = this.processChain
      .then(async () => {
        if (this.nextSeq === targetGapSeq && !this.pendingBySeq.has(targetGapSeq)) {
          // Find lowest pending seq above nextSeq and advance nextSeq in O(1)
          let minPending: number | null = null;
          for (const seq of this.pendingBySeq.keys()) {
            if (seq > this.nextSeq && (minPending === null || seq < minPending)) {
              minPending = seq;
            }
          }
          if (minPending !== null) {
            this.ctx.storage.transactionSync(() => {
              this.setNextSeq(minPending);
            });
          }
          await this.drainReadySlots();
        }
        this.ensureGapTimer();
      })
      .catch((err) => {
        console.error("NightSessionDO enqueueGapSkip error:", err);
      });
  }

  private async drainReadySlots(): Promise<void> {
    while (this.pendingBySeq.has(this.nextSeq)) {
      const slot = this.pendingBySeq.get(this.nextSeq)!;
      this.pendingBySeq.delete(this.nextSeq);
      this.inFlightBySeq.set(slot.seq, slot);
      this.clearGapTimer();

      try {
        const result = await this.executeSlotInTurn(slot);
        slot.resolve(result);
      } catch (err) {
        console.error("NightSessionDO executeSlotInTurn error:", err);
        slot.resolve(errResult(400, "INVALID_FIELD"));
      } finally {
        this.inFlightBySeq.delete(slot.seq);
      }
    }
    this.ensureGapTimer();
  }

  private async executeSlotInTurn(slot: PendingSlot): Promise<DecideHttpResult> {
    const { event, canonicalPayload } = slot;

    // Re-check idempotency/stale safely inside serialized turn
    const existing = this.responses.get(event.seq);
    if (existing) {
      return existing.canonicalPayload === canonicalPayload
        ? existing.result
        : errResult(409, "PAYLOAD_MISMATCH");
    }
    if (this.skippedSeqs.has(event.seq) || event.seq < this.nextSeq) {
      return errResult(409, "STALE_SEQ");
    }

    // Handle RULES_UPDATE compilation outside SQLite transaction
    if (event.type === "RULES_UPDATE") {
      const rulesInput = event["rules"] as RulesetInput;
      try {
        const compiled = slot.precompiledRulesetPromise
          ? await slot.precompiledRulesetPromise
          : await this.compileRulesetWithEnv(rulesInput);

        this.engineState.liveRuleset = compiled;
        const outcome = processEventInOrder(event, this.engineState);

        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(
            "INSERT OR REPLACE INTO meta (k, v) VALUES ('live_ruleset_json', ?)",
            JSON.stringify(compiled)
          );
          this.persistHistoryAndDelta(outcome.historyEntry, outcome);
          this.persistResponse(event.seq, canonicalPayload, outcome.http);
          this.setNextSeq(event.seq + 1);
        });
        return outcome.http;
      } catch (err) {
        if (err instanceof CompilationFailedError || err instanceof Error) {
          // §1.8: 422 takes its seq turn; previous ruleset stays in force
          const failRes = errResult(422, "COMPILATION_FAILED");
          this.ctx.storage.transactionSync(() => {
            this.persistResponse(event.seq, canonicalPayload, failRes);
            this.setNextSeq(event.seq + 1);
          });
          return failRes;
        }
        throw err;
      }
    }

    const outcome = processEventInOrder(event, this.engineState);
    this.ctx.storage.transactionSync(() => {
      this.persistHistoryAndDelta(outcome.historyEntry, outcome);
      this.persistResponse(event.seq, canonicalPayload, outcome.http);
      this.setNextSeq(event.seq + 1);
    });
    return outcome.http;
  }

  private persistHistoryAndDelta(
    historyEntry: HistoryEntry,
    outcome: ReturnType<typeof processEventInOrder>
  ): void {
    const sql = this.ctx.storage.sql;
    sql.exec(
      "INSERT OR REPLACE INTO history (seq, event_json, epoch_sec) VALUES (?, ?, ?)",
      historyEntry.seq,
      JSON.stringify(historyEntry.event),
      historyEntry.epochSec
    );

    for (const acc of outcome.accountUpdates) {
      sql.exec(
        "INSERT OR REPLACE INTO accounts (account_id, customer_id, balance, reserved, frozen) VALUES (?, ?, ?, ?, ?)",
        acc.account_id,
        acc.customer_id,
        acc.balance,
        acc.reserved,
        acc.frozen ? 1 : 0
      );
    }

    if (outcome.holdUpsert) {
      const h = outcome.holdUpsert;
      sql.exec(
        "INSERT OR REPLACE INTO holds (seq, account_id, amount, rail, counterparty_account_id, status) VALUES (?, ?, ?, ?, ?, ?)",
        h.seq,
        h.account_id,
        h.amount,
        h.rail,
        h.counterparty_account_id,
        h.status
      );
    }

    if (outcome.hourlyHoldUpdate) {
      sql.exec(
        "INSERT OR REPLACE INTO hourly_holds (hour_key, count) VALUES (?, ?)",
        outcome.hourlyHoldUpdate.hourKey,
        outcome.hourlyHoldUpdate.count
      );
    }

    if (outcome.newConfirmedFraudPayee) {
      sql.exec(
        "INSERT OR IGNORE INTO confirmed_fraud (payee_id) VALUES (?)",
        outcome.newConfirmedFraudPayee
      );
    }
  }

  private async handleSessionStart(
    event: EventEnvelope,
    canonicalPayload: string
  ): Promise<DecideHttpResult> {
    if (this.initialized) {
      const existing = this.responses.get(event.seq);
      if (existing) {
        return existing.canonicalPayload === canonicalPayload
          ? existing.result
          : errResult(409, "PAYLOAD_MISMATCH");
      }
      if (event.seq < this.nextSeq || this.skippedSeqs.has(event.seq)) {
        return errResult(409, "STALE_SEQ");
      }
      return errResult(400, "INVALID_FIELD");
    }

    if (this.sessionStartInFlight) {
      if (this.sessionStartInFlight.canonicalPayload !== canonicalPayload) {
        return errResult(409, "PAYLOAD_MISMATCH");
      }
      return this.sessionStartInFlight.promise;
    }

    if (event.seq !== 1) {
      return errResult(400, "INVALID_FIELD");
    }

    const promise = (async (): Promise<DecideHttpResult> => {
      const cfg = event["config"] as SessionConfig;
      const parsedTs = parseDhakaTimestamp(event.ts)!;

      // Compile rules outside SQLite transaction / blockConcurrencyWhile
      let compiledRuleset: CompiledRuleset = {
        version: cfg.rules.version,
        default: {
          decision: cfg.rules.default.decision,
          reason: cfg.rules.default.reason,
        },
        rules: [],
      };
      let compilationFailed = false;

      try {
        compiledRuleset = await this.compileRulesetWithEnv(cfg.rules);
      } catch {
        compilationFailed = true;
      }

      const res: DecideHttpResult = compilationFailed
        ? errResult(422, "COMPILATION_FAILED")
        : {
            status: 200,
            body: {
              decision: "ACK",
              reason_codes: ["NONE"],
              matched_rules: [],
              actions: [],
            },
          };

      this.ctx.storage.transactionSync(() => {
        this.initialized = true;
        this.gapTimeoutMs = cfg.gap_timeout_ms;
        this.engineState.holdCapacityPerHour = cfg.hold_capacity_per_hour;
        this.engineState.liveRuleset = compiledRuleset;

        const sql = this.ctx.storage.sql;
        sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('initialized', '1')");
        sql.exec(
          "INSERT OR REPLACE INTO meta (k, v) VALUES ('gap_timeout_ms', ?)",
          String(cfg.gap_timeout_ms)
        );
        sql.exec(
          "INSERT OR REPLACE INTO meta (k, v) VALUES ('hold_capacity_per_hour', ?)",
          String(cfg.hold_capacity_per_hour)
        );
        sql.exec(
          "INSERT OR REPLACE INTO meta (k, v) VALUES ('live_ruleset_json', ?)",
          JSON.stringify(compiledRuleset)
        );

        for (const accCfg of cfg.accounts) {
          const acc: AccountState = {
            account_id: accCfg.account_id,
            customer_id: accCfg.customer_id,
            balance: accCfg.balance,
            reserved: 0,
            frozen: false,
          };
          this.engineState.accounts.set(acc.account_id, acc);
          this.accountIds.add(acc.account_id);
          sql.exec(
            "INSERT OR REPLACE INTO accounts (account_id, customer_id, balance, reserved, frozen) VALUES (?, ?, ?, 0, 0)",
            acc.account_id,
            acc.customer_id,
            acc.balance
          );
        }

        const historyEntry: HistoryEntry = {
          seq: event.seq,
          epochSec: parsedTs.epochSec,
          event,
        };
        this.engineState.history.push(historyEntry);
        sql.exec(
          "INSERT OR REPLACE INTO history (seq, event_json, epoch_sec) VALUES (?, ?, ?)",
          historyEntry.seq,
          JSON.stringify(event),
          historyEntry.epochSec
        );

        this.persistResponse(event.seq, canonicalPayload, res);
        this.setNextSeq(2);
      });

      return res;
    })();

    this.sessionStartInFlight = { canonicalPayload, promise };
    try {
      return await promise;
    } finally {
      this.sessionStartInFlight = null;
    }
  }

  async decide(
    event: EventEnvelope,
    canonicalPayload: string
  ): Promise<DecideHttpResult> {
    if (event.type === "SESSION_START") {
      return this.handleSessionStart(event, canonicalPayload);
    }

    if (!this.initialized) {
      return errResult(400, "UNKNOWN_SESSION");
    }

    // 1. Check already processed responses FIRST (so tampered fields on an existing seq return 409 PAYLOAD_MISMATCH)
    const existing = this.responses.get(event.seq);
    if (existing) {
      return existing.canonicalPayload === canonicalPayload
        ? existing.result
        : errResult(409, "PAYLOAD_MISMATCH");
    }

    // 2. Check actively executing in-flight seq (between pendingBySeq pop and responses persist)
    const inFlight = this.inFlightBySeq.get(event.seq);
    if (inFlight) {
      if (inFlight.canonicalPayload !== canonicalPayload) {
        return errResult(409, "PAYLOAD_MISMATCH");
      }
      return inFlight.promise;
    }

    // 3. Check in-flight pending buffer for duplicate / mismatch (before account check so tampered account_id returns 409)
    const existingPending = this.pendingBySeq.get(event.seq);
    if (existingPending) {
      if (existingPending.canonicalPayload !== canonicalPayload) {
        return errResult(409, "PAYLOAD_MISMATCH");
      }
      return existingPending.promise;
    }

    // 4. Account check (400 does not consume seq or mutate state)
    const accErr = validateAccountMembership(event, this.accountIds);
    if (accErr) {
      return errResult(400, accErr);
    }

    // 5. Check stale seq
    if (this.skippedSeqs.has(event.seq) || event.seq < this.nextSeq) {
      return errResult(409, "STALE_SEQ");
    }

    // Create slot for this seq
    let resolveFn!: (res: DecideHttpResult) => void;
    const promise = new Promise<DecideHttpResult>((resolve) => {
      resolveFn = resolve;
    });

    const slot: PendingSlot = {
      seq: event.seq,
      event,
      canonicalPayload,
      resolve: resolveFn,
      promise,
    };

    // Speculatively start compiling RULES_UPDATE in background while waiting in OOO buffer
    if (event.type === "RULES_UPDATE") {
      const rulesInput = event["rules"] as RulesetInput;
      slot.precompiledRulesetPromise = this.compileRulesetWithEnv(rulesInput);
      // Prevent unhandled rejection if slot waits before being awaited
      slot.precompiledRulesetPromise.catch(() => {});
    }

    this.pendingBySeq.set(event.seq, slot);

    if (event.seq === this.nextSeq) {
      this.clearGapTimer();
      this.processChain = this.processChain
        .then(() => this.drainReadySlots())
        .catch((err) => {
          console.error("NightSessionDO decide processChain error:", err);
        });
    } else {
      this.ensureGapTimer();
    }

    return promise;
  }
}
