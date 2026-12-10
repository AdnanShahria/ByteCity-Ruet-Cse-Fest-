# Night Watch — Real-Time Banking Fraud Rule Engine

**RUET CSE Fest 2K27 — BYTE CITY AI Hackathon (Mission 01)**

A low-latency, strongly consistent fraud detection rule engine built on **Cloudflare Workers (TypeScript V8 Native)** + **SQLite-backed Durable Objects** + **Groq LLM Rule Compiler**.

---

## Architecture

```text
POST /decide ──► Worker Edge (src/index.ts)
                   │  • Fast JSON & schema validation (400 MALFORMED_JSON / MISSING_FIELD / INVALID_FIELD / UNKNOWN_TYPE)
                   │  • Deterministic per-night routing: NIGHT_SESSION.getByName(session_id)
                   ▼
             NightSessionDO (src/do/NightSessionDO.ts) [SQLite Durable Object]
                   │  • Per-session isolation, single-writer serialized turn queue
                   │  • Out-of-order seq buffer + 1500ms gap_timeout_ms timer + STALE_SEQ (409)
                   │  • Idempotency cache + PAYLOAD_MISMATCH (409)
                   │  • Atomic SQLite transactions (accounts, holds, hourly capacity, history, responses)
                   │
                   ├──► Groq Rule Compiler (src/compiler/groqCompiler.ts)
                   │      • Parallel per-rule compilation + L1/L2 SHA-256 cache
                   │      • Keyword Table + §1.7 wording conventions + AST validator + fallback model
                   │
                   └──► Bank Mechanics Pipeline (src/engine/pipeline.ts)
                          • 7-step decision pipeline (money-in, freeze, funds, rules, hold capacity, freeze action, ledger)
                          • 8 built-in facts + 39 historical features (src/engine/facts.ts)
                          • Strict typed AST evaluator (src/engine/evaluator.ts)
```

---

## Project Structure

- `src/index.ts` — HTTP router (`GET /health`, `POST /decide`)
- `src/do/NightSessionDO.ts` — Per-session SQLite Durable Object (ordering, concurrency, persistence)
- `src/validation.ts` — Full `400` / `409` event schema & account membership validation
- `src/compiler/keywordTable.ts` — Canonical Keyword Table & compiler prompt
- `src/compiler/groqCompiler.ts` — Groq parallel rule compiler with strict AST validation, fallback & cache
- `src/engine/facts.ts` — Event path resolver, 8 built-in facts, and all `f.*` features
- `src/engine/evaluator.ts` — Priority/id-ordered rule evaluator with strict typing & `facts` projection
- `src/engine/pipeline.ts` — 7-step Bank Mechanics, holds, hourly Dhaka capacity, freezes, `ANALYST_VERDICT`
- `problem-set/` — Official contest PDFs and `Night_Watch_Night_0.json`
- `test/` — Vitest unit & live Night 0 replay tests
- `scripts/e2e-localhost.mjs` — End-to-end localhost Worker verification suite

---

## Local Development & Verification

1. Copy `.dev.vars.example` to `.dev.vars` and set your `GROQ_API_KEY`:
   ```bash
   cp .dev.vars.example .dev.vars
   ```
2. Install dependencies & run checks:
   ```bash
   npm install
   npm run typecheck
   npm test
   ```
3. Run locally with Wrangler and execute the E2E suite:
   ```bash
   npm run dev
   # In another terminal:
   npm run e2e
   ```

---

## Deploying via Cloudflare Workers Git Integration

1. In **Cloudflare Dashboard → Workers & Pages → Create → Import a repository**, select `AdnanShahria/ByteCity-Ruet-Cse-Fest-`.
2. Build configuration:
   - **Build command:** `npm install` (or leave default if Wrangler deploys directly)
   - **Deploy command:** `npx wrangler deploy`
3. Under **Settings → Variables and Secrets**, add a **Secret**:
   - Name: `GROQ_API_KEY`
   - Value: your Groq API key
4. Verify `GET https://<your-worker-url>/health` returns `{"status":"ok"}`.
