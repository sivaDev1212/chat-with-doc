import crypto from "node:crypto";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { loadEnv } from "../../src/config/env.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createDbPool, withUserDb } from "../../src/db/pool.js";
import { createLogger } from "../../src/lib/logger.js";
import { MockModelProvider } from "../../src/providers/mock.js";
import { type ClaimedIngestionJob, processIngestionJob } from "../../src/services/ingestion.js";

const ORIGIN = "http://localhost:3000";

async function buildTestPdf(pageTexts: Array<string | null>): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  for (const text of pageTexts) {
    const page = doc.addPage([612, 792]);
    if (text !== null) {
      page.drawText(text, {
        x: 50,
        y: 700,
        size: 12,
        font,
        color: rgb(0, 0, 0)
      });
    }
  }

  return Buffer.from(await doc.save());
}

function buildEncryptedLookingPdf(): Buffer {
  // Valid PDF structure with an /Encrypt dictionary entry so pdfjs-dist rejects it as password-protected
  const raw = [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj",
    "4 0 obj << /Filter /Standard /V 2 /R 3 /Length 128 /P -1340 /O (AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA) /U (BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB) >> endobj",
    "xref",
    "0 5",
    "0000000000 65535 f ",
    "0000000009 00000 n ",
    "0000000058 00000 n ",
    "0000000115 00000 n ",
    "0000000182 00000 n ",
    "trailer << /Size 5 /Root 1 0 R /Encrypt 4 0 R >>",
    "startxref",
    "366",
    "%%EOF"
  ].join("\n");
  return Buffer.from(raw, "ascii");
}

async function signupUser(app: ReturnType<typeof createApp>) {
  const agent = request.agent(app);
  const email = `p2-${crypto.randomUUID()}@example.com`;
  const res = await agent
    .post("/api/auth/signup")
    .set("Origin", ORIGIN)
    .send({ email, password: "Password123!" })
    .expect(201);
  return {
    agent,
    userId: (res.body as { user: { id: string } }).user.id
  };
}

