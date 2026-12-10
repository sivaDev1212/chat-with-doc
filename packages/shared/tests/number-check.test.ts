import { describe, expect, it } from "vitest";
import { crossCheckPageNumbers } from "../src/number-check.js";

describe("crossCheckPageNumbers", () => {
  it("flags scanned pages when text layer is nearly empty", () => {
    const result = crossCheckPageNumbers("| Revenue | $1,200 |\n| --- | --- |", "   \n ");
    expect(result.status).toBe("scanned_unverified");
  });

  it("verifies pages when numbers match across comma/decimal formatting", () => {
    const layer = "Annual SLA uptime is 99.95% and penalty cap is $150000 for 2025. Page 4";
    const md = "[PAGE 4]\nAnnual SLA uptime is **99.95%** and penalty cap is $150,000.00 in 2025.";
    const result = crossCheckPageNumbers(md, layer);
    expect(result.status).toBe("verified");
    expect(result.missingInTextLayer).toEqual([]);
    expect(result.missingInMarkdown).toEqual([]);
  });

  it("flags number_mismatch when LLM transcription alters or drops numbers", () => {
    const layer = "Termination notice period is 60 days and fee is $25000.";
    const md = "Termination notice period is 30 days and fee is $25,000.";
    const result = crossCheckPageNumbers(md, layer);
    expect(result.status).toBe("number_mismatch");
    expect(result.missingInTextLayer).toContain("30");
    expect(result.missingInMarkdown).toContain("60");
  });
});
