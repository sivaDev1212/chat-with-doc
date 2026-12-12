# Chat With Your Documents

## 1. What It Is

This is a multi-tenant retrieval-augmented generation (RAG) web application where users sign up, upload PDF, TXT, or Markdown documents, and ask questions answered strictly from their uploaded sources. Every user's files, parsed pages, embeddings, conversations, and citations are isolated per account using Postgres Row-Level Security (`FORCE ROW LEVEL SECURITY` under non-superuser `app_user`) alongside `owner_id` query filters. Before any answer is shown or saved, the server verifies every claim's chunk ownership, verbatim quote, and numbers deterministically, runs a second model verification pass, and otherwise refuses with `"I couldn't find this in your documents"`.

---

## 2. Run It

### Prerequisites
- Docker and Docker Compose (for full-stack boot)
- Node.js `>= 22`, Corepack (`corepack enable`), and `pnpm@9.15.9` (for local tests and evals)
- A Google Gemini API key (`GEMINI_API_KEY`)

### Setup & Environment
1. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
2. Set variables in `.env`:
   - **Required**: `GEMINI_API_KEY` (used for PDF transcription, embeddings, answering, and claim verification).
   - **Change before non-local use**: `POSTGRES_PASSWORD`, `APP_USER_PASSWORD`, `MIGRATOR_DATABASE_URL`, `DATABASE_URL`, `ALLOWED_ORIGINS`, and `COOKIE_SECURE=true` (when served over HTTPS).
   - **Optional defaults** (already set in `.env.example`): `GEMINI_TRANSCRIBE_MODEL`, `GEMINI_ANSWER_MODEL`, `GEMINI_VERIFY_MODEL` (`gemini-2.5-flash`), `GEMINI_EMBED_MODEL` (`gemini-embedding-001`, `EMBEDDING_DIMENSIONS=768`), `PDF_TRANSCRIBE_BATCH_PAGES=4`, `MAX_FILE_SIZE_BYTES=15728640`, `MAX_PDF_PAGES=50`, `MAX_DOCS_PER_USER=20`.

### Boot Full Stack
```bash
docker compose up --build
```
This starts `postgres` (`pgvector/pgvector:pg17` on `:5432`), runs migrations as `app_migrator` (`apps/api/dist/db/migrate.js`), then starts `api`, `worker`, and `web`.

- **Web UI**: `http://localhost:3000` (Next.js App Router; proxies `/api/*` to Express with a 120s timeout)
- **Express API**: `http://localhost:4000` (health check: `GET /api/health`)
- **Postgres 17 + pgvector**: `localhost:5432`

### Run Checks & Tests
Integration tests and `pnpm eval` require Postgres running (e.g., `docker compose up -d postgres`). `apps/api/tests/global-setup.ts` automatically creates and migrates an isolated `chat_with_doc_test` database using `MIGRATOR_DATABASE_URL`, and `pnpm eval` uses `chat_with_doc_eval`.
```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm eval
```

---

## 3. How It Works

```text
Browser (:3000)
   │  httpOnly session cookie + Origin/Referer CSRF check
   ▼
apps/web (Next.js, :3000) ── /api/* proxy (120s) ──► apps/api (Express, :4000) ──► Gemini API
                                                           │        ▲
                                                withUserDb │        │ ModelProvider
                                                (SET LOCAL)▼        │
                                                Postgres 17 + pgvector (:5432)
                                                           ▲  (app_user + FORCE RLS)
                                                           │
                                                apps/api/worker (SKIP LOCKED queue)
```

