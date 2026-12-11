import type { PoolClient } from "pg";
import type { VerifiableChunk } from "@chat-with-doc/shared";

export interface RetrievedChunk extends VerifiableChunk {
  cosineSimilarity: number;
  rrfScore: number;
}

export async function hybridSearchActiveChunks(
  client: PoolClient,
  ownerId: string,
  queryText: string,
  queryEmbedding: readonly number[],
  limit = 10
): Promise<RetrievedChunk[]> {
  const vectorLiteral = `[${queryEmbedding.join(",")}]`;
  const result = await client.query<{
    chunk_id: string;
    document_id: string;
    document_name: string;
    version_id: string;
    page_number: number;
    content: string;
    page_verified: boolean;
    cosine_similarity: number;
    rrf_score: number;
  }>(
    `WITH active_chunks AS (
       SELECT
         c.id AS chunk_id,
         c.document_id,
         d.filename AS document_name,
         c.version_id,
         c.page_number,
         c.content,
         c.page_verified,
         c.embedding,
         c.tsv
       FROM chunks c
       JOIN document_versions v
         ON v.id = c.version_id AND v.owner_id = $1
       JOIN documents d
         ON d.id = c.document_id AND d.owner_id = $1
       WHERE c.owner_id = $1
         AND d.active_version_id = v.id
         AND v.is_active = true
         AND v.status = 'ready'
     ),
     vec_top AS (
       SELECT
         chunk_id,
         (1.0 - (embedding <=> $2::vector))::float8 AS cosine_similarity,
         ROW_NUMBER() OVER (ORDER BY embedding <=> $2::vector ASC) AS rank
       FROM active_chunks
       ORDER BY embedding <=> $2::vector ASC
       LIMIT 20
     ),
     fts_top AS (
       SELECT
         chunk_id,
         ROW_NUMBER() OVER (
           ORDER BY ts_rank_cd(tsv, websearch_to_tsquery('english', $3)) DESC
         ) AS rank
       FROM active_chunks
       WHERE tsv @@ websearch_to_tsquery('english', $3)
       LIMIT 20
     ),
     rrf AS (
       SELECT
         COALESCE(v.chunk_id, f.chunk_id) AS chunk_id,
         COALESCE(v.cosine_similarity, 0.0)::float8 AS cosine_similarity,
         (COALESCE(1.0 / (60.0 + v.rank), 0.0) + COALESCE(1.0 / (60.0 + f.rank), 0.0))::float8 AS rrf_score
       FROM vec_top v
       FULL OUTER JOIN fts_top f ON f.chunk_id = v.chunk_id
     )
     SELECT
       ac.chunk_id,
       ac.document_id,
       ac.document_name,
       ac.version_id,
       ac.page_number,
       ac.content,
       ac.page_verified,
       r.cosine_similarity,
       r.rrf_score
     FROM rrf r
     JOIN active_chunks ac ON ac.chunk_id = r.chunk_id
     ORDER BY r.rrf_score DESC, r.cosine_similarity DESC
     LIMIT $4`,
    [ownerId, vectorLiteral, queryText, limit]
  );

  return result.rows.map((r) => ({
    chunkId: r.chunk_id,
    documentId: r.document_id,
    documentName: r.document_name,
    versionId: r.version_id,
    pageNumber: r.page_number,
    content: r.content,
    pageVerified: r.page_verified,
    cosineSimilarity: r.cosine_similarity,
    rrfScore: r.rrf_score
  }));
}
