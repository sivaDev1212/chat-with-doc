import { PDFDocument } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

export class PdfProcessingError extends Error {
  readonly code: "password_protected" | "corrupt_pdf" | "page_limit_exceeded";

  constructor(
    message: string,
    code: "password_protected" | "corrupt_pdf" | "page_limit_exceeded"
  ) {
    super(message);
    this.name = "PdfProcessingError";
    this.code = code;
  }
}

export interface ExtractedPdfPage {
  pageNumber: number;
  textLayerText: string;
}

export interface PdfInspectionResult {
  pageCount: number;
  pages: ExtractedPdfPage[];
}

function groupTextItemsIntoLines(
  items: Array<{ str?: string; transform?: number[]; hasEOL?: boolean }>
): string {
  const lines: string[] = [];
  let currentLine = "";
  let lastY: number | null = null;

  for (const item of items) {
    const str = item.str ?? "";
    const y = Array.isArray(item.transform) ? item.transform[5] ?? null : null;

    if (lastY !== null && y !== null && Math.abs(y - lastY) > 3) {
      if (currentLine.trim().length > 0) {
        lines.push(currentLine.trim());
      }
      currentLine = str;
    } else {
      currentLine = currentLine.length > 0 && str.length > 0 ? `${currentLine} ${str}` : currentLine + str;
    }

    if (item.hasEOL) {
      if (currentLine.trim().length > 0) {
        lines.push(currentLine.trim());
      }
      currentLine = "";
      lastY = null;
    } else if (y !== null) {
      lastY = y;
    }
  }

  if (currentLine.trim().length > 0) {
    lines.push(currentLine.trim());
  }

  return lines.join("\n");
}

function isPasswordError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const name = (err as { name?: string }).name ?? "";
  const message = (err as { message?: string }).message ?? "";
  return (
    err instanceof pdfjsLib.PasswordException ||
    name === "PasswordException" ||
    /password/i.test(message)
  );
}

export async function inspectAndExtractPdfTextLayers(
  pdfBuffer: Buffer,
  maxPages: number
): Promise<PdfInspectionResult> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(pdfBuffer),
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0
  });

  let pdfDoc: Awaited<typeof loadingTask.promise> | null = null;
  try {
    pdfDoc = await loadingTask.promise;
    const pageCount = pdfDoc.numPages;

    if (pageCount <= 0) {
      throw new PdfProcessingError("PDF has no pages", "corrupt_pdf");
    }
    if (pageCount > maxPages) {
      throw new PdfProcessingError(
        `PDF has ${pageCount} pages, exceeding the limit of ${maxPages} pages`,
        "page_limit_exceeded"
      );
    }

    const pages: ExtractedPdfPage[] = [];
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      const page = await pdfDoc.getPage(pageNumber);
      const textContent = await page.getTextContent();
      const textLayerText = groupTextItemsIntoLines(
        textContent.items as Array<{ str?: string; transform?: number[]; hasEOL?: boolean }>
      );
      pages.push({ pageNumber, textLayerText });
    }

    return { pageCount, pages };
  } catch (err) {
    if (err instanceof PdfProcessingError) {
      throw err;
    }
    if (isPasswordError(err)) {
      throw new PdfProcessingError(
        "PDF is password-protected and cannot be processed",
        "password_protected"
      );
    }
    throw new PdfProcessingError("PDF file is corrupt or unreadable", "corrupt_pdf");
  } finally {
    if (pdfDoc) {
      await pdfDoc.cleanup().catch(() => undefined);
    }
    await loadingTask.destroy().catch(() => undefined);
  }
}

export async function slicePdfPages(
  pdfBuffer: Buffer,
  pageNumbers: readonly number[]
): Promise<Buffer> {
  let srcDoc: PDFDocument;
  try {
    srcDoc = await PDFDocument.load(pdfBuffer, { ignoreEncryption: false });
  } catch (err) {
    if (err instanceof Error && /encrypted|password/i.test(err.message)) {
      throw new PdfProcessingError(
        "PDF is password-protected and cannot be processed",
        "password_protected"
      );
    }
    throw new PdfProcessingError("PDF file is corrupt or unreadable", "corrupt_pdf");
  }

  const outDoc = await PDFDocument.create();
  const indices = pageNumbers.map((p) => p - 1);
  const copied = await outDoc.copyPages(srcDoc, indices);
  for (const page of copied) {
    outDoc.addPage(page);
  }
  const bytes = await outDoc.save();
  return Buffer.from(bytes);
}
