import type { PoolClient } from "pg";
import {
  REFUSAL_MESSAGE,
  type ChatMessageDto,
  type ClosestPassageDto,
  type ConversationSummaryDto,
  type VerifiedClaimDto
} from "@chat-with-doc/shared";

interface MessageRow {
  id: string;
  role: "user" | "assistant";
  content: string;
  claims: VerifiedClaimDto[] | null;
  closest_passages: ClosestPassageDto[] | null;
  refused: boolean;
  is_outdated: boolean;
  created_at: Date;
}

function mapMessageRow(row: MessageRow): ChatMessageDto {
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    claims: row.claims,
    closestPassages: row.closest_passages,
    refused: row.refused,
    isOutdated: row.is_outdated,
    createdAt: row.created_at.toISOString()
  };
}

export async function listUserConversations(
  client: PoolClient,
  ownerId: string
): Promise<ConversationSummaryDto[]> {
  const result = await client.query<{
    id: string;
    title: string;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT id, title, created_at, updated_at
     FROM conversations
     WHERE owner_id = $1
     ORDER BY updated_at DESC
     LIMIT 50`,
    [ownerId]
  );

  return result.rows.map((r) => ({
    id: r.id,
    title: r.title,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString()
  }));
}

export async function getConversationMessages(
  client: PoolClient,
  ownerId: string,
  conversationId: string
): Promise<ChatMessageDto[] | null> {
  const convRes = await client.query<{ id: string }>(
    `SELECT id FROM conversations WHERE owner_id = $1 AND id = $2 LIMIT 1`,
    [ownerId, conversationId]
  );
  if ((convRes.rowCount ?? 0) === 0) {
    return null;
  }

  const msgRes = await client.query<MessageRow>(
    `SELECT
       m.id,
       m.role,
       m.content,
       m.claims,
       m.closest_passages,
       m.refused,
       (
         m.is_outdated OR EXISTS (
           SELECT 1
           FROM message_citations mc
           LEFT JOIN document_versions dv
             ON dv.id = mc.version_id AND dv.owner_id = $1
           WHERE mc.owner_id = $1
             AND mc.message_id = m.id
             AND (dv.id IS NULL OR dv.is_active = false)
         )
       ) AS is_outdated,
       m.created_at
     FROM messages m
     WHERE m.owner_id = $1 AND m.conversation_id = $2
     ORDER BY m.created_at ASC`,
    [ownerId, conversationId]
  );

  return msgRes.rows.map(mapMessageRow);
}

export async function saveVerifiedChatExchange(
  client: PoolClient,
  input: {
    ownerId: string;
    conversationId?: string;
    question: string;
    claims: VerifiedClaimDto[];
    closestPassages: ClosestPassageDto[];
    refused: boolean;
    hadContradiction: boolean;
  }
): Promise<{ conversationId: string; message: ChatMessageDto } | null> {
  let conversationId = input.conversationId;
  if (conversationId) {
    const convCheck = await client.query<{ id: string }>(
      `SELECT id FROM conversations WHERE owner_id = $1 AND id = $2 FOR UPDATE`,
      [input.ownerId, conversationId]
    );
    if ((convCheck.rowCount ?? 0) === 0) {
      return null;
    }
  } else {
    const title = input.question.trim().slice(0, 80) || "New Conversation";
    const createdConv = await client.query<{ id: string }>(
      `INSERT INTO conversations (owner_id, title) VALUES ($1, $2) RETURNING id`,
      [input.ownerId, title]
    );
    conversationId = createdConv.rows[0]!.id;
  }

  // Re-verify all cited chunks and closest passages are still active and not deleted/superseded mid-flight
  const candidateChunkIds = Array.from(
    new Set([
      ...input.claims.flatMap((c) => c.citations.map((cit) => cit.chunkId)),
      ...input.closestPassages.map((p) => p.chunkId)
    ])
  );

  const activeChunkIds = new Set<string>();
  if (candidateChunkIds.length > 0) {
    const liveRes = await client.query<{ id: string }>(
      `SELECT c.id
       FROM chunks c
       JOIN document_versions v
         ON v.id = c.version_id AND v.owner_id = $1
       JOIN documents d
         ON d.id = c.document_id AND d.owner_id = $1
       WHERE c.owner_id = $1
         AND c.id = ANY($2::uuid[])
         AND d.active_version_id = v.id
         AND v.is_active = true
         AND v.status = 'ready'`,
      [input.ownerId, candidateChunkIds]
    );
    for (const row of liveRes.rows) {
      activeChunkIds.add(row.id);
    }
  }

  const liveClaims = input.claims.filter((claim) =>
    claim.citations.every((cit) => activeChunkIds.has(cit.chunkId))
  );
  const livePassages = input.closestPassages.filter((p) => activeChunkIds.has(p.chunkId));

  const finalRefused =
    input.refused ||
    liveClaims.length === 0 ||
    (input.hadContradiction && liveClaims.length < 2);

  const finalClaims = finalRefused ? [] : liveClaims;
  const finalContent = finalRefused
    ? REFUSAL_MESSAGE
    : finalClaims.map((c) => c.text).join(" ");

  await client.query(
    `INSERT INTO messages (owner_id, conversation_id, role, content)
     VALUES ($1, $2, 'user', $3)`,
    [input.ownerId, conversationId, input.question]
  );

  const assistantRes = await client.query<MessageRow>(
    `INSERT INTO messages
       (owner_id, conversation_id, role, content, claims, closest_passages, refused, is_outdated)
     VALUES ($1, $2, 'assistant', $3, $4, $5, $6, false)
     RETURNING id, role, content, claims, closest_passages, refused, is_outdated, created_at`,
    [
      input.ownerId,
      conversationId,
      finalContent,
      JSON.stringify(finalClaims),
      finalRefused ? JSON.stringify(livePassages) : null,
      finalRefused
    ]
  );

  const assistantMsg = assistantRes.rows[0]!;

  for (const claim of finalClaims) {
    for (const cit of claim.citations) {
      await client.query(
        `INSERT INTO message_citations
           (owner_id, message_id, document_id, version_id, chunk_id, page_number, quote, page_verified)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          input.ownerId,
          assistantMsg.id,
          cit.documentId,
          cit.versionId,
          cit.chunkId,
          cit.pageNumber,
          cit.quote,
          cit.pageVerified
        ]
      );
    }
  }

  await client.query(
    `UPDATE conversations SET updated_at = now() WHERE owner_id = $1 AND id = $2`,
    [input.ownerId, conversationId]
  );

  return {
    conversationId,
    message: mapMessageRow(assistantMsg)
  };
}
