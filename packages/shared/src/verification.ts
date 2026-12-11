import { extractCanonicalNumbers } from "./number-check.js";
import type { RawModelClaim } from "./schemas.js";

export interface VerifiableChunk {
  chunkId: string;
  documentId: string;
  documentName: string;
  versionId: string;
  pageNumber: number;
  content: string;
  pageVerified: boolean;
}

export interface DeterministicVerifiedClaim {
  claim: RawModelClaim;
  matchedChunk: VerifiableChunk;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function quoteExistsInChunk(quote: string, chunkContent: string): boolean {
  const trimmedQuote = quote.trim();
  if (trimmedQuote.length < 3) {
    return false;
  }
  if (chunkContent.includes(trimmedQuote)) {
    return true;
  }
  const normalizedQuote = normalizeWhitespace(trimmedQuote);
  const normalizedChunk = normalizeWhitespace(chunkContent);
  return normalizedQuote.length >= 3 && normalizedChunk.includes(normalizedQuote);
}

export function allClaimNumbersInQuote(claimText: string, quote: string): boolean {
  const claimNumbers = extractCanonicalNumbers(claimText);
  if (claimNumbers.length === 0) {
    return true;
  }
  const quoteNumbers = new Set(extractCanonicalNumbers(quote).map((n) => n.canonical));
  return claimNumbers.every((n) => quoteNumbers.has(n.canonical));
}

export function verifyClaimsDeterministic(
  claims: readonly RawModelClaim[],
  retrievedChunksById: ReadonlyMap<string, VerifiableChunk>
): DeterministicVerifiedClaim[] {
  const verified: DeterministicVerifiedClaim[] = [];

  for (const claim of claims) {
    if (claim.chunkIds.length === 0) {
      continue;
    }

    // Every cited chunkId must belong to this user's retrieved active set
    const citedChunks: VerifiableChunk[] = [];
    let allRetrieved = true;
    for (const id of claim.chunkIds) {
      const found = retrievedChunksById.get(id);
      if (!found) {
        allRetrieved = false;
        break;
      }
      citedChunks.push(found);
    }
    if (!allRetrieved) {
      continue;
    }

    // Quote must appear verbatim in at least one cited chunk
    const matchedChunk = citedChunks.find((chunk) => quoteExistsInChunk(claim.quote, chunk.content));
    if (!matchedChunk) {
      continue;
    }

    // Every number in the claim must appear in the supporting quote
    if (!allClaimNumbersInQuote(claim.text, claim.quote)) {
      continue;
    }

    verified.push({ claim, matchedChunk });
  }

  return verified;
}
