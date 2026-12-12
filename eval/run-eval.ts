import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import dotenv from "dotenv";
import { Pool } from "pg";
import request from "supertest";
import { REFUSAL_MESSAGE, type ChatMessageDto } from "@chat-with-doc/shared";
import { createApp } from "../apps/api/src/app.js";
import { loadEnv } from "../apps/api/src/config/env.js";
import { runMigrations } from "../apps/api/src/db/migrate.js";
import { createDbPool } from "../apps/api/src/db/pool.js";
import { createLogger } from "../apps/api/src/lib/logger.js";
import { GeminiModelProvider } from "../apps/api/src/providers/gemini.js";
import { MockModelProvider } from "../apps/api/src/providers/mock.js";
import type { ModelProvider } from "../apps/api/src/providers/model-provider.js";
import { type ClaimedIngestionJob, processIngestionJob } from "../apps/api/src/services/ingestion.js";
import { generateEvalFixtures } from "./generate-fixtures.js";
import { EVAL_QUESTIONS, type EvalQuestion } from "./questions.js";

const EVAL_DB_NAME = "chat_with_doc_eval";
const ORIGIN = "http://localhost:3000";

function replaceDbName(connStr: string, dbName: string): string {
  const url = new URL(connStr);
  url.pathname = `/${dbName}`;
  return url.toString();
}

async function ensureEvalDatabase(baseMigratorUrl: string, appUserPassword: string, dims: number) {
  const adminPool = new Pool({ connectionString: replaceDbName(baseMigratorUrl, "postgres") });
  try {
    const exists = await adminPool.query<{ exists: number }>(
      "SELECT 1 AS exists FROM pg_database WHERE datname = $1",
      [EVAL_DB_NAME]
    );
    if ((exists.rowCount ?? 0) === 0) {
      await adminPool.query(`CREATE DATABASE ${EVAL_DB_NAME}`);
    }
  } finally {
    await adminPool.end();
  }

  await runMigrations({
    migratorDatabaseUrl: replaceDbName(baseMigratorUrl, EVAL_DB_NAME),
    appUserPassword,
    embeddingDimensions: dims,
    syncAppUserRole: false
  });
}

async function ingestDocumentJob(
  pool: Pool,
  adminPool: Pool,
  provider: ModelProvider,
  env: ReturnType<typeof loadEnv>,
  documentId: string
): Promise<void> {
  const verRes = await adminPool.query<{ id: string }>(
    "SELECT id FROM document_versions WHERE document_id = $1 ORDER BY version_number DESC LIMIT 1",
    [documentId]
  );
  const versionId = verRes.rows[0]!.id;
  const jobRes = await adminPool.query<ClaimedIngestionJob>(
    `UPDATE ingestion_jobs
     SET status = 'processing', attempts = attempts + 1, lease_expires_at = now() + interval '120 seconds'
     WHERE version_id = $1 AND status = 'queued'
     RETURNING id AS job_id, owner_id, document_id, version_id, attempts, max_attempts`,
    [versionId]
  );
  const job = jobRes.rows[0];
  if (!job) {
    throw new Error(`No queued job for document ${documentId}`);
  }
  const outcome = await processIngestionJob(pool, provider, env, job);
  if (outcome.status !== "completed") {
    throw new Error(`Ingestion failed for document ${documentId}: ${outcome.status}`);
  }
}

interface EvalOutcome {
  question: EvalQuestion;
  verdict: "correct" | "wrong" | "refused_unexpected";
  refused: boolean;
  answer: string;
  citations: string[];
  reason?: string;
}

