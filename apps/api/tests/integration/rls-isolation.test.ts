import crypto from "node:crypto";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { loadEnv } from "../../src/config/env.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createDbPool, withUserDb } from "../../src/db/pool.js";
import { createLogger } from "../../src/lib/logger.js";

const ORIGIN = "http://localhost:3000";

describe("Postgres RLS, auth, and cross-tenant isolation", () => {
  const env = loadEnv({
    ...process.env,
    NODE_ENV: "test",
    MIGRATOR_DATABASE_URL:
      process.env.MIGRATOR_DATABASE_URL ??
      "postgres://app_migrator:change_me_migrator_pw@localhost:5432/chat_with_doc",
    ALLOWED_ORIGINS: ORIGIN,
    LOG_LEVEL: "silent"
  });

  let pool: Pool;

  beforeAll(async () => {
    await runMigrations({
      migratorDatabaseUrl: env.MIGRATOR_DATABASE_URL ?? env.DATABASE_URL,
      appUserPassword: env.APP_USER_PASSWORD,
      embeddingDimensions: env.EMBEDDING_DIMENSIONS
    });
    pool = createDbPool(env.DATABASE_URL);
  });

  afterAll(async () => {
    if (pool) {
      await pool.end();
    }
  });

  it("enforces FORCE RLS directly at the Postgres app_user role level", async () => {
    const app = createApp({ pool, env, logger: createLogger("silent") });
    const agentA = request.agent(app);
    const agentB = request.agent(app);

    const emailA = `usera-${crypto.randomUUID()}@example.com`;
    const emailB = `userb-${crypto.randomUUID()}@example.com`;

    const signupA = await agentA
      .post("/api/auth/signup")
      .set("Origin", ORIGIN)
      .send({ email: emailA, password: "PasswordA123!" })
      .expect(201);

    const signupB = await agentB
      .post("/api/auth/signup")
      .set("Origin", ORIGIN)
      .send({ email: emailB, password: "PasswordB123!" })
      .expect(201);

    const userAId = (signupA.body as { user: { id: string } }).user.id;
    const userBId = (signupB.body as { user: { id: string } }).user.id;

    // Seed User A's document, version, blob, page, and chunk inside User A's RLS context
    const seeded = await withUserDb(pool, userAId, async (client) => {
      const docRes = await client.query<{ id: string }>(
        `INSERT INTO documents (owner_id, filename, normalized_name, mime_type)
         VALUES ($1, 'secret-contract.pdf', 'secret-contract.pdf', 'application/pdf')
         RETURNING id`,
        [userAId]
      );
      const docId = docRes.rows[0]!.id;

      const verRes = await client.query<{ id: string }>(
        `INSERT INTO document_versions
           (owner_id, document_id, version_number, status, is_active, page_count, size_bytes, sha256)
         VALUES ($1, $2, 1, 'ready', true, 1, 12, 'abc123')
         RETURNING id`,
        [userAId, docId]
      );
      const versionId = verRes.rows[0]!.id;

      await client.query(
        `UPDATE documents SET active_version_id = $1 WHERE owner_id = $2 AND id = $3`,
        [versionId, userAId, docId]
      );

      await client.query(
        `INSERT INTO document_blobs (version_id, owner_id, content)
         VALUES ($1, $2, $3)`,
        [versionId, userAId, Buffer.from("%PDF-1.4\nsecret-a", "utf8")]
      );

      await client.query(
        `INSERT INTO document_pages
           (owner_id, document_id, version_id, page_number, markdown_text, text_layer_text, verification_status)
         VALUES ($1, $2, $3, 1, 'Confidential revenue is 42000', 'Confidential revenue is 42000', 'verified')`,
        [userAId, docId, versionId]
      );

      const zeroVec = `[${Array.from({ length: env.EMBEDDING_DIMENSIONS }, () => "0").join(",")}]`;
      await client.query(
        `INSERT INTO chunks
           (owner_id, document_id, version_id, page_number, chunk_index, chunk_type, content, page_verified, embedding)
         VALUES ($1, $2, $3, 1, 0, 'prose', 'Confidential revenue is 42000', true, $4::vector)`,
        [userAId, docId, versionId, zeroVec]
      );

      return { docId, versionId };
    });

    // 1. Direct DB connection as app_user WITHOUT app.current_user_id must return 0 rows
    const roleCheck = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user"
    );
    expect(roleCheck.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });

    const noContextDocs = await pool.query("SELECT id FROM documents WHERE id = $1", [seeded.docId]);
    expect(noContextDocs.rowCount).toBe(0);

    const noContextChunks = await pool.query("SELECT id FROM chunks WHERE document_id = $1", [
      seeded.docId
    ]);
    expect(noContextChunks.rowCount).toBe(0);

    // 2. Direct DB connection WITH User B context returns 0 rows even with exact UUIDs
    const userBDirectDocs = await withUserDb(pool, userBId, (client) =>
      client.query("SELECT id FROM documents WHERE id = $1", [seeded.docId])
    );
    expect(userBDirectDocs.rowCount).toBe(0);

    // 3. HTTP API isolation: User B cannot list, read, search, download, replace, or delete User A's doc
    const listB = await agentB.get("/api/documents").expect(200);
    expect((listB.body as { documents: unknown[] }).documents).toEqual([]);

    await agentB.get(`/api/documents/${seeded.docId}`).expect(404);
    await agentB.get(`/api/documents/${seeded.docId}/file`).expect(404);

    const searchB = await agentB
      .get("/api/documents/search")
      .query({ q: "Confidential" })
      .expect(200);
    expect((searchB.body as { results: unknown[] }).results).toEqual([]);

    await agentB
      .post(`/api/documents/${seeded.docId}/replace`)
      .set("Origin", ORIGIN)
      .expect(404);

    await agentB
      .delete(`/api/documents/${seeded.docId}`)
      .set("Origin", ORIGIN)
      .expect(404);

    // Confirm User A still sees their own document & search results intact
    const readA = await agentA.get(`/api/documents/${seeded.docId}`).expect(200);
    expect((readA.body as { document: { id: string } }).document.id).toBe(seeded.docId);

    const searchA = await agentA
      .get("/api/documents/search")
      .query({ q: "Confidential" })
      .expect(200);
    expect((searchA.body as { results: unknown[] }).results).toHaveLength(1);
  });

  it("supports cookie auth lifecycle, duplicate signup conflict, and auth rate limiting", async () => {
    const app = createApp({
      pool,
      env,
      logger: createLogger("silent"),
      rateLimitConfig: { authMax: 4, apiMax: 20, windowMs: 60_000 }
    });
    const agent = request.agent(app);
    const email = `auth-${crypto.randomUUID()}@example.com`;

    const res = await agent
      .post("/api/auth/signup")
      .set("Origin", ORIGIN)
      .send({ email, password: "StrongPassword123" })
      .expect(201);

    const setCookieHeader = res.headers["set-cookie"];
    expect(Array.isArray(setCookieHeader) ? setCookieHeader.join(";") : setCookieHeader).toContain(
      "HttpOnly"
    );
    expect(Array.isArray(setCookieHeader) ? setCookieHeader.join(";") : setCookieHeader).toContain(
      "SameSite=Lax"
    );

    await agent.get("/api/auth/me").expect(200);

    await agent
      .post("/api/auth/logout")
      .set("Origin", ORIGIN)
      .expect(204);

    await agent.get("/api/auth/me").expect(401);

    // Wrong password rejected
    await request(app)
      .post("/api/auth/login")
      .set("Origin", ORIGIN)
      .send({ email, password: "WrongPassword123" })
      .expect(401);

    // Duplicate email rejected
    await request(app)
      .post("/api/auth/signup")
      .set("Origin", ORIGIN)
      .send({ email, password: "StrongPassword123" })
      .expect(409);

    // 4th auth-limited call (signup, bad login, dup signup, valid login = 4); 5th hits 429
    await request(app)
      .post("/api/auth/login")
      .set("Origin", ORIGIN)
      .send({ email, password: "StrongPassword123" })
      .expect(200);

    await request(app)
      .post("/api/auth/login")
      .set("Origin", ORIGIN)
      .send({ email, password: "StrongPassword123" })
      .expect(429);
  });
});
