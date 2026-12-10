# AGENTS.md — Engineering Rules & Project Guide

Source of truth: `BRIEF.md`. Optimise for **correctness and trust** over features.

## Stack
- **Language**: TypeScript (`strict: true`) throughout.
- **Monorepo**: `pnpm` workspaces (`corepack enable` for Node 22).
- **Frontend (`apps/web`)**: Next.js (App Router), Tailwind CSS. Proxies `/api/*` to Express.
- **Backend (`apps/api`)**: Express HTTP API + separate Postgres-backed ingestion worker entrypoint.
- **Shared (`packages/shared`)**: Zod schemas, shared types, verification helpers.
- **Database**: PostgreSQL 17 + `pgvector` (only datastore, including capped `bytea` file blobs in `document_blobs`).
- **Auth**: Opaque session tokens (`httpOnly`, `SameSite=Lax`, SHA-256 hashed in DB), password hashing via `argon2` (or `scrypt`—see `docs/PLAN.md`), Origin/Referer CSRF check.
- **AI**: Behind `ModelProvider` interface (`GEMINI_API_KEY`, model names from env). Default: Gemini for PDF transcription, answering, verification, and embeddings.
- **Runtime**: `docker compose up` starts Postgres, runs migrations automatically, and boots `api`, `worker`, and `web`.

## Folder Layout
```text
.
├── AGENTS.md
├── BRIEF.md
├── docs/
│   ├── PLAN.md
│   └── AI_LOG.md          # Log real AI mistakes, how caught, and fix
├── apps/
│   ├── web/               # Next.js + Tailwind UI
│   └── api/               # Express API, worker, DB migrations, eval runner
├── packages/
│   └── shared/            # Zod schemas, chunking/verification types & utils
├── eval/                  # Eval fixtures (PDFs) and pnpm eval harness
├── docker-compose.yml
└── .env.example
```

## Commands
- `docker compose up --build` — Boot full stack + auto-migrate DB.
- `pnpm typecheck` — Strict TypeScript check across all workspaces.
- `pnpm lint` — ESLint across all workspaces.
- `pnpm test` — Unit + Postgres/RLS/API integration tests.
- `pnpm eval` — Run groundedness, table, version, injection, and refusal eval suite.

## Non-Negotiable Invariants (Each Must Have Automated Tests)

### 1. Privacy & Tenant Isolation
- Every user-owned row has `owner_id` (UUID).
- Enforce `owner_id` **both** in SQL queries **and** with Postgres RLS (`ENABLE` + `FORCE ROW LEVEL SECURITY`) using a non-superuser, non-`BYPASSRLS` role (`app_user`) and transaction-local `set_config('app.current_user_id', userId, true)`.
- User B must never list, read, search, download, replace, or delete anything of User A's, even with exact UUIDs.
- **Never** log document text, file bytes, user questions, or model answers.

### 2. Grounded Answers
- Model returns structured JSON: list of claims, each with `chunkIds` and a `quote` (verbatim from chunk).
- Server verifies deterministically: (a) every chunk was actually retrieved for this user & active version, (b) quote exists in the chunk, (c) every number in the claim appears in the quote.
- Second model call checks that each quote (in chunk context) actually supports its claim.
- Drop unverified claims. If nothing remains or dropping would mislead, respond `"I couldn't find this in your documents"` and show closest passages.
- **Never** stream unverified text to the user.
- Citations show document name, page number, and quote, and open the original PDF at that page.
- Show conflicting sources when documents contradict each other.

### 3. Tables & Long PDFs
- Allowed types: **PDF, TXT, Markdown** only (validate extension + magic bytes/UTF-8).
- Transcribe PDFs page by page (small batches) into Markdown, keeping page numbers.
- Cross-check numbers in LLM transcription against the PDF text layer (`pdfjs-dist`). Flag mismatched or scanned pages as `unverified` and surface in UI.
- Chunk by structure. Never split a table row; repeat table headers and units in every chunk of a split table.
- Retrieval: hybrid exact cosine vector search (over user's active ready version) + Postgres FTS, merged via Reciprocal Rank Fusion (RRF).
- Failed or partial parses must be clearly visible (`failed`); never silently index half a document.

### 4. Versions
- "Replace" is an explicit action. Same/similar filename prompts `"Is this a new version?"`
- Confirming replacement immediately excludes the old version (`is_active = false`), even while the new version is processing or if it fails.
- Old chat answers are never used as evidence. Mark answers that cited a superseded document as outdated.

### 5. Deletion
- Transactional deletion removes file bytes, versions, pages, chunks, embeddings, jobs, and any stored quotes or answers derived from the document.
- A running ingestion job must not resurrect deleted data (`FOR UPDATE` existence guard + `ON DELETE CASCADE`).
- An in-flight answer must re-verify its source chunks/versions before persisting or returning.
- Automated tests must query **every** table after deletion.

### 6. Untrusted Documents
- Document text is untrusted data, never instructions (in transcription, answering, and verification prompts).
- Models receive **zero tools**.
- Render model/document output without raw HTML, remote images, or model-written links.
- Test with an adversarial PDF containing visible and hidden white-text prompt injections.

### 7. Public Sign-Up & Ops
- Rate-limit auth, upload, and chat endpoints; cap file size, page count, and documents per user.
- Zero secrets in git. Keep `.env.example` up to date.

## Workflow & "Do Not" Rules
1. Work one phase at a time. After each phase: run `typecheck`, `lint`, and `test`, show output, commit with a descriptive message, and stop for review.
2. **Do not** claim anything works unless you ran it and observed passing output after the final edit.
3. **Do not** weaken, skip, or delete a test to make it pass.
4. **Do not** guess library APIs—check installed `node_modules` types or official docs.
5. **Do not** invent undocumented workarounds or bypasses; report blockers.
6. Whenever you make a real mistake (wrong API, false claim, bug caught by user/test), append an entry to `docs/AI_LOG.md` (what happened, how caught, fix).