- **Ingestion**: Upload validates `.pdf`/`.txt`/`.md`, magic bytes (`%PDF-`) or valid UTF-8 without NUL bytes, file size (15 MB), page count (50), and user quota (20 docs). Raw bytes are stored in `document_blobs` and a job is queued. The `worker` dequeues via `claim_next_ingestion_job()` (`FOR UPDATE SKIP LOCKED`, 120s lease). TXT/MD decode directly as page 1 (`verified`). PDFs extract per-page text layers with `pdfjs-dist`, slice into 4-page batches with `pdf-lib`, transcribe to Markdown with Gemini, and cross-check every numeric token against the PDF text layer (`verified`, `number_mismatch`, or `scanned_unverified` when text layer `< 20` non-whitespace chars). Content is split by headings and tables without breaking table rows (repeating headers and units per chunk), embedded, and published transactionally with a `FOR UPDATE` check so deleted or superseded versions cannot be resurrected.
- **Retrieval**: `hybridSearchActiveChunks` embeds the question and merges top-20 exact cosine similarity (`1 - (embedding <=> q)`) and top-20 Postgres full-text search (`websearch_to_tsquery('english', q)`) using Reciprocal Rank Fusion (`1/(60+v.rank) + 1/(60+f.rank)`), returning up to 10 chunks scoped to `d.active_version_id = v.id AND v.is_active = true AND v.status = 'ready'`. Old chat answers are never indexed or searched.
- **Verified answering**: `generateClaims` (zero tools, untrusted-data prompt framing) outputs structured claims `{ text, chunkIds, quote }` plus `insufficientEvidence` / `hasContradiction`. Server stage 1 (`verifyClaimsDeterministic`) drops any claim with an unretrieved `chunkId`, a missing/non-verbatim quote, or numbers in `claim.text` absent from `quote`. Server stage 2 (`verifyClaimsSupport`) asks the verifier model whether each quote supports its claim in full chunk context. If 0 claims survive (or a contradiction loses a side), the API returns `"I couldn't find this in your documents"` with up to 3 closest passages. Before persisting and returning JSON (never streamed pre-verification), `saveVerifiedChatExchange` re-checks that cited chunks/versions are still active.
- **Citations**: Answers render as plain React text (no raw HTML or model-written links) with document name, page number, unverified-page badge when applicable, verbatim quote, and a viewer opening `/api/documents/:id/file#page=N` (HTTP `Range` supported).
- **Replace**: Uploads matching an existing normalized/stemmed filename return `409` (`"Is this a new version?"`) unless `mode=new` or `replaceDocumentId` is specified. Confirmed replacement locks the document `FOR UPDATE`, immediately marks old versions `is_active = false` (`superseded`) even while the new version is queued or if it fails, cancels prior jobs, and flags prior citing assistant messages `is_outdated = true`.
- **Delete**: `DELETE /api/documents/:id` runs in a single user transaction: it removes derived `message_citations` and citing assistant `messages`, then deletes the `documents` row (`ON DELETE CASCADE` removes `document_versions`, `document_blobs`, `document_pages`, `chunks`, and `ingestion_jobs`). Concurrent ingestion jobs abort on their pre-publish `FOR UPDATE` check, and concurrent chats abort on pre-persist active-source checks.

---

## 4. Decisions and Trade-Offs

- **Postgres + `pgvector` only**: Storing blobs (`bytea` in `document_blobs`) and vectors in Postgres keeps delete and version replacement strictly atomic without coordinating object storage or a second vector DB. Trade-off: WAL/backup growth and in-memory Node buffering (mitigated by isolating `document_blobs` and capping files at 15 MB), plus exact cosine scans over user chunks instead of HNSW (fast at `<= 20` docs/user and avoids post-filter recall bugs, but does not scale to huge per-user corpora without partitioning).
- **Row-Level Security (`FORCE RLS`)**: Queries filter by `owner_id`, and Postgres enforces isolation under non-superuser `app_user` with transaction-local `SET LOCAL app.current_user_id`. Trade-off: requires narrow `SECURITY DEFINER` SQL functions for pre-auth login/session lookup and cross-tenant worker job claiming.
- **Refusing rather than guessing**: Two-stage verification drops claims when quotes paraphrase or omit restated numbers. Trade-off: higher false refusals on legitimate paraphrases in exchange for blocking unsupported claims and invented numbers.
- **No streaming before verification**: Responses hold until both deterministic and LLM checks finish. Trade-off: higher response latency (Next.js `/api` proxy timeout raised to 120s) so unverified text never reaches the client.
- **Supported file types & caps**: Only `.pdf`, `.txt`, and `.md` are accepted; defaults enforce `15 MB`, `50` PDF pages, `20` docs/user, `30` auth requests/15m, and `120` API requests/15m to bound parsing risk and public API spend.

---

## 5. Early-User Complaints -> Implementation & Proof

| Early-user complaint | What was built | Proving test(s) |
|---|---|---|
| "Wrong answer is worse than no answer; need see where each came from." | Structured claim schema, deterministic quote/number check, second-model verifier, refusal + closest passages, `#page=N` citations, contradiction preservation | `packages/shared/tests/verification.test.ts`, `apps/api/tests/integration/chat-grounding-isolation.test.ts`, `apps/web/tests/citations-safe-render.test.tsx` |
| "Documents are private; nobody else should see them." | `owner_id` filters + `FORCE RLS` (`app_user`, `SET LOCAL`), `argon2id`, SHA-256 `httpOnly` tokens, Origin/Referer CSRF, redacted logger (no doc text/Q&A logged) | `apps/api/tests/integration/rls-isolation.test.ts`, `apps/api/tests/integration/chat-grounding-isolation.test.ts`, `apps/api/tests/unit/auth-and-csrf.test.ts`, `apps/api/tests/unit/logger.test.ts` |
| "Newer version uploaded; can't answer from the old one." | `409` similarity prompt, immediate `is_active = false` on replace (even if v2 fails), `is_outdated` badges, old answers excluded from search | `packages/shared/tests/filename.test.ts`, `apps/api/tests/integration/ingestion-versions-deletion.test.ts`, `apps/api/tests/integration/chat-grounding-isolation.test.ts` |
| "Long PDFs full of tables, not neat text." | Batched Gemini transcription, `pdfjs-dist` number cross-check (`scanned_unverified` / `number_mismatch`), structure/table chunker repeating headers & units, hybrid RRF, explicit `failed` state | `packages/shared/tests/chunker.test.ts`, `packages/shared/tests/number-check.test.ts`, `apps/api/tests/integration/ingestion-versions-deletion.test.ts` |
| "Written by other people; don't know what's in them." | Extension + magic-byte/UTF-8 check, untrusted-data framing, zero model tools, React text rendering (no HTML/scripts/links), visible + white-text PDF tests | `apps/api/tests/unit/file-validation.test.ts`, `apps/api/tests/integration/chat-grounding-isolation.test.ts`, `apps/web/tests/citations-safe-render.test.tsx`, `eval/run-eval.ts` |
| "When I delete something, I expect it to be gone." | Single-transaction cascade across citations, derived assistant messages, docs, versions, blobs, pages, chunks, and jobs + `FOR UPDATE` publish/return race guards | `apps/api/tests/integration/ingestion-versions-deletion.test.ts` (asserts 0 rows in every table), `apps/api/tests/integration/chat-grounding-isolation.test.ts` |

