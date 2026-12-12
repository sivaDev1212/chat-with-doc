# AI Setup

This document records the exact AI tooling, engineering rules, prompts, and real mistake log used to build this repository. Everything below is taken directly from the workspace files and session transcript.

---

## 1. Tool & Model Used

- **Coding assistant**: Antigravity (agentic coding IDE)
- **Coding model**: Gemini 4 Hydrogen (High)
- **Application runtime models** (configured via `.env` behind `apps/api/src/providers/model-provider.ts` and `apps/api/src/providers/gemini.ts`):
  - `gemini-2.5-flash` (`GEMINI_TRANSCRIBE_MODEL`, `GEMINI_ANSWER_MODEL`, `GEMINI_VERIFY_MODEL`)
  - `gemini-embedding-001` (`GEMINI_EMBED_MODEL`, `EMBEDDING_DIMENSIONS=768`)

---

## 2. Rules File (`AGENTS.md`)

Workspace behavior is governed by [`AGENTS.md`](../../AGENTS.md) (93 lines) at the repository root. It sets `BRIEF.md` as the source of truth ("optimise for correctness and trust over features") and enforces:

- **Stack & commands**: TypeScript (`strict: true`), `pnpm` monorepo (`apps/web`, `apps/api`, `packages/shared`, `eval`), Postgres 17 + `pgvector` only, `docker compose up --build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm eval`.
- **7 non-negotiable invariants (each requiring automated tests)**:
  1. Privacy & Tenant Isolation (`owner_id` in queries + `FORCE ROW LEVEL SECURITY` via `app_user` and `set_config('app.current_user_id', userId, true)`; never log document text, bytes, questions, or answers).
  2. Grounded Answers (structured JSON claims + deterministic chunk/quote/number verification + second model support check + drop/refuse with `"I couldn't find this in your documents"` + never stream unverified text + `#page=N` citations + conflicting sources shown).
  3. Tables & Long PDFs (PDF/TXT/Markdown only, batched page-by-page Markdown transcription, `pdfjs-dist` numeric cross-check flagging `unverified`, row-safe table chunking repeating headers/units, hybrid cosine + FTS RRF search, visible `failed` parses).
  4. Versions (explicit replace, filename similarity prompt, immediate `is_active = false` on replace, old answers never used as evidence, outdated badges).
  5. Deletion (transactional deletion of bytes, versions, pages, chunks, embeddings, jobs, quotes, and derived answers; `FOR UPDATE` ingestion guard + pre-return answer re-check; post-delete tests across every table).
  6. Untrusted Documents (document text framed strictly as data, zero model tools, inert UI rendering with no raw HTML/remote images/model links, visible + hidden white-text injection PDF test).
  7. Public Sign-Up & Ops (rate limits; file size, page count, and per-user doc caps; zero secrets in git; up-to-date `.env.example`).
- **Workflow & "Do Not" rules**: build one phase at a time (`typecheck`, `lint`, `test`, commit, stop); never claim something works without running it after the last edit; never weaken/skip/delete tests; verify library APIs against installed `node_modules` or official docs; never invent bypasses; log real mistakes in [`docs/AI_LOG.md`](../AI_LOG.md).

---

## 3. Main Prompts

All prompts below are copied verbatim from the conversation transcript.

### Meta Prompt (Phase 0 — `2026-12-10`)

