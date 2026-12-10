import { describe, expect, it } from "vitest";
import { chunkMarkdownPages } from "../src/chunker.js";

describe("chunkMarkdownPages", () => {
  it("never splits a table row and repeats headers and units in every split table chunk", () => {
    const rows = Array.from({ length: 12 }, (_, idx) => `| Item-${idx + 1} | ${100 + idx} | ${10 + idx}% |`);
    const markdown = [
      "# Financial Summary",
      "Units: USD in thousands",
      "| Line Item | Amount | Margin |",
      "| --- | --- | --- |",
      "| ($000s) | (USD) | (%) |",
      ...rows
    ].join("\n");

    const chunks = chunkMarkdownPages(
      [{ pageNumber: 3, markdownText: markdown, pageVerified: true }],
      { maxChars: 260 }
    );

    const tableChunks = chunks.filter((c) => c.chunkType === "table");
    expect(tableChunks.length).toBeGreaterThan(2);

    for (const chunk of tableChunks) {
      expect(chunk.pageNumber).toBe(3);
      expect(chunk.headingPath).toEqual(["Financial Summary"]);
      expect(chunk.content).toContain("Units: USD in thousands");
      expect(chunk.content).toContain("| Line Item | Amount | Margin |");
      expect(chunk.content).toContain("| --- | --- | --- |");
      expect(chunk.content).toContain("| ($000s) | (USD) | (%) |");

      const dataLines = chunk.content
        .split("\n")
        .filter((line) => line.startsWith("| Item-"));
      expect(dataLines.length).toBeGreaterThan(0);
      for (const row of dataLines) {
        expect(row).toMatch(/^\| Item-\d+ \| \d+ \| \d+% \|$/);
      }
    }
  });
});
