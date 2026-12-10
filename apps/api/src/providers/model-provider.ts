export interface TranscribedPage {
  pageNumber: number;
  markdown: string;
}

export interface ModelProvider {
  transcribePdfBatch(input: {
    pdfBytes: Buffer;
    pageNumbers: number[];
  }): Promise<TranscribedPage[]>;
  embedBatch(texts: string[]): Promise<number[][]>;
}
