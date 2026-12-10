import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/lib/logger.js";

describe("logger redaction", () => {
  it("never logs passwords, tokens, document text, bytes, questions, or answers", () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk.toString("utf8"));
        callback();
      }
    });

    const log = createLogger("info", stream);
    const sensitive = {
      password: "SUPER_SECRET_PASSWORD_123",
      token: "RAW_SESSION_TOKEN_ABC",
      question: "CONFIDENTIAL_USER_QUESTION_XYZ",
      answer: "CONFIDENTIAL_MODEL_ANSWER_XYZ",
      quote: "VERBATIM_DOC_QUOTE_XYZ",
      content: "CHUNK_CONTENT_SECRET_XYZ",
      markdown: "PAGE_MARKDOWN_SECRET_XYZ",
      documentText: "FULL_DOCUMENT_TEXT_SECRET",
      fileBytes: "RAW_PDF_BYTES_SECRET",
      req: {
        headers: {
          cookie: "cwd_session=RAW_COOKIE_SECRET",
          authorization: "Bearer SECRET_BEARER"
        },
        body: { secret: "BODY_SECRET" }
      }
    };

    log.info(sensitive, "Audit event");
    const output = chunks.join("");

    expect(output).toContain("[REDACTED]");
    expect(output).not.toContain("SUPER_SECRET_PASSWORD_123");
    expect(output).not.toContain("RAW_SESSION_TOKEN_ABC");
    expect(output).not.toContain("CONFIDENTIAL_USER_QUESTION_XYZ");
    expect(output).not.toContain("CONFIDENTIAL_MODEL_ANSWER_XYZ");
    expect(output).not.toContain("VERBATIM_DOC_QUOTE_XYZ");
    expect(output).not.toContain("CHUNK_CONTENT_SECRET_XYZ");
    expect(output).not.toContain("PAGE_MARKDOWN_SECRET_XYZ");
    expect(output).not.toContain("FULL_DOCUMENT_TEXT_SECRET");
    expect(output).not.toContain("RAW_PDF_BYTES_SECRET");
    expect(output).not.toContain("RAW_COOKIE_SECRET");
    expect(output).not.toContain("SECRET_BEARER");
    expect(output).not.toContain("BODY_SECRET");
  });
});
