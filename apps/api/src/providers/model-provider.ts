import type {
  AnswerGenerationOutput,
  ClaimVerificationVerdict
} from "@chat-with-doc/shared";
import type { RetrievedChunk } from "../repositories/chunks.js";

export interface TranscribedPage {
  pageNumber: number;
  markdown: string;
}

export interface VerifyClaimInputItem {
  claimIndex: number;
  claimText: string;
  quote: string;
  chunkContent: string;
}

export interface ModelProvider {
  transcribePdfBatch(input: {
    pdfBytes: Buffer;
    pageNumbers: number[];
  }): Promise<TranscribedPage[]>;
  embedBatch(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
  generateClaims(input: {
    question: string;
    chunks: readonly RetrievedChunk[];
  }): Promise<AnswerGenerationOutput>;
  verifyClaimsSupport(input: {
    question: string;
    items: readonly VerifyClaimInputItem[];
  }): Promise<ClaimVerificationVerdict[]>;
}
