import { describe, expect, it } from "vitest";
import { findSimilarDocument, normalizeFilename, stemFilename } from "../src/filename.js";

describe("filename similarity helpers", () => {
  it("normalizes and stems versioned filenames", () => {
    expect(normalizeFilename("C:\\docs\\Contract_v2.PDF")).toBe("contract_v2.pdf");
    expect(stemFilename("Contract_v2.pdf")).toBe("contract");
    expect(stemFilename("Contract (1).pdf")).toBe("contract");
    expect(stemFilename("Contract-final.pdf")).toBe("contract");
  });

  it("finds exact or version-stem matching documents", () => {
    const existing = [
      { id: "11111111-1111-1111-1111-111111111111", filename: "MSA_v1.pdf", normalizedName: "msa_v1.pdf" },
      { id: "22222222-2222-2222-2222-222222222222", filename: "Employee Handbook.md", normalizedName: "employee handbook.md" }
    ];

    expect(findSimilarDocument("MSA_v2.pdf", existing)?.id).toBe("11111111-1111-1111-1111-111111111111");
    expect(findSimilarDocument("employee handbook.md", existing)?.id).toBe(
      "22222222-2222-2222-2222-222222222222"
    );
    expect(findSimilarDocument("Q4_Financials.pdf", existing)).toBeNull();
  });
});