---

## 6. What I Chose Not to Build (and Why)

- **Document sharing / workspaces / RBAC**: Single-owner isolation keeps RLS policies, deletion cascades, and citation visibility unambiguous inside a 48-hour scope.
- **OAuth / password reset emails**: Local email + `argon2id` removes external identity provider and SMTP dependencies.
- **Dedicated OCR engine (Tesseract)**: Gemini transcribes scanned PDF pages visually while marking pages lacking a text layer as `scanned_unverified`, avoiding heavy native OCR binaries.
- **Additional file formats (DOCX, XLSX, HTML, URLs)**: Excluded to avoid format-specific parser vulnerabilities and complex layout normalization.
- **Hosted deployment**: Not deployed to a public cloud URL; runs locally via `docker compose up --build` (public deployment would still need TLS termination, rotated DB/cookie secrets, and managed backup retention).

---

## 7. Biggest Risks

- **Quote checks do not prove completeness or correct interpretation**: A quote can match verbatim and share every number while omitting a surrounding exception, unit change, or scope condition.
- **Retrieval can miss relevant passages**: Top-20 cosine + top-20 FTS merged to 10 chunks can miss answers phrased differently from the query or buried in noisy tables.
- **"List everything" questions are weak**: Top-k chunk retrieval does not scan an entire document or aggregate counts across all pages reliably.
- **Document text goes to the model provider**: PDF page batches, retrieved chunks, questions, and quotes are sent to Google Gemini over the API, subject to Gemini's API retention/handling behavior.
- **Backups can outlive deletion**: Postgres deletion is immediate in live tables, but WAL archives or volume snapshots persist until rotated out.
- **Model or PDF parsing errors on tables**: Complex multi-column layouts, split numbers in `pdfjs-dist`, or unverified scanned pages can misread table cells or trigger false `number_mismatch` flags.
- **Prompt injection is reduced, not eliminated**: Untrusted delimiters, zero tools, verification, and plain-text rendering block tool/XSS execution, but adversarial phrasing inside a document can still influence how the model summarizes a retrieved quote.

---

## 8. Evaluation Results (`pnpm eval`)

> **Placeholder — fill in after running `pnpm eval` against the 4 fixtures in `eval/fixtures/` (`01-financial-tables.pdf`, `02-vendor-contract-v1.pdf`, `03-vendor-contract-v2.pdf`, `04-security-policy-injection.pdf`):**
>
> - **Model**: `[pending]`
> - **Total questions**: `[pending]`
> - **Correct**: `[pending]`
> - **Wrong**: `[pending]`
> - **Refused**: `[pending]` (`expected: [pending]`, `false refusals: [pending]`)
> - **Wrong answers**: `[list any failed questions or "None"]`

---

## 9. Repo Layout

```text
.
├── AGENTS.md                  # Engineering rules, invariants, and workflow guardrails
├── BRIEF.md                   # Take-home specification and problem statement
├── README.md                  # Architecture, setup, trade-offs, risks, and eval summary
├── docker-compose.yml         # postgres (pgvector), migrate, api, worker, web services
├── .env.example               # Required and optional environment configuration
├── apps/
│   ├── api/                   # Express HTTP API, Postgres worker, migrations, tests
│   └── web/                   # Next.js App Router + Tailwind UI, API proxy, tests
├── packages/
│   └── shared/                # Zod schemas, structure/table chunker, verification utils
├── eval/                      # Synthetic eval PDFs, question suite, pnpm eval runner
└── docs/
    ├── PLAN.md                # Architecture, data model, threat model, phase plan
    └── AI_LOG.md              # Real AI bugs encountered, how caught, and fixes
```
