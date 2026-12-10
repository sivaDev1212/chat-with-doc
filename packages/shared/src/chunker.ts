export interface PageMarkdownInput {
  pageNumber: number;
  markdownText: string;
  pageVerified: boolean;
}

export interface StructuredChunk {
  pageNumber: number;
  chunkIndex: number;
  chunkType: "prose" | "table";
  headingPath: string[];
  content: string;
  pageVerified: boolean;
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const UNIT_HINT_RE = /\b(units?|in\s+\$|usd|eur|millions?|thousands?|%|\(\$|\(usd)\b/i;

function isTableRowLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes("|") && trimmed.length >= 3;
}

function isUnitsSubheaderRow(line: string): boolean {
  const trimmed = line.trim();
  if (!isTableRowLine(trimmed)) {
    return false;
  }
  const cells = trimmed
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
  if (cells.length === 0) {
    return false;
  }
  // A unit subheader row has unit hints or blank cells and no long numeric data values
  const hasUnitHint = cells.some((c) => UNIT_HINT_RE.test(c) || /^\([^)]+\)$/.test(c));
  const hasStandaloneNumber = cells.some((c) => /^-?\d[\d,.]*%?$/.test(c));
  return hasUnitHint && !hasStandaloneNumber;
}

interface ParsedBlock {
  type: "prose" | "table";
  headingPath: string[];
  lines: string[];
  tablePreamble?: string[];
}

function parseBlocksFromMarkdown(
  markdown: string,
  initialHeadings: string[]
): { blocks: ParsedBlock[]; trailingHeadings: string[] } {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: ParsedBlock[] = [];
  const headingStack = [...initialHeadings];

  let i = 0;
  let proseBuffer: string[] = [];

  const flushProse = () => {
    const text = proseBuffer.join("\n").trim();
    if (text.length > 0) {
      blocks.push({
        type: "prose",
        headingPath: [...headingStack],
        lines: text.split("\n")
      });
    }
    proseBuffer = [];
  };

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const headingMatch = line.match(HEADING_RE);

    if (headingMatch) {
      flushProse();
      const level = headingMatch[1]!.length;
      const title = headingMatch[2]!.trim();
      headingStack.splice(level - 1);
      headingStack[level - 1] = title;
      proseBuffer.push(line);
      i += 1;
      continue;
    }

    const nextLine = lines[i + 1] ?? "";
    if (isTableRowLine(line) && TABLE_SEPARATOR_RE.test(nextLine)) {
      // Check if the immediately preceding non-empty prose line was a units/table caption
      let captionLine: string | undefined;
      while (proseBuffer.length > 0 && proseBuffer[proseBuffer.length - 1]!.trim() === "") {
        proseBuffer.pop();
      }
      const lastProse = proseBuffer[proseBuffer.length - 1];
      if (lastProse && (UNIT_HINT_RE.test(lastProse) || /^table\s+\d+/i.test(lastProse.trim()))) {
        captionLine = proseBuffer.pop();
      }

      flushProse();

      const preamble: string[] = [];
      if (captionLine) {
        preamble.push(captionLine);
      }
      preamble.push(line, nextLine);

      let j = i + 2;
      if (j < lines.length && isUnitsSubheaderRow(lines[j] ?? "")) {
        preamble.push(lines[j]!);
        j += 1;
      }

      const dataRows: string[] = [];
      while (j < lines.length && isTableRowLine(lines[j] ?? "") && !TABLE_SEPARATOR_RE.test(lines[j] ?? "")) {
        dataRows.push(lines[j]!);
        j += 1;
      }

      blocks.push({
        type: "table",
        headingPath: [...headingStack],
        tablePreamble: preamble,
        lines: dataRows
      });
      i = j;
      continue;
    }

    if (line.trim() === "" && proseBuffer.length > 0 && proseBuffer[proseBuffer.length - 1] === "") {
      flushProse();
    } else {
      proseBuffer.push(line);
    }
    i += 1;
  }

  flushProse();
  return { blocks, trailingHeadings: headingStack };
}

function splitProseBlock(block: ParsedBlock, maxChars: number): string[] {
  const prefix = block.headingPath.length > 0 ? `[Section: ${block.headingPath.join(" > ")}]\n` : "";
  const body = block.lines.join("\n").trim();
  if (prefix.length + body.length <= maxChars) {
    return [prefix + body];
  }

  const paragraphs = body.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = prefix;

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      continue;
    }

    if (current.length + trimmed.length + 2 <= maxChars) {
      current = current === prefix ? prefix + trimmed : `${current}\n\n${trimmed}`;
      continue;
    }

    if (current !== prefix) {
      chunks.push(current);
      current = prefix;
    }

    if (prefix.length + trimmed.length <= maxChars) {
      current = prefix + trimmed;
    } else {
      // Split overly long paragraph by lines/sentences cleanly
      const parts = trimmed.split(/(?<=[.!?])\s+|\n/);
      for (const part of parts) {
        if (!part) continue;
        if (current.length + part.length + 1 <= maxChars) {
          current = current === prefix ? prefix + part : `${current} ${part}`;
        } else {
          if (current !== prefix) {
            chunks.push(current);
          }
          current = prefix + part.slice(0, Math.max(100, maxChars - prefix.length));
        }
      }
    }
  }

  if (current !== prefix) {
    chunks.push(current);
  }
  return chunks;
}

function splitTableBlock(block: ParsedBlock, maxChars: number): string[] {
  const headingPrefix =
    block.headingPath.length > 0 ? `[Section: ${block.headingPath.join(" > ")}]\n` : "";
  const preambleText = (block.tablePreamble ?? []).join("\n");
  const header = `${headingPrefix}${preambleText}`;

  if (block.lines.length === 0) {
    return [header];
  }

  const chunks: string[] = [];
  let currentRows: string[] = [];
  let currentLen = header.length;

  for (const row of block.lines) {
    const addedLen = row.length + 1;
    if (currentRows.length > 0 && currentLen + addedLen > maxChars) {
      chunks.push(`${header}\n${currentRows.join("\n")}`);
      currentRows = [row];
      currentLen = header.length + addedLen;
    } else {
      currentRows.push(row);
      currentLen += addedLen;
    }
  }

  if (currentRows.length > 0) {
    chunks.push(`${header}\n${currentRows.join("\n")}`);
  }

  return chunks;
}

export function chunkMarkdownPages(
  pages: readonly PageMarkdownInput[],
  options: { maxChars?: number } = {}
): StructuredChunk[] {
  const maxChars = options.maxChars ?? 1400;
  const output: StructuredChunk[] = [];
  let headingContext: string[] = [];
  let chunkIndex = 0;

  for (const page of pages) {
    const { blocks, trailingHeadings } = parseBlocksFromMarkdown(page.markdownText, headingContext);
    headingContext = trailingHeadings;

    for (const block of blocks) {
      const texts =
        block.type === "table"
          ? splitTableBlock(block, maxChars)
          : splitProseBlock(block, maxChars);

      for (const content of texts) {
        output.push({
          pageNumber: page.pageNumber,
          chunkIndex,
          chunkType: block.type,
          headingPath: block.headingPath,
          content,
          pageVerified: page.pageVerified
        });
        chunkIndex += 1;
      }
    }
  }

  return output;
}
