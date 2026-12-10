import type { PageVerificationStatus } from "./schemas.js";

export interface NumberCrossCheckResult {
  status: PageVerificationStatus;
  missingInTextLayer: string[];
  missingInMarkdown: string[];
}

const NUMBER_TOKEN_RE = /(?<![A-Za-z0-9_])-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?(?![A-Za-z0-9_])/g;

export function extractCanonicalNumbers(text: string): Array<{ raw: string; canonical: string }> {
  const results: Array<{ raw: string; canonical: string }> = [];
  const matches = text.match(NUMBER_TOKEN_RE) ?? [];
  for (const raw of matches) {
    const stripped = raw.replace(/,/g, "").replace(/%$/, "");
    const num = Number(stripped);
    if (!Number.isFinite(num)) {
      continue;
    }
    const canonical = Object.is(num, -0) ? "0" : String(num);
    results.push({ raw, canonical });
  }
  return results;
}

export function crossCheckPageNumbers(
  markdownText: string,
  textLayerText: string
): NumberCrossCheckResult {
  const nonWhitespaceLayer = textLayerText.replace(/\s+/g, "");
  if (nonWhitespaceLayer.length < 20) {
    return {
      status: "scanned_unverified",
      missingInTextLayer: [],
      missingInMarkdown: []
    };
  }

  const cleanedMarkdown = markdownText.replace(/^\s*\[PAGE\s+\d+\]\s*/gim, "");
  const mdNumbers = extractCanonicalNumbers(cleanedMarkdown);
  const layerNumbers = extractCanonicalNumbers(textLayerText);

  const layerSet = new Set(layerNumbers.map((n) => n.canonical));
  const mdSet = new Set(mdNumbers.map((n) => n.canonical));

  const missingInTextLayer = Array.from(
    new Set(mdNumbers.filter((n) => !layerSet.has(n.canonical)).map((n) => n.raw))
  );

  // Ignore lone 1-digit numbers in text layer (commonly page-number footers)
  const missingInMarkdown = Array.from(
    new Set(
      layerNumbers
        .filter((n) => !mdSet.has(n.canonical) && (n.canonical.length >= 2 || n.raw.includes(".")))
        .map((n) => n.raw)
    )
  );

  if (missingInTextLayer.length > 0 || missingInMarkdown.length > 0) {
    return {
      status: "number_mismatch",
      missingInTextLayer,
      missingInMarkdown
    };
  }

  return {
    status: "verified",
    missingInTextLayer: [],
    missingInMarkdown: []
  };
}
