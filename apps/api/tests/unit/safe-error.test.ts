import { describe, expect, it } from "vitest";
import { z } from "zod";
import { extractSafeErrorInfo } from "../../src/lib/safe-error.js";
import { PdfProcessingError } from "../../src/services/pdf-extractor.js";

describe("extractSafeErrorInfo", () => {
  it("extracts errorClass, providerStatus, and scrubs keys from messages", () => {
    const apiErr = Object.assign(
      new Error(
        JSON.stringify({
          error: {
            code: 404,
            message:
              "models/text-embedding-004 is not found for key=AIzaSyDummySecretValue1234567890"
          }
        })
      ),
      { name: "ApiError", status: 404 }
    );

    const info = extractSafeErrorInfo(apiErr);
    expect(info.errorClass).toBe("ApiError");
    expect(info.providerStatus).toBe(404);
    expect(info.isPermanent).toBe(true);
    expect(info.userMessage).toContain("HTTP 404");
    expect(info.sanitizedMessage).toContain("[REDACTED_KEY]");
    expect(info.sanitizedMessage).not.toContain("AIzaSyDummySecretValue1234567890");
  });

  it("handles ZodError and PdfProcessingError without leaking document content", () => {
    const zodResult = z.object({ a: z.number() }).safeParse({ a: "secret document text" });
    expect(zodResult.success).toBe(false);
    if (!zodResult.success) {
      const zInfo = extractSafeErrorInfo(zodResult.error);
      expect(zInfo.errorClass).toBe("ZodError");
      expect(zInfo.sanitizedMessage).not.toContain("secret document text");
    }

    const pdfInfo = extractSafeErrorInfo(
      new PdfProcessingError("PDF is password-protected and cannot be processed", "password_protected")
    );
    expect(pdfInfo.errorClass).toBe("PdfProcessingError");
    expect(pdfInfo.providerStatus).toBeNull();
    expect(pdfInfo.isPermanent).toBe(true);
  });
});
