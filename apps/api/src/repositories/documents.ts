import type { PoolClient } from "pg";
import {
  findSimilarDocument,
  normalizeFilename,
  type DocumentPageStatus,
  type DocumentSummary,
  type VersionStatus
} from "@chat-with-doc/shared";

export class DocumentQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentQuotaError";
  }
}

interface DocumentListRow {
  id: string;
  filename: string;
  mime_type: string;
  active_version_id: string | null;
  latest_version_number: number;
  status: VersionStatus;
  page_count: number | null;
  size_bytes: number;
  has_unverified_pages: boolean;
  error_message: string | null;
  created_at: Date;
  updated_at: Date;
}

function mapSummary(row: DocumentListRow): DocumentSummary {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mime_type,
    activeVersionId: row.active_version_id,
    latestVersionNumber: row.latest_version_number,
    status: row.status,
    pageCount: row.page_count,
    sizeBytes: row.size_bytes,
    hasUnverifiedPages: row.has_unverified_pages,
    errorMessage: row.error_message,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}

export async function listUserDocuments(
  client: PoolClient,
  ownerId: string
): Promise<DocumentSummary[]> {
  const result = await client.query<DocumentListRow>(
    `SELECT
       d.id,
       d.filename,
       d.mime_type,
       d.active_version_id,
       v.version_number AS latest_version_number,
       v.status,
       v.page_count,
       v.size_bytes,
       v.has_unverified_pages,
       v.error_message,
       d.created_at,
       d.updated_at
     FROM documents d
     JOIN LATERAL (
       SELECT dv.*
       FROM document_versions dv
       WHERE dv.document_id = d.id AND dv.owner_id = $1
       ORDER BY dv.version_number DESC
       LIMIT 1
     ) v ON true
     WHERE d.owner_id = $1
     ORDER BY d.updated_at DESC`,
    [ownerId]
  );
  return result.rows.map(mapSummary);
}

export async function getUserDocumentById(
  client: PoolClient,
  ownerId: string,
  documentId: string
): Promise<DocumentSummary | null> {
  const result = await client.query<DocumentListRow>(
    `SELECT
       d.id,
       d.filename,
       d.mime_type,
       d.active_version_id,
       v.version_number AS latest_version_number,
       v.status,
       v.page_count,
       v.size_bytes,
       v.has_unverified_pages,
       v.error_message,
       d.created_at,
       d.updated_at
     FROM documents d
     JOIN LATERAL (
       SELECT dv.*
       FROM document_versions dv
       WHERE dv.document_id = d.id AND dv.owner_id = $1
       ORDER BY dv.version_number DESC
       LIMIT 1
     ) v ON true
     WHERE d.owner_id = $1 AND d.id = $2
     LIMIT 1`,
    [ownerId, documentId]
  );
  return result.rows[0] ? mapSummary(result.rows[0]) : null;
}

export async function getUserDocumentPageStatuses(
  client: PoolClient,
  ownerId: string,
  documentId: string
): Promise<DocumentPageStatus[]> {
  const result = await client.query<{
    page_number: number;
    verification_status: DocumentPageStatus["verificationStatus"];
    mismatch_details: DocumentPageStatus["mismatchDetails"];
  }>(
    `SELECT p.page_number, p.verification_status, p.mismatch_details
     FROM document_pages p
     JOIN LATERAL (
       SELECT dv.id
       FROM document_versions dv
       WHERE dv.document_id = $2 AND dv.owner_id = $1
       ORDER BY dv.version_number DESC
       LIMIT 1
     ) lv ON p.version_id = lv.id
     WHERE p.owner_id = $1 AND p.document_id = $2
     ORDER BY p.page_number ASC`,
    [ownerId, documentId]
  );

  return result.rows.map((r) => ({
    pageNumber: r.page_number,
    verificationStatus: r.verification_status,
    mismatchDetails: r.mismatch_details
  }));
}

