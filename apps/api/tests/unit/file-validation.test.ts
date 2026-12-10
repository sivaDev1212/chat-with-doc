import { describe, expect, it } from "vitest";
import { FileValidationError, validateUploadFile } from "../../src/lib/file-validation.js";

describe("validateUploadFile", () => {
  const maxBytes = 1024;

  it("accepts valid PDF, TXT, and MD files", () => {
    const pdf = validateUploadFile({
      originalname: "contract.pdf",
      buffer: Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "ascii"),
      maxFileSizeBytes: maxBytes
    });
    expect(pdf.mimeType).toBe("application/pdf");

    const txt = validateUploadFile({
      originalname: "notes.txt",
      buffer: Buffer.from("Hello world", "utf8"),
      maxFileSizeBytes: maxBytes
    });
    expect(txt.mimeType).toBe("text/plain");

    const md = validateUploadFile({
      originalname: "policy.md",
      buffer: Buffer.from("# Policy\n\nRule 1", "utf8"),
      maxFileSizeBytes: maxBytes
    });
    expect(md.mimeType).toBe("text/markdown");
  });

  it("rejects disallowed extensions, spoofed PDF magic bytes, invalid UTF-8, and oversized files", () => {
    expect(() =>
      validateUploadFile({
        originalname: "payload.html",
        buffer: Buffer.from("<script>alert(1)</script>", "utf8"),
        maxFileSizeBytes: maxBytes
      })
    ).toThrow(FileValidationError);

    expect(() =>
      validateUploadFile({
        originalname: "fake.pdf",
        buffer: Buffer.from("<html>not a pdf</html>", "utf8"),
        maxFileSizeBytes: maxBytes
      })
    ).toThrow(/%PDF-/);

    expect(() =>
      validateUploadFile({
        originalname: "bad.txt",
        buffer: Buffer.from([0x61, 0x00, 0x62]),
        maxFileSizeBytes: maxBytes
      })
    ).toThrow(/NUL/);

    expect(() =>
      validateUploadFile({
        originalname: "bad-utf8.md",
        buffer: Buffer.from([0xff, 0xfe, 0xfd]),
        maxFileSizeBytes: maxBytes
      })
    ).toThrow(/UTF-8/);

    try {
      validateUploadFile({
        originalname: "huge.txt",
        buffer: Buffer.alloc(maxBytes + 1, 0x41),
        maxFileSizeBytes: maxBytes
      });
      expect.fail("Expected size error");
    } catch (err) {
      expect(err).toBeInstanceOf(FileValidationError);
      expect((err as FileValidationError).statusCode).toBe(413);
    }
  });
});