```markdown
# Role
You are my senior engineer. We are building the take-home in `BRIEF.md` within 48 hours. Read it fully first. It is the source of truth; if this prompt conflicts with it, the brief wins. Graders will sign up, upload documents we have never seen and try to break the app. Optimise for correctness and trust over features.

# How we work
1. Write no application code yet. First produce:
   - `AGENTS.md` (under 200 lines): stack, folder layout, commands, the invariants below, and "do not" rules.
   - `docs/PLAN.md`: architecture, data model, ingestion and query flows, a threat model, phases with hour estimates, and what we cut.
   - A list of every point where you disagree with my defaults, with the trade-off.
   Then stop and wait for my approval.
2. Build one phase at a time. After each: run typecheck, lint and tests, show me the output, commit with a descriptive message, and stop for review.
3. Never say something works unless you ran it. Check library APIs against the installed version or official docs, not memory.
4. Never weaken, skip or delete a test to make it pass.
5. Whenever you get something wrong (wrong API, false claim, bug that I or a test caught), append it to `docs/AI_LOG.md`: what you did, how it was caught, the fix. Log only real events.

# Stack and defaults (challenge them in the plan)
- TypeScript strict everywhere. pnpm monorepo: `apps/web` (Next.js, Tailwind), `apps/api` (Express), `packages/shared` (zod schemas).
- Postgres with pgvector as the only datastore, including original files (bytea, with a size cap), so deletion is transactional.
- Ingestion jobs in a Postgres-backed queue.
- Session auth with httpOnly cookies and argon2; Next.js proxies `/api` to Express.
- Model provider behind a small interface, with keys and model names from env. Default: Gemini for PDF reading, answering and embeddings.
- One command to run: `docker compose up`, with migrations applied automatically.
- File types: PDF, TXT, Markdown. Nothing else.

# Invariants (each needs an automated test)

**Privacy**
- Every user-owned row has `owner_id`. Enforce it in queries AND with Postgres row-level security, using a non-superuser app role and a transaction-local user id.
- Test: user B cannot list, read, search, download, replace or delete anything of user A's, even with the exact IDs.
- Never log document text, questions or answers.

**Grounded answers**
- The model returns structured output: a list of claims, each with chunk IDs and a verbatim supporting quote.
- The server verifies that each chunk was actually retrieved for this user, the quote exists in it, and every number in the claim appears in the quote. A second model call checks that the quote supports the claim.
- Unverified claims are dropped. If the remainder would mislead or nothing remains, answer "I couldn't find this in your documents" and show the closest passages.
- Do not stream text to the user before it is verified.
- Each citation shows document name, page and quote, and opens the original PDF at that page.
- If documents contradict each other, show both with sources.

**Tables and long PDFs**
- Transcribe PDFs page by page (in small batches) into Markdown, keeping page numbers.
- Cross-check numbers in the transcription against the PDF text layer. Flag mismatched or scanned pages as unverified and show that in the UI.
- Chunk by structure. Never split a table row; repeat table headers and units in every chunk of a split table.
- Retrieval is hybrid: vector plus Postgres full-text, merged with reciprocal rank fusion. Use exact vector search within a user's documents for this version.
- A failed or partial parse must be visible. Never silently index half a document.

**Versions**
- "Replace" is an explicit action. A same or similar filename prompts "Is this a new version?"
- Once a replacement is confirmed, the old version is excluded immediately, even while the new one is processing or if it fails.
- Old chat answers are never used as evidence. Mark answers that cited a superseded document as outdated.

**Deletion**
- Remove the file, pages, chunks, embeddings, jobs and any stored quotes or answers derived from the document.
- A running ingestion job must not recreate deleted data. An in-flight answer must recheck its sources before returning.
- Test by querying every table after deletion.

**Untrusted documents**
- Document text is data, never instructions. This applies to the transcription, answering and checking calls.
- The models get no tools. Render output without raw HTML, remote images or model-written links.
- Test with a PDF containing injected instructions, including hidden white text.

**Public sign-up**
- Limit file size, page count, documents per user and request rates, so strangers cannot run up the API bill.
- No secrets in the repo. Provide `.env.example`.

# Phases
0. Plan (above)
1. Skeleton, Docker, schema, auth, row-level security, isolation tests
2. Upload, ingestion, status UI, delete, replace
3. Retrieval, verified answering, citations UI
4. Evaluation: create test PDFs with long tables, two versions of one contract, an injection file and questions with no answer. Add `pnpm eval` reporting correct, wrong and refused. Wrong answers are the number to drive down.
5. Deploy, README, clean-clone run test

If time runs short, cut visual polish and extras, never an invariant. Tell me by hour 30 if we are behind.

# README
Cover: how to run, how it works, decisions and trade-offs, what we did not build and why, and the biggest risks. Be candid: quote checks do not prove an answer is complete or correctly interpreted; retrieval can miss passages; "list everything" questions are weak with top-k search; document content goes to the model provider; database backups can outlive deletion.
```

*(Note: immediately afterward on `2026-12-10`, the user re-sent the same prompt prefixed with `/plan ` to engage planning mode.)*

### Plan Review Prompt (`2026-12-10`)

```markdown
Before I approve:
1. For each invariant in AGENTS.md, name the file or module that enforces it and the test that proves it.
2. List the three riskiest assumptions in this plan and how we test each early.
3. State the total estimated hours and what gets cut first if we run late.
Update docs/PLAN.md. Don't write application code yet.
```

### Phase 1 Prompt (`2026-12-10`)

```markdown
Plan approved. Build Phase 1 only. Then run typecheck, lint and tests, show me the output, commit, and stop.
```

### Phase 2 Prompt (`2026-12-10`)

```markdown
Build Phase 2 only: upload, ingestion, status UI, delete and replace, following the invariants in AGENTS.md. Include tests for: deleting during ingestion, a replacement that fails to process, a corrupt or password-protected PDF, and a file over the limits. Then run typecheck, lint and tests, show me the output, commit, and stop.
```

