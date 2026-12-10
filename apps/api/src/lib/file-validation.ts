import { sanitizeFilename } from "@chat-with-doc/shared";

export type AllowedMimeType = "application/pdf" | "text/plain" | "text/markdown";

export interface ValidatedUpload {
  filename: string;
  mimeType: AllowedMimeType;
  buffer: Buffer;
}

export class FileValidationError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "FileValidationError";
    this.statusCode = statusCode;
  }
}

const PDF_MAGIC = Buffer.from("%PDF-", "ascii");

function getExtension(filename: string): string {
  const idx = filename.lastIndexOf(".");
  return idx >= 0 ? filename.slice(idx).toLowerCase() : "";
}

export function validateUploadFile(input: {
  originalname: string;
  buffer: Buffer;
  maxFileSizeBytes: number;
}): ValidatedUpload {
  const filename = sanitizeFilename(input.originalname);
  const ext = getExtension(filename);

  if (input.buffer.length === 0) {
    throw new FileValidationError("Uploaded file is empty", 400);
  }
  if (input.buffer.length > input.maxFileSizeBytes) {
    throw new FileValidationError(
      `File exceeds maximum allowed size of ${input.maxFileSizeBytes} bytes`,
      413
    );
  }

  if (ext === ".pdf") {
    if (input.buffer.length < PDF_MAGIC.length || !input.buffer.subarray(0, 5).equals(PDF_MAGIC)) {
      throw new FileValidationError("Invalid PDF file: missing %PDF- header", 400);
    }
    return { filename, mimeType: "application/pdf", buffer: input.buffer };
  }

  if (ext === ".txt" || ext === ".md") {
    if (input.buffer.includes(0x00)) {
      throw new FileValidationError("Text/Markdown files must not contain binary NUL bytes", 400);
    }
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(input.buffer);
    } catch {
      throw new FileValidationError("Text/Markdown file is not valid UTF-8", 400);
    }
    return {
      filename,
      mimeType: ext === ".md" ? "text/markdown" : "text/plain",
      buffer: input.buffer
    };
  }

  throw new FileValidationError("Only PDF (.pdf), TXT (.txt), and Markdown (.md) files are allowed", 400);
}
