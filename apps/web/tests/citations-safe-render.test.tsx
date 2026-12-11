import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PdfViewerModal } from "../src/components/PdfViewerModal";

describe("citation rendering safety", () => {
  it("escapes HTML/script payloads and links directly to PDF #page=N", () => {
    const html = renderToStaticMarkup(
      React.createElement(PdfViewerModal, {
        target: {
          documentId: "11111111-1111-1111-1111-111111111111",
          documentName: "contract.pdf",
          pageNumber: 7,
          quote: '<script>alert("xss")</script> [evil](https://evil.example)',
          pageVerified: false
        },
        onClose: () => undefined
      })
    );

    expect(html).toContain("contract.pdf");
    expect(html).toContain("Page 7");
    expect(html).toContain("unverified page");
    expect(html).toContain("/api/documents/11111111-1111-1111-1111-111111111111/file#page=7");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
});
