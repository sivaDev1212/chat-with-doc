import crypto from "node:crypto";
import { inspectAndExtractPdfTextLayers } from "../services/pdf-extractor.js";
import type { ModelProvider, TranscribedPage } from "./model-provider.js";

export interface MockProviderOptions {
  embeddingDimensions?: number;
  failOnBatchCall?: number;
  overridePageMarkdown?: Record<number, string>;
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

export class MockModelProvider implements ModelProvider {
  private readonly dimensions: number;
  private readonly failOnBatchCall?: number;
  private readonly overridePageMarkdown?: Record<number, string>;
  private batchCallCount = 0;

  constructor(options: MockProviderOptions = {}) {
    this.dimensions = options.embeddingDimensions ?? 768;
    this.failOnBatchCall = options.failOnBatchCall;
    this.overridePageMarkdown = options.overridePageMarkdown;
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
}