export async function findUserSimilarDocument(
  client: PoolClient,
  ownerId: string,
  filename: string
): Promise<{ id: string; filename: string } | null> {
  const result = await client.query<{
    id: string;
    filename: string;
    normalized_name: string;
  }>(
    `SELECT id, filename, normalized_name
     FROM documents
     WHERE owner_id = $1
     ORDER BY updated_at DESC`,
    [ownerId]
  );

  const match = findSimilarDocument(
    filename,
    result.rows.map((r) => ({
      id: r.id,
      filename: r.filename,
      normalizedName: r.normalized_name
    }))
  );
  return match ? { id: match.id, filename: match.filename } : null;
}

export async function createDocumentUpload(
  client: PoolClient,
  input: {
    ownerId: string;
    filename: string;
    mimeType: string;
    buffer: Buffer;
    sha256: string;
    maxDocsPerUser: number;
  }
): Promise<DocumentSummary> {
  const countRes = await client.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM documents WHERE owner_id = $1`,
    [input.ownerId]
  );
  if ((countRes.rows[0]?.count ?? 0) >= input.maxDocsPerUser) {
    throw new DocumentQuotaError(
      `Document limit reached (maximum ${input.maxDocsPerUser} documents per user)`
    );
  }

  const normalizedName = normalizeFilename(input.filename);
  const docRes = await client.query<{ id: string }>(
    `INSERT INTO documents (owner_id, filename, normalized_name, mime_type)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [input.ownerId, input.filename, normalizedName, input.mimeType]
  );
  const documentId = docRes.rows[0]!.id;

  const verRes = await client.query<{ id: string }>(
    `INSERT INTO document_versions
       (owner_id, document_id, version_number, status, is_active, size_bytes, sha256)
     VALUES ($1, $2, 1, 'queued', false, $3, $4)
     RETURNING id`,
    [input.ownerId, documentId, input.buffer.length, input.sha256]
  );
  const versionId = verRes.rows[0]!.id;

  await client.query(
    `INSERT INTO document_blobs (version_id, owner_id, content) VALUES ($1, $2, $3)`,
    [versionId, input.ownerId, input.buffer]
  );

  await client.query(
    `INSERT INTO ingestion_jobs (owner_id, document_id, version_id, status)
     VALUES ($1, $2, $3, 'queued')`,
    [input.ownerId, documentId, versionId]
  );

  const created = await getUserDocumentById(client, input.ownerId, documentId);
  if (!created) {
    throw new Error("Failed to load created document");
  }
  return created;
}

export async function replaceUserDocument(
  client: PoolClient,
  input: {
    ownerId: string;
    documentId: string;
    filename: string;
    mimeType: string;
    buffer: Buffer;
    sha256: string;
  }
): Promise<DocumentSummary | null> {
  const docLock = await client.query<{ id: string }>(
    `SELECT id FROM documents WHERE owner_id = $1 AND id = $2 FOR UPDATE`,
    [input.ownerId, input.documentId]
  );
  if ((docLock.rowCount ?? 0) === 0) {
    return null;
  }

  // Immediately exclude all old versions even while the new version is queued/processing or if it fails
  await client.query(
    `UPDATE document_versions
     SET
       is_active = false,
       status = 'superseded',
       superseded_at = COALESCE(superseded_at, now())
     WHERE owner_id = $1 AND document_id = $2`,
    [input.ownerId, input.documentId]
  );

  await client.query(
    `UPDATE ingestion_jobs
     SET status = 'cancelled', lease_expires_at = NULL, updated_at = now()
     WHERE owner_id = $1 AND document_id = $2 AND status IN ('queued', 'processing')`,
    [input.ownerId, input.documentId]
  );

  await client.query(
    `UPDATE messages
     SET is_outdated = true
     WHERE owner_id = $1
       AND role = 'assistant'
       AND id IN (
         SELECT DISTINCT mc.message_id
         FROM message_citations mc
         WHERE mc.owner_id = $1 AND mc.document_id = $2
       )`,
    [input.ownerId, input.documentId]
  );

  const maxVerRes = await client.query<{ max_ver: number }>(
    `SELECT COALESCE(MAX(version_number), 0)::int AS max_ver
     FROM document_versions
     WHERE owner_id = $1 AND document_id = $2`,
    [input.ownerId, input.documentId]
  );
  const nextVersionNumber = (maxVerRes.rows[0]?.max_ver ?? 0) + 1;

  await client.query(
    `UPDATE documents
     SET
       filename = $3,
       normalized_name = $4,
       mime_type = $5,
       active_version_id = NULL,
       updated_at = now()
     WHERE owner_id = $1 AND id = $2`,
    [
      input.ownerId,
      input.documentId,
      input.filename,
      normalizeFilename(input.filename),
      input.mimeType
    ]
  );

  const verRes = await client.query<{ id: string }>(
    `INSERT INTO document_versions
       (owner_id, document_id, version_number, status, is_active, size_bytes, sha256)
     VALUES ($1, $2, $3, 'queued', false, $4, $5)
     RETURNING id`,
    [input.ownerId, input.documentId, nextVersionNumber, input.buffer.length, input.sha256]
  );
  const versionId = verRes.rows[0]!.id;

  await client.query(
    `INSERT INTO document_blobs (version_id, owner_id, content) VALUES ($1, $2, $3)`,
    [versionId, input.ownerId, input.buffer]
  );

  await client.query(
    `INSERT INTO ingestion_jobs (owner_id, document_id, version_id, status)
     VALUES ($1, $2, $3, 'queued')`,
    [input.ownerId, input.documentId, versionId]
  );

  return getUserDocumentById(client, input.ownerId, input.documentId);
}

