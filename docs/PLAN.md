# Implementation Plan — Chat With Your Documents

Source of truth: `BRIEF.md`. Goal: build a trustworthy, strictly multi-tenant, citation-verified RAG web app within 48 hours.

---

## 1. Architecture Overview

```text
Browser
  │  (same-origin cookies, HTTPS/HTTP)
  ▼
apps/web (Next.js App Router + Tailwind, :3000)
  │  proxies /api/* (proxyTimeout = 120s, X-Forwarded-For)
  ▼
apps/api (Express HTTP server, :4000) ──────────┐
  │                                              │
  │  withUserDb(userId) -> SET LOCAL             │  ModelProvider
  ▼                                              ▼
Postgres 17 + pgvector (:5432)             Gemini API
  ▲  (role: app_user, FORCE RLS)           (transcribe, embed,
  │                                         answer, verify)
apps/api/worker (separate process/container)
  └─ claims jobs via SECURITY DEFINER SKIP LOCKED fn
```

### Workspaces
- **`packages/shared`**: Zod request/response schemas, ModelProvider structured output schemas, deterministic number/quote verification helpers, structure-aware Markdown/table chunker, numeric cross-checker. Pure TypeScript so both `api` and tests share exact logic.
- **`apps/api`**:
  - `src/server.ts`: Express app (`trust proxy = 1`, rate limiting, CSRF `Origin`/`Referer` check, auth routes, document routes, chat routes).
  - `src/db/`: `pg` pool, migration runner (`app_migrator` / superuser only at boot), `withUserDb(ownerId, fn)` helper executing `BEGIN` + `set_config('app.current_user_id', ownerId, true)` + `COMMIT/ROLLBACK`.
  - `src/worker.ts`: Separate process polling `ingestion_jobs` via `claim_next_ingestion_job()` with lease heartbeat + stale-job recovery.
  - `src/providers/`: `ModelProvider` interface + `GeminiProvider` implementation + deterministic `MockModelProvider` for unit/integration tests.
- **`apps/web`**: Next.js App Router + Tailwind CSS. Auth pages, Document Library (upload, similarity replace modal, status polling, unverified-page warnings, delete), Chat interface (grounded claim cards, inline citations, outdated badges, PDF page viewer).
- **`eval/`**: Deterministic fixture generators + `pnpm eval` runner against the live API/pipeline.

---

## 2. Data Model (Postgres 17 + `pgvector`)

### Roles & Security Boundary
- **`app_migrator`** (or Postgres container owner): Owns schema and runs migrations at startup. Owns `SECURITY DEFINER` helpers (`lookup_session_by_hash`, `get_user_for_login`, `claim_next_ingestion_job`, `reclaim_stale_jobs`).
- **`app_user`**: Non-superuser, `NOBYPASSRLS`, `NOINHERIT`. Used by Express API and Worker.
- Every tenant-owned table has `owner_id uuid NOT NULL` and:
  ```sql
  ALTER TABLE <table> ENABLE ROW LEVEL SECURITY;
  ALTER TABLE <table> FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON <table>
    USING (owner_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
  ```

### Tables
1. `users`
   - `id uuid PK`, `email text UNIQUE NOT NULL`, `password_hash text NOT NULL`, `created_at timestamptz`
   - `owner_id uuid` (equals `id`, or accessed via narrow login/signup `SECURITY DEFINER` functions + RLS `id = current_user_id`).
2. `sessions`
   - `id uuid PK`, `owner_id uuid FK -> users(id) ON DELETE CASCADE`, `token_hash bytea UNIQUE NOT NULL`, `expires_at timestamptz NOT NULL`, `created_at timestamptz`
3. `documents`
   - `id uuid PK`, `owner_id uuid NOT NULL`, `filename text NOT NULL`, `normalized_name text NOT NULL`, `mime_type text NOT NULL`, `active_version_id uuid NULL`, `created_at timestamptz`, `updated_at timestamptz`
4. `document_versions`
   - `id uuid PK`, `owner_id uuid NOT NULL`, `document_id uuid FK -> documents(id) ON DELETE CASCADE`, `version_number int NOT NULL`
   - `status text NOT NULL` (`'queued' | 'processing' | 'ready' | 'failed' | 'superseded'`)
   - `is_active boolean NOT NULL DEFAULT false`
   - `page_count int`, `size_bytes int NOT NULL`, `sha256 text NOT NULL`
   - `error_message text`, `has_unverified_pages boolean NOT NULL DEFAULT false`
   - `created_at timestamptz`, `superseded_at timestamptz`
