import type { PoolClient } from "pg";
import type { DocumentSummary, VersionStatus } from "@chat-with-doc/shared";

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