export interface DocumentBlobResult {
  filename: string;
  mimeType: string;
  content: Buffer;
}

export async function getUserDocumentActiveBlob(
  client: PoolClient,
  ownerId: string,
  documentId: string
): Promise<DocumentBlobResult | null> {
  const result = await client.query<{
    filename: string;
    mime_type: string;
    content: Buffer;
  }>(
    `SELECT d.filename, d.mime_type, b.content
     FROM documents d
     JOIN document_versions v
       ON v.document_id = d.id AND v.owner_id = $1
     JOIN document_blobs b
       ON b.version_id = v.id AND b.owner_id = $1
     WHERE d.owner_id = $1
       AND d.id = $2
     ORDER BY v.version_number DESC
     LIMIT 1`,
    [ownerId, documentId]
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return {
    filename: row.filename,
    mimeType: row.mime_type,
    content: row.content
  };
}

export async function searchUserChunksFts(
  client: PoolClient,
  ownerId: string,
  query: string
): Promise<Array<{ chunkId: string; documentId: string; pageNumber: number; content: string }>> {
  const result = await client.query<{
    id: string;
    document_id: string;
    page_number: number;
    content: string;
  }>(
    `SELECT c.id, c.document_id, c.page_number, c.content
     FROM chunks c
     JOIN document_versions v
       ON v.id = c.version_id AND v.owner_id = $1
     WHERE c.owner_id = $1
       AND v.is_active = true
       AND v.status = 'ready'
       AND c.tsv @@ websearch_to_tsquery('english', $2)
     ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', $2)) DESC
     LIMIT 20`,
    [ownerId, query]
  );

  return result.rows.map((r) => ({
    chunkId: r.id,
    documentId: r.document_id,
    pageNumber: r.page_number,
    content: r.content
  }));
}

export async function deleteUserDocumentCascade(
  client: PoolClient,
  ownerId: string,
  documentId: string
): Promise<boolean> {
  const citationRows = await client.query<{ message_id: string }>(
    `DELETE FROM message_citations
     WHERE owner_id = $1 AND document_id = $2
     RETURNING message_id`,
    [ownerId, documentId]
  );

  const affectedMessageIds = Array.from(new Set(citationRows.rows.map((r) => r.message_id)));
  if (affectedMessageIds.length > 0) {
    await client.query(
      `DELETE FROM messages
       WHERE owner_id = $1 AND id = ANY($2::uuid[]) AND role = 'assistant'`,
      [ownerId, affectedMessageIds]
    );
  }

  const deletedDoc = await client.query<{ id: string }>(
    `DELETE FROM documents
     WHERE owner_id = $1 AND id = $2
     RETURNING id`,
    [ownerId, documentId]
  );

  return (deletedDoc.rowCount ?? 0) > 0;
}