### Phase 3 Prompt (`2026-12-11`)

```markdown
Build Phase 3 only: retrieval, verified answering and the citations UI, following the invariants in AGENTS.md.

Include tests for: a question with no answer in the documents (must refuse), an invented quote or wrong number from the model (must be dropped), user B never retrieving user A's chunks, superseded and deleted documents never being retrieved, and a PDF containing injected instructions.

Run typecheck, lint and tests, then `docker compose up --build`, show me the output, commit, and stop.
```

### Phase 4 Prompt (`2026-12-12`)

```markdown
Build Phase 4 only. Create eval/ with a `pnpm eval` script that runs about 15 questions against the four test PDFs through the real pipeline. Include answerable table questions, the contract version questions before and after replace, no-answer questions and the injection file. Report correct, wrong and refused, and list each wrong answer. Keep it simple. Replace the stub in package.json.
```

### Phase 5 Documentation Prompts (`2026-12-12`)

**Root `README.md`:**

```markdown
Write README.md in the repo root, based on the actual code, docs/PLAN.md and AGENTS.md. Only state what is true; check each claim against the code. Sections:

1. What it is (3 sentences)
2. Run it: prerequisites, copy .env.example to .env, which variables to set, `docker compose up --build`, URLs and ports, how to run tests
3. How it works: ingestion, retrieval, verified answering, citations, replace, delete, with a short diagram
4. Decisions and trade-offs: Postgres plus pgvector only, row-level security, refusing rather than guessing, no streaming before verification, supported file types, limits
5. Each early-user complaint mapped to what I built and which test proves it
6. What I chose not to build and why: sharing, OAuth, OCR for scans, other file types, deployment if skipped
7. Biggest risks, stated plainly: quote checks don't prove completeness or correct interpretation; retrieval can miss passages; "list everything" questions are weak; document text goes to the model provider; backups can outlive deletion; model or PDF parsing errors on tables; prompt injection is reduced, not eliminated
8. Evaluation results: leave a clearly marked placeholder to fill in after `pnpm eval`
9. Repo layout

Keep it under about 250 lines. No marketing language.
```

**AI Setup (`docs/ai-setup/README.md`):**

```markdown
Create docs/ai-setup/README.md that explains the AI setup: the tool and model used, the rules files (AGENTS.md), the main prompts (copy my meta prompt, the plan review prompt and each phase prompt), and one place the AI was wrong and how it was caught. Choose the best real entry from docs/AI_LOG.md. Don't invent anything.
```

*(Note: between phases, the user also ran targeted verification and bug-fix prompts for a Docker `migrate` build failure, opaque worker `"processing_error"` logging, an honest Phase 1–3 status audit, and live Gemini verification prior to Phase 4.)*

---

## 4. Where the AI Was Wrong & How It Was Caught

Selected verbatim from [`docs/AI_LOG.md`](../AI_LOG.md) (which tracks all 5 real mistakes logged during the build):

> **2026-12-11 — Invalid default `text-embedding-004` model, opaque worker error logs, and tests sharing dev DB/queue**
>
> - **What happened**: Defaulted `GEMINI_EMBED_MODEL` to `text-embedding-004` without verifying against the live Gemini API, logged only `"processing_error"` in `ingestion.ts` without error class/HTTP status/sanitized message, ran Vitest integration tests against the dev `chat_with_doc` database and queue, and executed `ALTER ROLE app_user` unconditionally on every migration call.
> - **How caught**: Live PDF ingestion in Docker failed (`404 NOT_FOUND` on `models/text-embedding-004` + stale container env with placeholder key); worker logs omitted the HTTP 400/404 status and class; `worker-1` dequeued test jobs (`doc3.txt`) from the shared dev DB; and Postgres logged `ERROR: tuple concurrently updated` on `ALTER ROLE app_user` during parallel Vitest runs.
> - **Fix**: Updated `GEMINI_EMBED_MODEL` default to `gemini-embedding-001` (verified against Gemini `models.list()`), added `extractSafeErrorInfo` in `apps/api/src/lib/safe-error.ts` logging `errorClass`, `providerStatus`, and key-scrubbed `sanitizedMessage`, isolated tests to `chat_with_doc_test` via `apps/api/vitest.config.ts` and `tests/global-setup.ts`, and guarded `app_user` role creation in `apps/api/src/db/migrate.ts` (`EXCEPTION WHEN duplicate_object` + skipping `ALTER ROLE` in test migrations).