describe("Phase 2: upload, ingestion, versions, limits, corrupt PDFs, and deletion races", () => {
  const env = loadEnv({
    ...process.env,
    NODE_ENV: "test",
    MIGRATOR_DATABASE_URL:
      process.env.MIGRATOR_DATABASE_URL ??
      "postgres://app_migrator:change_me_migrator_pw@localhost:5432/chat_with_doc",
    ALLOWED_ORIGINS: ORIGIN,
    LOG_LEVEL: "silent",
    MAX_FILE_SIZE_BYTES: String(256 * 1024),
    MAX_PDF_PAGES: "4",
    MAX_DOCS_PER_USER: "3",
    PDF_TRANSCRIBE_BATCH_PAGES: "2"
  });

  let pool: Pool;
  let adminPool: Pool;

  beforeAll(async () => {
    await runMigrations({
      migratorDatabaseUrl: env.MIGRATOR_DATABASE_URL,
      appUserPassword: env.APP_USER_PASSWORD,
      embeddingDimensions: env.EMBEDDING_DIMENSIONS
    });
    pool = createDbPool(env.DATABASE_URL);
    adminPool = new Pool({ connectionString: env.MIGRATOR_DATABASE_URL });
  });

  afterAll(async () => {
    await pool?.end();
    await adminPool?.end();
  });

  async function claimJobForVersion(versionId: string): Promise<ClaimedIngestionJob> {
    const res = await adminPool.query<ClaimedIngestionJob>(
      `UPDATE ingestion_jobs
       SET status = 'processing', attempts = attempts + 1, lease_expires_at = now() + interval '120 seconds'
       WHERE version_id = $1 AND status = 'queued'
       RETURNING id AS job_id, owner_id, document_id, version_id, attempts, max_attempts`,
      [versionId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error(`No queued job found for version ${versionId}`);
    }
    return row;
  }

  it("ingests PDFs with scanned-page and number-mismatch detection, and rejects files over limits", async () => {
    const app = createApp({
      pool,
      env,
      logger: createLogger("silent"),
      rateLimitConfig: { authMax: 50, apiMax: 200, windowMs: 60_000 }
    });
    const { agent } = await signupUser(app);

    // 1. File over byte limit -> 413
    const oversizedBuf = Buffer.alloc(env.MAX_FILE_SIZE_BYTES + 10, 0x41);
    await agent
      .post("/api/documents")
      .set("Origin", ORIGIN)
      .attach("file", oversizedBuf, "too-big.txt")
      .expect(413);

    // 2. PDF over page limit -> 413
    const fivePagePdf = await buildTestPdf(["p1", "p2", "p3", "p4", "p5"]);
    await agent
      .post("/api/documents")
      .set("Origin", ORIGIN)
      .attach("file", fivePagePdf, "too-many-pages.pdf")
      .expect(413);

    // 3. Valid PDF with page 1 text + page 2 blank/scanned -> ready with hasUnverifiedPages=true
    const twoPagePdf = await buildTestPdf(["Annual SLA penalty cap is $50000 in 2025.", null]);
    const uploadRes = await agent
      .post("/api/documents")
      .set("Origin", ORIGIN)
      .attach("file", twoPagePdf, "sla-policy.pdf")
      .expect(202);

    const docId = (uploadRes.body as { document: { id: string } }).document.id;
    const verRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM document_versions WHERE document_id = $1 ORDER BY version_number DESC LIMIT 1",
      [docId]
    );
    const job = await claimJobForVersion(verRes.rows[0]!.id);
    const outcome = await processIngestionJob(pool, new MockModelProvider(), env, job);
    expect(outcome.status).toBe("completed");

    const detail = await agent.get(`/api/documents/${docId}`).expect(200);
    const body = detail.body as {
      document: { status: string; hasUnverifiedPages: boolean; pageCount: number };
      pages: Array<{ pageNumber: number; verificationStatus: string }>;
    };
    expect(body.document.status).toBe("ready");
    expect(body.document.hasUnverifiedPages).toBe(true);
    expect(body.document.pageCount).toBe(2);
    expect(body.pages).toEqual([
      { pageNumber: 1, verificationStatus: "verified", mismatchDetails: null },
      { pageNumber: 2, verificationStatus: "scanned_unverified", mismatchDetails: null }
    ]);

    // 4. PDF with number mismatch -> ready with hasUnverifiedPages=true & number_mismatch status
    const mismatchPdf = await buildTestPdf(["Annual retainer fee is $12000 for 2025."]);
    const mismatchRes = await agent
      .post("/api/documents")
      .set("Origin", ORIGIN)
      .attach("file", mismatchPdf, "retainer.pdf")
      .expect(202);
    const mismatchDocId = (mismatchRes.body as { document: { id: string } }).document.id;
    const mismatchVerRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM document_versions WHERE document_id = $1",
      [mismatchDocId]
    );
    const mismatchJob = await claimJobForVersion(mismatchVerRes.rows[0]!.id);
    await processIngestionJob(
      pool,
      new MockModelProvider({
        overridePageMarkdown: { 1: "Annual retainer fee is $99999 for 2025." }
      }),
      env,
      mismatchJob
    );
    const mismatchDetail = await agent.get(`/api/documents/${mismatchDocId}`).expect(200);
    expect(
      (mismatchDetail.body as { pages: Array<{ verificationStatus: string }> }).pages[0]
        ?.verificationStatus
    ).toBe("number_mismatch");

    // 5. Upload 3rd doc up to MAX_DOCS_PER_USER (3), then 4th returns 429
    await agent
      .post("/api/documents")
      .set("Origin", ORIGIN)
      .attach("file", Buffer.from("Doc 3 content", "utf8"), "doc3.txt")
      .expect(202);
    await agent
      .post("/api/documents")
      .set("Origin", ORIGIN)
      .attach("file", Buffer.from("Doc 4 content", "utf8"), "doc4.txt")
      .expect(429);
  });

  it("marks corrupt, password-protected, and mid-batch failed PDFs as failed with 0 indexed chunks", async () => {
    const app = createApp({
      pool,
      env,
      logger: createLogger("silent"),
      rateLimitConfig: { authMax: 50, apiMax: 200, windowMs: 60_000 }
    });
    const { agent } = await signupUser(app);

    // Corrupt PDF
    const corruptRes = await agent
      .post("/api/documents")
      .set("Origin", ORIGIN)
      .attach("file", Buffer.from("%PDF-1.4\ncorrupt-payload-not-a-pdf", "ascii"), "corrupt.pdf")
      .expect(202);
    const corruptDocId = (corruptRes.body as { document: { id: string } }).document.id;
    const corruptVer = await adminPool.query<{ id: string }>(
      "SELECT id FROM document_versions WHERE document_id = $1",
      [corruptDocId]
    );
    const corruptJob = await claimJobForVersion(corruptVer.rows[0]!.id);
    const corruptOutcome = await processIngestionJob(pool, new MockModelProvider(), env, corruptJob);
    expect(corruptOutcome.status).toBe("failed");

    const corruptDetail = await agent.get(`/api/documents/${corruptDocId}`).expect(200);
    expect((corruptDetail.body as { document: { status: string; errorMessage: string } }).document.status).toBe(
      "failed"
    );
    expect(
      (corruptDetail.body as { document: { errorMessage: string } }).document.errorMessage
    ).toMatch(/corrupt/i);

    const corruptChunks = await adminPool.query("SELECT id FROM chunks WHERE document_id = $1", [
      corruptDocId
    ]);
    expect(corruptChunks.rowCount).toBe(0);

    // Password-protected PDF
    const encryptedRes = await agent
      .post("/api/documents")
      .set("Origin", ORIGIN)
      .attach("file", buildEncryptedLookingPdf(), "locked.pdf")
      .expect(202);
    const encryptedDocId = (encryptedRes.body as { document: { id: string } }).document.id;
    const encryptedVer = await adminPool.query<{ id: string }>(
      "SELECT id FROM document_versions WHERE document_id = $1",
      [encryptedDocId]
    );
    const encryptedJob = await claimJobForVersion(encryptedVer.rows[0]!.id);
    const encryptedOutcome = await processIngestionJob(
      pool,
      new MockModelProvider(),
      env,
      encryptedJob
    );
    expect(encryptedOutcome.status).toBe("failed");

    const encryptedDetail = await agent.get(`/api/documents/${encryptedDocId}`).expect(200);
    expect(
      (encryptedDetail.body as { document: { status: string; errorMessage: string } }).document.status
    ).toBe("failed");
    expect(
      (encryptedDetail.body as { document: { errorMessage: string } }).document.errorMessage
    ).toMatch(/password/i);

    // Mid-batch transcription failure on 4-page PDF (2 batches of 2 pages) -> 0 pages & 0 chunks indexed
    const fourPagePdf = await buildTestPdf(["Page 1 text", "Page 2 text", "Page 3 text", "Page 4 text"]);
    const partialRes = await agent
      .post("/api/documents")
      .set("Origin", ORIGIN)
      .attach("file", fourPagePdf, "partial-fail.pdf")
      .expect(202);
    const partialDocId = (partialRes.body as { document: { id: string } }).document.id;
    const partialVer = await adminPool.query<{ id: string }>(
      "SELECT id FROM document_versions WHERE document_id = $1",
      [partialDocId]
    );
    const partialJob = await claimJobForVersion(partialVer.rows[0]!.id);
    partialJob.attempts = partialJob.max_attempts; // force terminal fail after mid-batch throw
    const partialOutcome = await processIngestionJob(
      pool,
      new MockModelProvider({ failOnBatchCall: 2 }),
      env,
      partialJob
    );
    expect(partialOutcome.status).toBe("failed");

    const partialPages = await adminPool.query(
      "SELECT id FROM document_pages WHERE document_id = $1",
      [partialDocId]
    );
    const partialChunks = await adminPool.query("SELECT id FROM chunks WHERE document_id = $1", [
      partialDocId
    ]);
    expect(partialPages.rowCount).toBe(0);
    expect(partialChunks.rowCount).toBe(0);
  });

  it("prompts on similar filename and excludes old version immediately when replacement fails", async () => {
    const app = createApp({
      pool,
      env,
      logger: createLogger("silent"),
      rateLimitConfig: { authMax: 50, apiMax: 200, windowMs: 60_000 }
    });
    const { agent, userId } = await signupUser(app);

    const v1Pdf = await buildTestPdf(["Service agreement notice period is 90 days."]);
    const v1Res = await agent
      .post("/api/documents")
      .set("Origin", ORIGIN)
      .attach("file", v1Pdf, "vendor_contract_v1.pdf")
      .expect(202);
    const docId = (v1Res.body as { document: { id: string } }).document.id;

    const v1Ver = await adminPool.query<{ id: string }>(
      "SELECT id FROM document_versions WHERE document_id = $1",
      [docId]
    );
    const v1VersionId = v1Ver.rows[0]!.id;
    const v1Job = await claimJobForVersion(v1VersionId);
    await processIngestionJob(pool, new MockModelProvider(), env, v1Job);

    // Seed a prior assistant message citing v1 to verify it gets marked outdated upon replacement
    const seededMsgId = await withUserDb(pool, userId, async (client) => {
      const conv = await client.query<{ id: string }>(
        "INSERT INTO conversations (owner_id, title) VALUES ($1, 'Test') RETURNING id",
        [userId]
      );
      const msg = await client.query<{ id: string }>(
        "INSERT INTO messages (owner_id, conversation_id, role, content) VALUES ($1, $2, 'assistant', 'Notice is 90 days.') RETURNING id",
        [userId, conv.rows[0]!.id]
      );
      const chunk = await client.query<{ id: string }>(
        "SELECT id FROM chunks WHERE owner_id = $1 AND version_id = $2 LIMIT 1",
        [userId, v1VersionId]
      );
      await client.query(
        `INSERT INTO message_citations (owner_id, message_id, document_id, version_id, chunk_id, page_number, quote, page_verified)
         VALUES ($1, $2, $3, $4, $5, 1, 'notice period is 90 days', true)`,
        [userId, msg.rows[0]!.id, docId, v1VersionId, chunk.rows[0]!.id]
      );
      return msg.rows[0]!.id;
    });

    // Search finds v1 before replacement
    const searchBefore = await agent
      .get("/api/documents/search")
      .query({ q: "notice" })
      .expect(200);
    expect((searchBefore.body as { results: unknown[] }).results).toHaveLength(1);

    // Similar filename prompts 409 "Is this a new version?"
    const v2Conflict = await agent
      .post("/api/documents")
      .set("Origin", ORIGIN)
      .attach("file", Buffer.from("%PDF-1.4\nbroken", "ascii"), "vendor_contract_v2.pdf")
      .expect(409);
    expect((v2Conflict.body as { prompt: string; match: { id: string } }).prompt).toBe(
      "Is this a new version?"
    );
    expect((v2Conflict.body as { match: { id: string } }).match.id).toBe(docId);

    // Confirm replacement with a corrupt PDF that will fail ingestion
    await agent
      .post(`/api/documents/${docId}/replace`)
      .set("Origin", ORIGIN)
      .attach("file", Buffer.from("%PDF-1.4\nbroken", "ascii"), "vendor_contract_v2.pdf")
      .expect(202);

    // Immediately while v2 is queued, v1 must already be excluded from search and old message marked outdated
    const searchDuring = await agent
      .get("/api/documents/search")
      .query({ q: "notice" })
      .expect(200);
    expect((searchDuring.body as { results: unknown[] }).results).toEqual([]);

    const msgCheck = await adminPool.query<{ is_outdated: boolean }>(
      "SELECT is_outdated FROM messages WHERE id = $1",
      [seededMsgId]
    );
    expect(msgCheck.rows[0]?.is_outdated).toBe(true);

    // Process v2 -> fails -> v1 stays excluded and doc shows failed
    const v2Ver = await adminPool.query<{ id: string }>(
      "SELECT id FROM document_versions WHERE document_id = $1 AND version_number = 2",
      [docId]
    );
    const v2Job = await claimJobForVersion(v2Ver.rows[0]!.id);
    const v2Outcome = await processIngestionJob(pool, new MockModelProvider(), env, v2Job);
    expect(v2Outcome.status).toBe("failed");

    const docAfterFail = await agent.get(`/api/documents/${docId}`).expect(200);
    expect((docAfterFail.body as { document: { status: string; latestVersionNumber: number } }).document.status).toBe(
      "failed"
    );
    expect(
      (docAfterFail.body as { document: { latestVersionNumber: number } }).document.latestVersionNumber
    ).toBe(2);

    const searchAfterFail = await agent
      .get("/api/documents/search")
      .query({ q: "notice" })
      .expect(200);
    expect((searchAfterFail.body as { results: unknown[] }).results).toEqual([]);
  });

  it("prevents deleting-during-ingestion resurrection and leaves 0 rows in every table", async () => {
    const app = createApp({
      pool,
      env,
      logger: createLogger("silent"),
      rateLimitConfig: { authMax: 50, apiMax: 200, windowMs: 60_000 }
    });
    const { agent, userId } = await signupUser(app);

    const pdf = await buildTestPdf(["Confidential merger price is $4200000."]);
    const uploadRes = await agent
      .post("/api/documents")
      .set("Origin", ORIGIN)
      .attach("file", pdf, "merger.pdf")
      .expect(202);
    const docId = (uploadRes.body as { document: { id: string } }).document.id;

    const verRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM document_versions WHERE document_id = $1",
      [docId]
    );
    const versionId = verRes.rows[0]!.id;
    const job = await claimJobForVersion(versionId);

    // Also seed a citation & assistant message pointing to this doc so full cascade is verified
    const seededMsgId = await withUserDb(pool, userId, async (client) => {
      const conv = await client.query<{ id: string }>(
        "INSERT INTO conversations (owner_id, title) VALUES ($1, 'Delete test') RETURNING id",
        [userId]
      );
      const msg = await client.query<{ id: string }>(
        "INSERT INTO messages (owner_id, conversation_id, role, content) VALUES ($1, $2, 'assistant', 'Price is $4.2M') RETURNING id",
        [userId, conv.rows[0]!.id]
      );
      await client.query(
        `INSERT INTO message_citations (owner_id, message_id, document_id, version_id, chunk_id, page_number, quote, page_verified)
         VALUES ($1, $2, $3, $4, $5, 1, 'merger price is $4200000', true)`,
        [userId, msg.rows[0]!.id, docId, versionId, crypto.randomUUID()]
      );
      return msg.rows[0]!.id;
    });

    // Run ingestion and pause right before publish, then delete the document mid-flight
    const outcome = await processIngestionJob(pool, new MockModelProvider(), env, job, {
      beforePublish: async () => {
        await agent.delete(`/api/documents/${docId}`).set("Origin", ORIGIN).expect(204);
      }
    });
    expect(outcome.status).toBe("aborted");

    // Query EVERY document-related table to assert 0 rows remain
    const checks = await Promise.all([
      adminPool.query<{ c: number }>("SELECT count(*)::int AS c FROM documents WHERE id = $1", [
        docId
      ]),
      adminPool.query<{ c: number }>(
        "SELECT count(*)::int AS c FROM document_versions WHERE document_id = $1",
        [docId]
      ),
      adminPool.query<{ c: number }>(
        "SELECT count(*)::int AS c FROM document_blobs WHERE version_id = $1",
        [versionId]
      ),
      adminPool.query<{ c: number }>(
        "SELECT count(*)::int AS c FROM document_pages WHERE document_id = $1",
        [docId]
      ),
      adminPool.query<{ c: number }>(
        "SELECT count(*)::int AS c FROM chunks WHERE document_id = $1",
        [docId]
      ),
      adminPool.query<{ c: number }>(
        "SELECT count(*)::int AS c FROM ingestion_jobs WHERE document_id = $1",
        [docId]
      ),
      adminPool.query<{ c: number }>(
        "SELECT count(*)::int AS c FROM message_citations WHERE document_id = $1",
        [docId]
      ),
      adminPool.query<{ c: number }>("SELECT count(*)::int AS c FROM messages WHERE id = $1", [
        seededMsgId
      ])
    ]);

    for (const res of checks) {
      expect(res.rows[0]?.c).toBe(0);
    }
  });
});