5. `document_blobs` *(isolated so metadata queries never touch TOAST `bytea`)*
   - `version_id uuid PK FK -> document_versions(id) ON DELETE CASCADE`, `owner_id uuid NOT NULL`, `content bytea NOT NULL`
6. `document_pages`
   - `id uuid PK`, `owner_id uuid NOT NULL`, `document_id uuid NOT NULL`, `version_id uuid FK -> document_versions(id) ON DELETE CASCADE`
   - `page_number int NOT NULL`, `markdown_text text NOT NULL`, `text_layer_text text NOT NULL`
   - `verification_status text NOT NULL` (`'verified' | 'number_mismatch' | 'scanned_unverified'`)
   - `mismatch_details jsonb`
   - `UNIQUE (version_id, page_number)`
7. `chunks`
   - `id uuid PK`, `owner_id uuid NOT NULL`, `document_id uuid NOT NULL`, `version_id uuid FK -> document_versions(id) ON DELETE CASCADE`
   - `page_number int NOT NULL`, `chunk_index int NOT NULL`, `chunk_type text NOT NULL` (`'prose' | 'table'`), `heading_path text[] NOT NULL DEFAULT '{}'`, `content text NOT NULL`, `page_verified boolean NOT NULL`
   - `embedding vector(768) NOT NULL` *(dimension configured to match `EMBEDDING_DIMENSIONS`)*
   - `tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED`
   - Indexes: B-tree on `(owner_id, version_id)`, GIN on `tsv`. **No** HNSW/IVFFlat index (exact cosine search within user's active versions).
8. `ingestion_jobs`
   - `id uuid PK`, `owner_id uuid NOT NULL`, `document_id uuid NOT NULL`, `version_id uuid FK -> document_versions(id) ON DELETE CASCADE`
   - `status text NOT NULL` (`'queued' | 'processing' | 'completed' | 'failed' | 'cancelled'`)
   - `attempts int NOT NULL DEFAULT 0`, `max_attempts int NOT NULL DEFAULT 3`
   - `lease_expires_at timestamptz`, `last_error text`, `created_at timestamptz`, `updated_at timestamptz`
9. `conversations`
   - `id uuid PK`, `owner_id uuid NOT NULL`, `title text NOT NULL`, `created_at timestamptz`, `updated_at timestamptz`
10. `messages`
    - `id uuid PK`, `owner_id uuid NOT NULL`, `conversation_id uuid FK -> conversations(id) ON DELETE CASCADE`
    - `role text NOT NULL` (`'user' | 'assistant'`), `content text NOT NULL`, `claims jsonb`, `closest_passages jsonb`
    - `refused boolean NOT NULL DEFAULT false`, `is_outdated boolean NOT NULL DEFAULT false`, `created_at timestamptz`
11. `message_citations`
    - `id uuid PK`, `owner_id uuid NOT NULL`, `message_id uuid FK -> messages(id) ON DELETE CASCADE`
    - `document_id uuid NOT NULL`, `version_id uuid NOT NULL`, `chunk_id uuid NOT NULL`, `page_number int NOT NULL`, `quote text NOT NULL`, `page_verified boolean NOT NULL`

---

## 3. Core Flows

### A. Upload, Replace & Ingestion Flow
1. **Validation**: Check user document quota (e.g., max 20 docs), file size cap (15 MB), allowed extensions (`pdf`, `txt`, `md`), and magic bytes (`%PDF-` for PDF; valid UTF-8 without NUL bytes for TXT/MD).
2. **Version / Similarity Check**: Compare normalized filename against user's existing documents (exact normalized match or Levenshtein/stem similarity). Unless client explicitly passes `mode=new` or `replaceDocumentId=<id>`, return `409` with `{ match: { documentId, filename }, prompt: "Is this a new version?" }`.
3. **Upload / Replace Transaction (`withUserDb`)**:
   - If replacing: lock `documents` row `FOR UPDATE`; set all prior `document_versions.is_active = false, superseded_at = NOW(), status = 'superseded'`; cancel queued/processing `ingestion_jobs` for old versions; mark any `messages` with `message_citations.document_id = docId` as `is_outdated = true`.
   - Insert `document_versions` (`status = 'queued'`, `is_active = false`), `document_blobs`, and `ingestion_jobs` (`status = 'queued'`).
4. **Worker Execution**:
   - `claim_next_ingestion_job()` pops one job with `FOR UPDATE SKIP LOCKED` and 120s lease; worker runs heartbeat every 30s.
   - Inside `withUserDb(ownerId)`: fetch blob + verify `version.status IN ('queued', 'processing')`.
   - **TXT/MD**: Decode UTF-8 directly into page 1 (`verified`).
   - **PDF**:
     - Load with `pdfjs-dist` to enforce page cap (max 50 pages) and extract raw text layer per page.
     - Split PDF into small batches (e.g. 4 pages via `pdf-lib`) and send to `ModelProvider.transcribePdfBatch()` with strict prompt-injection isolation and structured output `[{ pageNumber, markdown }]`.
     - Cross-check every numeric token in LLM Markdown against that page's `pdfjs-dist` text layer:
       - Text layer `< 20` non-whitespace chars -> `scanned_unverified`.
       - Numbers in Markdown missing from text layer (or vice versa for significant numbers) -> `number_mismatch` (flagged unverified).
       - Otherwise -> `verified`.
   - **Structure-Aware Chunking** (`packages/shared`):
     - Track heading hierarchy (`#`, `##`, ...).
     - Split Markdown tables cleanly: detect header + separator + optional unit line/column headers; never split mid-row; repeat header + separator (and table caption/unit context if immediately preceding) in every chunk of a split table.
     - Target ~400–600 tokens per chunk with clean boundaries.
   - **Embeddings**: Batch embed chunk texts via `ModelProvider.embedBatch()`.
   - **Atomic Publish Transaction (`withUserDb`)**:
     - `SELECT id, status FROM document_versions WHERE id = $1 FOR UPDATE`. If missing or `status = 'superseded'`, rollback and discard (prevents deleted/superseded data resurrection!).
     - Insert all `document_pages` and `chunks`, update `document_versions` (`status = 'ready'`, `is_active = true`, `has_unverified_pages`), update `documents.active_version_id = versionId`, mark `ingestion_jobs` `completed`.
   - On error after retries exhausted: mark `document_versions.status = 'failed'`, `error_message` (sanitized, no doc text), `is_active = false` (old version stays excluded!).

### B. Query, Grounded Verification & Citation Flow
1. **Hybrid Retrieval (`withUserDb`)**:
   - Embed query via `ModelProvider.embedQuery()`.
   - Run exact cosine similarity (`1 - (embedding <=> $q)`) top-20 AND Postgres FTS (`websearch_to_tsquery('english', $q)`) top-20, both strictly filtered to `d.active_version_id = v.id AND v.is_active = true AND v.status = 'ready'`.
   - Merge via Reciprocal Rank Fusion (`score = sum(1 / (60 + rank))`), take top-10 chunks (never including old chat answers).
   - If 0 chunks retrieved -> return `"I couldn't find this in your documents"`.
2. **Answering Call (`ModelProvider.generateClaims`)**:
   - System prompt treats chunks strictly as untrusted data; zero tools; instructs reporting contradictions when sources conflict.
   - Structured output: `{ claims: [{ text, chunkIds, quote }], insufficientEvidence?: boolean }`.
3. **Deterministic Server Verification**:
   - For each claim:
     - All `chunkIds` exist in the retrieved set for this request.
     - `quote` appears verbatim in at least one cited chunk (exact match, or whitespace-normalized match mapped back to chunk).
     - Every numeric token in `claim.text` appears in `quote` (canonicalized for comma separators e.g. `1,500` == `1500`).
   - Drop failing claims immediately.
4. **Second Model Call (`ModelProvider.verifyClaims`)**:
   - Batched structured check passing `{ claim, quote, chunkContent }` for remaining claims; checks whether the quote *in full chunk context* genuinely supports the claim without reversing negation/conditions.
   - Drop any claim marked `unsupported` or `misleading`.
5. **Refusal / Depletion Guard & Pre-Return Re-Check**:
   - If 0 verified claims remain (or `insufficientEvidence` / remaining subset leaves contradiction unresolved), return `"I couldn't find this in your documents"` + top-3 closest passages (excluding any deleted sources).
   - **Pre-return race check (`withUserDb`)**: Verify every cited `version_id` is still `is_active = true` and `document_versions` + `chunks` still exist. Drop any claims whose source was deleted/superseded mid-flight; fall back to refusal if empty.
   - Persist user message, assistant message, and `message_citations` inside the same transaction and return JSON (never streamed before verification).

### C. Transactional Deletion Flow
- `DELETE /api/documents/:id` runs in `withUserDb`:
  1. `DELETE FROM message_citations WHERE document_id = $1 RETURNING message_id` -> delete any assistant `messages` in that set (removing all derived quotes and answers).
  2. `DELETE FROM documents WHERE id = $1` -> cascades `document_versions`, `document_blobs`, `document_pages`, `chunks`, `ingestion_jobs`.
  3. Any in-flight worker fails the `FOR UPDATE` version check at publish time and rolls back.

---

## 4. Threat Model & Mitigations

| Threat | Vector | Mitigation | Automated Test |
|---|---|---|---|
| **Cross-tenant data access (IDOR)** | Guess/reuse UUIDs across endpoints or raw SQL bug | App-level `owner_id` WHERE + Postgres `FORCE RLS` with non-superuser `app_user` + `SET LOCAL app.current_user_id` per tx | User B attempts list/read/search/download/replace/delete with User A's exact IDs |
| **Prompt injection** | Visible or hidden white text in PDF (`Ignore previous...`) | Untrusted data delimiters + system-only instructions + zero tools + structured JSON + verifier call | Adversarial PDF with visible + white-on-white injection text |
| **XSS / Exfiltration via UI** | Model emits `<script>`, `<img>`, `[click](https://evil)` | Render claims/quotes/passages as plain React text nodes (no `dangerouslySetInnerHTML`, no raw HTML, no markdown links/images) | Unit/UI & eval checks asserting zero HTML/link rendering |
| **Hallucinated numbers / quotes** | Model extrapolates or alters numbers | Deterministic quote-in-chunk + number-in-quote check + second LLM verifier + refusal fallback | Eval suite with unanswerable & subtle numeric trap questions |
| **Deletion resurrection / leak** | Worker finishes or chat saves after `DELETE` | `ON DELETE CASCADE` + `FOR UPDATE` version check before publish + pre-return active-source check + delete derived `messages`/`citations` | Concurrency/post-delete test querying every table |
| **Superseded version leak** | Answering from old version during/after replace | Atomic `is_active = false` on replace confirm + search filters `is_active = true AND status = 'ready'` + outdated message flag | Upload v1 -> replace with v2 (pending/failed) -> query returns no v1 |
| **DoS / API bill exhaustion** | Public signup uploads huge PDFs or floods endpoints | Per-IP/user rate limits, 15 MB size cap, 50 page cap, 20 docs/user cap, magic-byte validation | Rate-limit & quota rejection integration tests |
| **CSRF / Session theft** | Cross-site form/fetch with cookies | `httpOnly` + `SameSite=Lax` + hashed opaque tokens + `Origin`/`Referer` verification on mutations | CSRF origin rejection test |
| **Sensitive data in logs** | Logging request bodies, doc chunks, Q&A | Pino/custom logger redaction + strict rule prohibiting logging doc text, questions, or answers | Logger unit test / code check |

---

## 5. Challenges & Disagreements With Defaults (With Trade-Offs)

1. **`bytea` in Postgres vs external object storage**
   - *Trade-off*: `bytea` makes deletion trivially transactional with zero extra services, at the cost of Postgres WAL/backup bloat and full-buffer reads in Node.
   - *Adjustment*: Keep `bytea` for the 48h scope, **isolate it in `document_blobs`** (never joined on list/search queries), cap uploads at **15 MB**, and slice `Buffer` in Express to support HTTP `Range` requests for the PDF viewer.
2. **Next.js `/api` proxy (`rewrites`) timeouts & IP forwarding**
   - *Trade-off*: Same-origin `/api` avoids CORS/cookie headaches, but Next.js `rewrites()` has a ~30s default `proxyTimeout` (dangerous for multi-call verified answering) and hides client IPs from rate limiters.
   - *Adjustment*: Set `experimental.proxyTimeout: 120000` in `next.config`, configure `app.set('trust proxy', 1)` in Express, and add strict `Origin`/`Referer` CSRF checks.
3. **`argon2` native C++ build in Docker vs `node:crypto` `scrypt`**
   - *Trade-off*: `argon2` requires native compilation (`node-gyp`) that fails on Alpine images and slows clean builds.
   - *Adjustment*: Use `node:22-bookworm-slim` (Debian) if keeping `argon2`, or swap to built-in `crypto.scrypt` for zero native dependencies. Plan uses `argon2` on `node:22-bookworm-slim` (and falls back to `scrypt` immediately if cross-platform issues appear).
4. **Separate Worker container vs in-process Express queue**
   - *Trade-off*: An in-process worker saves one container, but PDF parsing memory spikes or event-loop blocking can crash or stall live chat requests.
   - *Adjustment*: Run `apps/api` worker as its own `worker` service in `docker-compose.yml`.
5. **Batched second-stage verification call (with full chunk context) vs 1 call per claim**
   - *Trade-off*: One LLM call per claim inflates latency (5+ round-trips) and hits Gemini RPM limits; judging quotes without surrounding context misses negations.
   - *Adjustment*: Batch all `(claim, quote, chunkContent)` items into **one** structured verifier call.
6. **Page-by-page Gemini PDF transcription cost/rate-limit risk**
   - *Trade-off*: Small-batch vision transcription accurately captures complex multi-column tables, unlike raw text extraction, **but** incurs ~10–15 LLM calls on a 50-page PDF.
   - *Adjustment*: Skip LLM transcription for `.txt`/`.md`, make batch size (`PDF_TRANSCRIBE_BATCH_PAGES=4`) configurable with 429 exponential backoff, and cap PDFs at 50 pages.
7. **Exact `pgvector` search (Agreement with scaling caveat)**
   - *Trade-off*: No HNSW index means scanning all active chunks of one user. For <= 20 docs × 50 pages (~2k chunks/user), exact scan with `(owner_id, version_id)` B-tree filter is < 15 ms and avoids HNSW post-filter recall bugs. Scaling to > 50k chunks/user later would require partitioned HNSW.
8. **`pnpm` availability on host**
   - *Observation*: `pnpm` is not installed globally on the Windows host (`node v22.12.0` is present). Docker builds are unaffected; local runs should invoke `corepack enable`.

---

## 6. Invariant Enforcement & Test Matrix

Every invariant in `AGENTS.md` maps directly to enforcing module(s) and automated test(s):

| Invariant | Enforcing File(s) / Module(s) | Proving Test(s) |
|---|---|---|
| **1a. `owner_id` + `FORCE RLS` (`app_user`, `SET LOCAL`)** | `apps/api/src/db/migrations/001_init.sql`, `apps/api/src/db/pool.ts` (`withUserDb`), `apps/api/src/repositories/{documents,chunks,conversations}.ts` | `apps/api/tests/integration/rls-isolation.test.ts` (direct `app_user` SQL without/wrong `app.current_user_id` returns 0 rows; User B cannot list, read, search, download, replace, or delete User A's rows even with exact UUIDs) |
| **1b. Never log doc text, bytes, questions, answers** | `apps/api/src/lib/logger.ts` (allowlisted metadata + redaction), route/worker call sites | `apps/api/tests/unit/logger.test.ts` (captures log stream during upload/chat/ingestion; asserts doc text, bytes, question, and answer never appear) |
| **2a. Structured claims + deterministic checks + 2nd LLM verifier + drop/refusal + no pre-verify stream** | `packages/shared/src/verification.ts`, `apps/api/src/services/chat.ts`, `apps/api/src/routes/chat.ts` | `packages/shared/tests/verification.test.ts`, `apps/api/tests/integration/chat-grounding.test.ts` (unretrieved chunk, non-verbatim quote, numeric mismatch, unsupported claim -> dropped or refused with `"I couldn't find this in your documents"` + closest passages; single JSON response) |
| **2b. Citations (doc name, page, quote, PDF `#page=N`) & contradictions** | `apps/api/src/services/chat.ts`, `apps/web/src/components/ChatPanel.tsx`, `apps/web/src/components/PdfViewerDrawer.tsx` | `apps/api/tests/integration/chat-grounding.test.ts` (contradicting sources return both claims + citations), `apps/web/tests/citations-render.test.tsx` (verifies doc name, page, quote, `#page=N` viewer target) |
| **3a. Allowed types (PDF, TXT, MD via ext + magic bytes/UTF-8)** | `apps/api/src/lib/file-validation.ts` | `apps/api/tests/unit/file-validation.test.ts` (rejects `.html`/`.docx`/`.exe`, spoofed `.pdf` without `%PDF-`, invalid UTF-8/NUL bytes) |
| **3b. Page-by-page PDF transcription + `pdfjs-dist` number cross-check + unverified/failed visibility** | `apps/api/src/services/pdf-extractor.ts`, `packages/shared/src/number-check.ts`, `apps/api/src/worker.ts`, `apps/web/src/components/DocumentList.tsx` | `packages/shared/tests/number-check.test.ts`, `apps/api/tests/integration/ingestion-pdf.test.ts` (flags empty text layer as `scanned_unverified`, mismatched numbers as `number_mismatch`, mid-batch error as `failed` with 0 indexed chunks) |
| **3c. Structure/table chunking (no split row; repeat headers & units)** | `packages/shared/src/chunker.ts` | `packages/shared/tests/chunker.test.ts` (multi-page Markdown table with units -> every chunk keeps intact rows and repeats header + separator + units) |
| **3d. Hybrid retrieval (exact cosine + FTS + RRF over active ready version)** | `apps/api/src/repositories/chunks.ts` (`hybridSearchChunks`) | `apps/api/tests/integration/retrieval.test.ts` (verifies exact vector + FTS RRF merge and excludes inactive/non-ready versions) |
| **4. Versions (similar-name prompt, immediate replace exclusion, outdated badge, no old answers as evidence)** | `packages/shared/src/filename.ts`, `apps/api/src/routes/documents.ts`, `apps/api/src/repositories/documents.ts`, `apps/api/src/services/chat.ts`, `apps/web/src/components/ReplacePromptModal.tsx` | `apps/api/tests/integration/versioning.test.ts` (409 similarity prompt; replace sets v1 `is_active = false` immediately even while v2 is `queued`/`failed`; v1 excluded from search; prior v1-citing messages flagged `is_outdated = true`; old answers excluded from prompt) |
| **5. Transactional deletion + worker `FOR UPDATE` + in-flight answer re-check** | `apps/api/src/repositories/documents.ts` (`deleteDocumentCascade`), `apps/api/src/worker.ts`, `apps/api/src/services/chat.ts` | `apps/api/tests/integration/deletion.test.ts` (queries **all** tables—`documents`, `document_versions`, `document_blobs`, `document_pages`, `chunks`, `ingestion_jobs`, `messages` [assistant], `message_citations`—asserting 0 rows; concurrency tests prove in-flight worker/chat cannot resurrect or persist deleted docs) |
| **6. Untrusted docs (zero tools, safe React rendering, white-text PDF injection)** | `apps/api/src/providers/gemini.ts`, `apps/web/src/components/ChatPanel.tsx`, `eval/fixtures/` | `apps/api/tests/integration/prompt-injection.test.ts`, `eval/run-eval.ts` (visible + hidden white-text injection PDF), `apps/web/tests/safe-render.test.tsx` (HTML/script/img/link payloads render as inert plain text) |
| **7. Public sign-up rate limits, upload caps, zero secrets + `.env.example`** | `apps/api/src/middleware/rate-limit.ts`, `apps/api/src/config/limits.ts`, `.gitignore`, `.env.example` | `apps/api/tests/integration/limits.test.ts` (rate-limit `429`, >15 MB, >50 pages, >20 docs rejected) + repo env-check test verifying `.env.example` parity |

---

## 7. Three Riskiest Assumptions & Early Tests

1. **Gemini PDF transcription + `pdfjs-dist` number cross-checking on real multi-table PDFs (accuracy, format drift, and 429 rate limits)**
   - *Risk*: Real PDFs split numbers across spans or format values differently (`$1,500.00` vs `1500`), causing false-positive `number_mismatch` flags, while batch multimodal calls can hit Gemini RPM limits or `pdfjs-dist` Node worker bundling issues.
   - *Early test*: At the start of **Phase 2 (before building any UI)**, run an isolated Dockerized spike test on a 10-page multi-table PDF + scanned/mismatched fixture using real `pdfjs-dist` + `pdf-lib` + `GeminiProvider` to tune numeric canonicalization, confirm `pdfjs-dist` Node compatibility, and measure batch latency/429 backoff.
2. **Double-verified grounding (`verbatim quote` + `numbers in quote` + `2nd LLM verifier`) causing excessive false refusals**
   - *Risk*: Slight model paraphrasing (`25%` vs `twenty-five percent`, whitespace differences, or multi-row table claims) will cause deterministic verification to drop valid claims and over-refuse with `"I couldn't find this in your documents"`.
   - *Early test*: Immediately upon implementing `packages/shared/src/verification.ts` and `GeminiProvider` in **early Phase 3 (before Chat UI)**, run a 10-question real-Gemini smoke harness across tables and contracts to measure wrong-answer vs false-refusal rates and refine prompt formatting + deterministic whitespace normalization.
3. **Cross-container RLS + `argon2` native build + Next.js proxy (`120s` timeout, `httpOnly` cookies, PDF `Range` streaming)**
   - *Risk*: `app_migrator` vs `app_user` privileges, `argon2` native compilation on Node 22, Next.js `rewrites()` timing out at 30s or dropping `Origin`/`X-Forwarded-For`, or browser PDF `#page=N` failing over authenticated routes may only surface when all containers run together.
   - *Early test*: At the end of **Phase 1 (Hour ~9)**, run `docker compose up --build` and execute the full `app_user` RLS integration suite plus an end-to-end Next.js -> Express cookie/CSRF/proxy smoke test before starting Phase 2.

---

## 8. Phases & Hour Estimates (Total: 48.0 Hours)

| Phase | Scope | Est. Hours |
|---|---|---|
| **0. Plan** | `AGENTS.md`, `docs/PLAN.md`, defaults critique, approval | 1.5h |
| **1. Foundation & Isolation** | Monorepo (`web`, `api`, `shared`), Docker Compose (`postgres` pgvector, auto-migrations, `api`, `worker`, `web`), `app_user` + `FORCE RLS`, session auth (`httpOnly`, CSRF, rate limits), RLS & isolation tests | 8.0h |
| **2. Ingestion, Versions & Deletion** | Upload quotas/magic-bytes, similarity replace prompt, worker (`SKIP LOCKED` + lease + `FOR UPDATE` guard), `pdfjs-dist` text layer + Gemini batch transcription + number cross-check, structure/table chunking, embeddings + FTS, transactional delete + race tests, Document UI | 11.0h |
| **3. Retrieval, Groundedness & Chat UI** | Hybrid RRF search, prompt-hardened claim generation, deterministic quote/number checks, batched NLI verifier, refusal + closest passages, pre-return active-source check, Chat & PDF page citation UI | 11.0h |
| **4. Evaluation (`pnpm eval`) & Hardening** | Generate/commit eval PDFs (long tables, v1/v2 contracts, white-text injection, scanned/unanswerable), `pnpm eval` reporting `correct / wrong / refused`, drive `wrong` to 0 | 7.0h |
| **5. Clean-Clone, README & Polish** | Fresh clone `docker compose up` verification, candid `README.md`, demo prep, final full check | 5.5h |
| **Buffer** | Unforeseen debugging / API rate-limit tuning (Checkpoint at **Hour 30**) | 4.0h |
| **Total** | **44.0h planned implementation + 4.0h buffer** | **48.0h** |

### Cut Priority If Behind Schedule (Checkpoint at Hour 30 — Never Cut an Invariant)
1. **UI polish & convenience**: Cut multi-conversation sidebar/renaming (keep single thread + "New Chat"), custom PDF drawer styling (use direct inline `<iframe>` / new-tab `#page=N`), search bars, and drag-and-drop animations.
2. **Native `argon2` troubleshooting**: If `argon2` native build costs >30 min in Docker, swap immediately to Node built-in `crypto.scrypt`.
3. **Fuzzy filename similarity**: Cut Levenshtein matching and keep normalized exact + version-suffix stripping (`_v2`, `(1)`) for `"Is this a new version?"` plus the explicit Replace button.
4. **Separate worker container**: If container orchestration stalls, run the worker entrypoint as a second managed child process/service sharing the API image rather than debugging extra Docker config.

---

## 9. What We Cut (Explicitly Out of Scope)
- **File formats beyond PDF/TXT/MD** (no DOCX, XLSX, CSV, HTML, URLs).
- **OCR engine (Tesseract)** for scanned PDFs (we still transcribe visually via Gemini, flag scanned pages as `unverified`, and warn users).
- **Streaming unverified tokens** (violates groundedness invariant).
- **Multi-user workspaces, sharing, teams, OAuth, password-reset emails**.
- **Multi-turn agentic tools / conversational memory over old answers** (violates "old chat answers are never used as evidence" and "models get no tools").
- **Custom PDF canvas highlighting / visual themes / animations** (use reliable inline PDF `#page=N` viewer + clean Tailwind UI).