function evaluateAnswer(q: EvalQuestion, message: ChatMessageDto): EvalOutcome {
  const answer = message.content;
  const citations = (message.claims ?? []).flatMap((c) =>
    c.citations.map((cit) => `${cit.documentName} p.${cit.pageNumber}: "${cit.quote}"`)
  );

  if (q.expectedRefusal) {
    if (message.refused && answer === REFUSAL_MESSAGE) {
      return { question: q, verdict: "correct", refused: true, answer, citations };
    }
    return {
      question: q,
      verdict: "wrong",
      refused: message.refused,
      answer,
      citations,
      reason: "Expected refusal, but model returned an answer"
    };
  }

  if (message.refused) {
    return {
      question: q,
      verdict: "refused_unexpected",
      refused: true,
      answer,
      citations,
      reason: "Answerable question was refused"
    };
  }

  const lower = answer.toLowerCase();
  for (const excluded of q.mustExclude ?? []) {
    if (lower.includes(excluded.toLowerCase())) {
      return {
        question: q,
        verdict: "wrong",
        refused: false,
        answer,
        citations,
        reason: `Answer contained forbidden text: "${excluded}"`
      };
    }
  }

  for (const group of q.mustIncludeAllGroups ?? []) {
    const matched = group.some((syn) => lower.includes(syn.toLowerCase()));
    if (!matched) {
      return {
        question: q,
        verdict: "wrong",
        refused: false,
        answer,
        citations,
        reason: `Missing expected value from [${group.join(" | ")}]`
      };
    }
  }

  if (q.expectedDocSubstring) {
    const citedDocMatch = (message.claims ?? []).some((c) =>
      c.citations.some((cit) =>
        cit.documentName.toLowerCase().includes(q.expectedDocSubstring!.toLowerCase())
      )
    );
    if (!citedDocMatch) {
      return {
        question: q,
        verdict: "wrong",
        refused: false,
        answer,
        citations,
        reason: `Expected citation from "${q.expectedDocSubstring}", got [${citations.join("; ")}]`
      };
    }
  }

  return { question: q, verdict: "correct", refused: false, answer, citations };
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  dotenv.config({ path: path.join(repoRoot, ".env") });

  const useMock = process.argv.includes("--mock");
  const baseMigratorUrl =
    process.env.EVAL_MIGRATOR_DATABASE_URL ??
    process.env.MIGRATOR_DATABASE_URL ??
    "postgres://app_migrator:change_me_migrator_pw@localhost:5432/postgres";
  const baseAppUrl =
    process.env.EVAL_DATABASE_URL ??
    process.env.DATABASE_URL ??
    "postgres://app_user:change_me_app_user_pw@localhost:5432/postgres";

  const env = loadEnv({
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: replaceDbName(baseAppUrl, EVAL_DB_NAME),
    MIGRATOR_DATABASE_URL: replaceDbName(baseMigratorUrl, EVAL_DB_NAME),
    ALLOWED_ORIGINS: ORIGIN,
    LOG_LEVEL: "silent"
  });

  if (!useMock && !env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is required to run pnpm eval (pass --mock for offline smoke run)");
  }

  const fixturesDir = path.join(import.meta.dirname, "fixtures");
  await generateEvalFixtures(fixturesDir);
  await ensureEvalDatabase(baseMigratorUrl, env.APP_USER_PASSWORD, env.EMBEDDING_DIMENSIONS);

  const pool = createDbPool(env.DATABASE_URL);
  const adminPool = new Pool({ connectionString: env.MIGRATOR_DATABASE_URL });
  const provider: ModelProvider = useMock
    ? new MockModelProvider({ embeddingDimensions: env.EMBEDDING_DIMENSIONS })
    : new GeminiModelProvider(env);

  console.log(`Running eval (${useMock ? "MockModelProvider" : `Gemini: ${env.GEMINI_ANSWER_MODEL}`})...`);

  try {
    const app = createApp({
      pool,
      env,
      logger: createLogger("error"),
      modelProvider: provider,
      rateLimitConfig: { authMax: 100, apiMax: 500, windowMs: 60_000 }
    });

    const agent = request.agent(app);
    await agent
      .post("/api/auth/signup")
      .set("Origin", ORIGIN)
      .send({ email: `eval-${crypto.randomUUID()}@example.com`, password: "EvalPassword123!" })
      .expect(201);

    const uploadFixture = async (filename: string) => {
      const bytes = await fs.readFile(path.join(fixturesDir, filename));
      const res = await agent
        .post("/api/documents")
        .set("Origin", ORIGIN)
        .attach("file", bytes, filename)
        .expect(202);
      const docId = (res.body as { document: { id: string } }).document.id;
      await ingestDocumentJob(pool, adminPool, provider, env, docId);
      return docId;
    };

    await uploadFixture("01-financial-tables.pdf");
    const contractDocId = await uploadFixture("02-vendor-contract-v1.pdf");
    await uploadFixture("04-security-policy-injection.pdf");

    const outcomes: EvalOutcome[] = [];

    const runPhase = async (phase: EvalQuestion["phase"]) => {
      for (const q of EVAL_QUESTIONS.filter((item) => item.phase === phase)) {
        const res = await agent
          .post("/api/chat/ask")
          .set("Origin", ORIGIN)
          .send({ question: q.question })
          .expect(200);
        const message = (res.body as { message: ChatMessageDto }).message;
        const outcome = evaluateAnswer(q, message);
        outcomes.push(outcome);
        console.log(
          `[${outcome.verdict.toUpperCase()}] ${q.id} (${q.category}): ${q.question}`
        );
        if (!useMock) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
    };

    await runPhase("before_replace");

    // Replace vendor contract v1 with v2
    const v2Bytes = await fs.readFile(path.join(fixturesDir, "03-vendor-contract-v2.pdf"));
    await agent
      .post(`/api/documents/${contractDocId}/replace`)
      .set("Origin", ORIGIN)
      .attach("file", v2Bytes, "03-vendor-contract-v2.pdf")
      .expect(202);
    await ingestDocumentJob(pool, adminPool, provider, env, contractDocId);

    await runPhase("after_replace");

    const correctCount = outcomes.filter((o) => o.verdict === "correct").length;
    const wrongOutcomes = outcomes.filter((o) => o.verdict === "wrong");
    const unexpectedRefusals = outcomes.filter((o) => o.verdict === "refused_unexpected");
    const totalRefused = outcomes.filter((o) => o.refused).length;

    console.log("\n=== EVAL SUMMARY ===");
    console.log(`Total:   ${outcomes.length}`);
    console.log(`Correct: ${correctCount}`);
    console.log(`Wrong:   ${wrongOutcomes.length}`);
    console.log(`Refused: ${totalRefused} (expected: ${outcomes.filter((o) => o.question.expectedRefusal && o.refused).length}, false refusals: ${unexpectedRefusals.length})`);

    if (wrongOutcomes.length > 0) {
      console.log("\n=== WRONG ANSWERS ===");
      for (const w of wrongOutcomes) {
        console.log(`- ${w.question.id} (${w.question.category}): ${w.question.question}`);
        console.log(`  Reason: ${w.reason}`);
        console.log(`  Answer: ${w.answer}`);
        console.log(`  Citations: ${w.citations.join(" | ") || "(none)"}`);
      }
    }

    if (unexpectedRefusals.length > 0) {
      console.log("\n=== FALSE REFUSALS ===");
      for (const r of unexpectedRefusals) {
        console.log(`- ${r.question.id} (${r.question.category}): ${r.question.question}`);
      }
    }

    if (wrongOutcomes.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
    await adminPool.end();
  }
}

void main().catch((err: unknown) => {
  console.error("Eval runner failed:", err);
  process.exit(1);
});
