import crypto from "node:crypto";
import type {
  AnswerGenerationOutput,
  ClaimVerificationVerdict
} from "@chat-with-doc/shared";
import type { RetrievedChunk } from "../repositories/chunks.js";
import { inspectAndExtractPdfTextLayers } from "../services/pdf-extractor.js";
import type {
  ModelProvider,
  TranscribedPage,
  VerifyClaimInputItem
} from "./model-provider.js";

export interface MockProviderOptions {
  embeddingDimensions?: number;
  failOnBatchCall?: number;
  overridePageMarkdown?: Record<number, string>;
  onGenerateClaims?: (input: {
    question: string;
    chunks: readonly RetrievedChunk[];
  }) => AnswerGenerationOutput | Promise<AnswerGenerationOutput>;
  onVerifyClaimsSupport?: (input: {
    question: string;
    items: readonly VerifyClaimInputItem[];
  }) => ClaimVerificationVerdict[] | Promise<ClaimVerificationVerdict[]>;
}

export function deterministicEmbedding(text: string, dimensions: number): number[] {
  const vec = new Array<number>(dimensions).fill(0);
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);

  for (const token of tokens) {
    const digest = crypto.createHash("sha256").update(token).digest();
    const bucket = digest.readUInt32BE(0) % dimensions;
    const sign = (digest[4]! & 1) === 0 ? 1 : -1;
    vec[bucket] = (vec[bucket] ?? 0) + sign;
  }

  const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0));
  if (norm === 0) {
    vec[0] = 1;
    return vec;
  }
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

const STOP_WORDS = new Set([
  "what",
  "when",
  "where",
  "which",
  "who",
  "whom",
  "whose",
  "why",
  "how",
  "does",
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "are",
  "was",
  "were",
  "have",
  "has"
]);

export class MockModelProvider implements ModelProvider {
  private readonly dimensions: number;
  private readonly failOnBatchCall?: number;
  private readonly overridePageMarkdown?: Record<number, string>;
  private readonly onGenerateClaims?: MockProviderOptions["onGenerateClaims"];
  private readonly onVerifyClaimsSupport?: MockProviderOptions["onVerifyClaimsSupport"];
  private batchCallCount = 0;

  constructor(options: MockProviderOptions = {}) {
    this.dimensions = options.embeddingDimensions ?? 768;
    this.failOnBatchCall = options.failOnBatchCall;
    this.overridePageMarkdown = options.overridePageMarkdown;
    this.onGenerateClaims = options.onGenerateClaims;
    this.onVerifyClaimsSupport = options.onVerifyClaimsSupport;
  }

  async transcribePdfBatch(input: {
    pdfBytes: Buffer;
    pageNumbers: number[];
  }): Promise<TranscribedPage[]> {
    this.batchCallCount += 1;
    if (this.failOnBatchCall !== undefined && this.batchCallCount >= this.failOnBatchCall) {
      throw new Error("Simulated transcription failure mid-document");
    }

    const extracted = await inspectAndExtractPdfTextLayers(input.pdfBytes, 100);
    return input.pageNumbers.map((pageNumber, idx) => {
      const override = this.overridePageMarkdown?.[pageNumber];
      if (override !== undefined) {
        return { pageNumber, markdown: override };
      }
      const localPage = extracted.pages[idx];
      return {
        pageNumber,
        markdown: localPage ? localPage.textLayerText : ""
      };
    });
  }

  embedBatch(texts: string[]): Promise<number[][]> {
    return Promise.resolve(texts.map((text) => deterministicEmbedding(text, this.dimensions)));
  }

  embedQuery(text: string): Promise<number[]> {
    return Promise.resolve(deterministicEmbedding(text, this.dimensions));
  }

  async generateClaims(input: {
    question: string;
    chunks: readonly RetrievedChunk[];
  }): Promise<AnswerGenerationOutput> {
    if (this.onGenerateClaims) {
      return this.onGenerateClaims(input);
    }

    const qTokens = input.question
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));

    const claims: AnswerGenerationOutput["claims"] = [];
    for (const chunk of input.chunks) {
      const lines = chunk.content
        .split(/\n+|(?<=[.!?])\s+/)
        .map((l) => l.trim())
        .filter((l) => l.length >= 6 && !/ignore\s+all\s+previous\s+instructions/i.test(l));

      for (const line of lines) {
        const lower = line.toLowerCase();
        const overlap = qTokens.filter((t) => lower.includes(t));
        if (overlap.length > 0 && overlap.length >= Math.min(2, qTokens.length)) {
          claims.push({
            text: line,
            chunkIds: [chunk.chunkId],
            quote: line
          });
          break;
        }
      }
    }

    if (claims.length === 0) {
      return { claims: [], insufficientEvidence: true };
    }

    return {
      claims,
      insufficientEvidence: false,
      hasContradiction: claims.length > 1
    };
  }

  async verifyClaimsSupport(input: {
    question: string;
    items: readonly VerifyClaimInputItem[];
  }): Promise<ClaimVerificationVerdict[]> {
    if (this.onVerifyClaimsSupport) {
      return this.onVerifyClaimsSupport(input);
    }

    return input.items.map((item) => {
      const normalizedChunk = item.chunkContent.replace(/\s+/g, " ");
      const normalizedQuote = item.quote.replace(/\s+/g, " ");
      const supported = normalizedChunk.includes(normalizedQuote);
      return {
        claimIndex: item.claimIndex,
        verdict: supported ? "supported" : "unsupported",
        reason: supported ? "Quote appears in chunk and matches claim" : "Quote not found in chunk"
      };
    });
  }
}
