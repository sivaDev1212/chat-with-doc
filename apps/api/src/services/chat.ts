import type { Pool } from "pg";
import {
  REFUSAL_MESSAGE,
  verifyClaimsDeterministic,
  type ChatMessageDto,
  type ClosestPassageDto,
  type VerifiedClaimDto
} from "@chat-with-doc/shared";
import { withUserDb } from "../db/pool.js";
import type { ModelProvider } from "../providers/model-provider.js";
import { saveVerifiedChatExchange } from "../repositories/chat.js";
import { hybridSearchActiveChunks, type RetrievedChunk } from "../repositories/chunks.js";

export interface ChatHooks {
  beforePersist?: () => Promise<void>;
}

export class ConversationNotFoundError extends Error {
  constructor() {
    super("Conversation not found");
    this.name = "ConversationNotFoundError";
  }
}

function buildClosestPassages(chunks: readonly RetrievedChunk[]): ClosestPassageDto[] {
  return chunks.slice(0, 3).map((c) => ({
    documentId: c.documentId,
    documentName: c.documentName,
    versionId: c.versionId,
    chunkId: c.chunkId,
    pageNumber: c.pageNumber,
    excerpt: c.content.trim().slice(0, 320),
    pageVerified: c.pageVerified
  }));
}

export async function answerUserQuestion(
  pool: Pool,
  provider: ModelProvider,
  input: {
    ownerId: string;
    conversationId?: string;
    question: string;
    hooks?: ChatHooks;
  }
): Promise<{ conversationId: string; message: ChatMessageDto }> {
  const queryEmbedding = await provider.embedQuery(input.question);

  const retrievedChunks = await withUserDb(pool, input.ownerId, (client) =>
    hybridSearchActiveChunks(client, input.ownerId, input.question, queryEmbedding, 10)
  );

  if (retrievedChunks.length === 0) {
    if (input.hooks?.beforePersist) {
      await input.hooks.beforePersist();
    }
    const saved = await withUserDb(pool, input.ownerId, (client) =>
      saveVerifiedChatExchange(client, {
        ownerId: input.ownerId,
        conversationId: input.conversationId,
        question: input.question,
        claims: [],
        closestPassages: [],
        refused: true,
        hadContradiction: false
      })
    );
    if (!saved) {
      throw new ConversationNotFoundError();
    }
    return saved;
  }

  const chunkMap = new Map(retrievedChunks.map((c) => [c.chunkId, c]));
  const rawAnswer = await provider.generateClaims({
    question: input.question,
    chunks: retrievedChunks
  });

  // Stage 1: Deterministic server verification (retrieved chunk, verbatim quote, numbers in quote)
  const deterministicClaims = verifyClaimsDeterministic(rawAnswer.claims, chunkMap);

  // Stage 2: Second model call verifying quote in full chunk context genuinely supports claim
  let verifiedClaims: VerifiedClaimDto[] = [];
  if (deterministicClaims.length > 0) {
    const verdicts = await provider.verifyClaimsSupport({
      question: input.question,
      items: deterministicClaims.map((dc, idx) => ({
        claimIndex: idx,
        claimText: dc.claim.text,
        quote: dc.claim.quote,
        chunkContent: dc.matchedChunk.content
      }))
    });

    const verdictMap = new Map(verdicts.map((v) => [v.claimIndex, v.verdict]));
    for (let i = 0; i < deterministicClaims.length; i += 1) {
      if (verdictMap.get(i) === "supported") {
        const dc = deterministicClaims[i]!;
        verifiedClaims.push({
          text: dc.claim.text,
          citations: [
            {
              documentId: dc.matchedChunk.documentId,
              documentName: dc.matchedChunk.documentName,
              versionId: dc.matchedChunk.versionId,
              chunkId: dc.matchedChunk.chunkId,
              pageNumber: dc.matchedChunk.pageNumber,
              quote: dc.claim.quote.trim(),
              pageVerified: dc.matchedChunk.pageVerified
            }
          ]
        });
      }
    }
  }

  const hadContradiction = Boolean(rawAnswer.hasContradiction);
  const partialContradictionDropped = hadContradiction && verifiedClaims.length < 2;
  const shouldRefuse =
    verifiedClaims.length === 0 ||
    partialContradictionDropped ||
    Boolean(rawAnswer.insufficientEvidence && verifiedClaims.length === 0);

  if (shouldRefuse) {
    verifiedClaims = [];
  }

  const closestPassages = shouldRefuse ? buildClosestPassages(retrievedChunks) : [];

  if (input.hooks?.beforePersist) {
    await input.hooks.beforePersist();
  }

  const saved = await withUserDb(pool, input.ownerId, (client) =>
    saveVerifiedChatExchange(client, {
      ownerId: input.ownerId,
      conversationId: input.conversationId,
      question: input.question,
      claims: verifiedClaims,
      closestPassages,
      refused: shouldRefuse,
      hadContradiction
    })
  );

  if (!saved) {
    throw new ConversationNotFoundError();
  }

  // Ensure refusal string consistency
  if (saved.message.refused && saved.message.content !== REFUSAL_MESSAGE) {
    saved.message.content = REFUSAL_MESSAGE;
  }

  return saved;
}
