export function sanitizeFilename(rawName: string): string {
  const normalizedSlashes = rawName.replace(/\\/g, "/");
  const lastSlash = normalizedSlashes.lastIndexOf("/");
  const base = (lastSlash >= 0 ? normalizedSlashes.slice(lastSlash + 1) : normalizedSlashes).trim();
  const cleaned = base.replace(/[\r\n\t\0]/g, "_");
  return cleaned.length > 0 ? cleaned.slice(0, 200) : "document";
}

export function normalizeFilename(filename: string): string {
  return sanitizeFilename(filename).toLowerCase().replace(/\s+/g, " ");
}

export function stemFilename(filename: string): string {
  const normalized = normalizeFilename(filename);
  const dotIdx = normalized.lastIndexOf(".");
  const withoutExt = dotIdx > 0 ? normalized.slice(0, dotIdx) : normalized;
  return withoutExt
    .replace(/([_-]?(v|ver|version|rev)\s*\d+)$/i, "")
    .replace(/([_-]?(final|draft|updated|new|copy))$/i, "")
    .replace(/\s*\(\d+\)$/, "")
    .replace(/[\s_-]+/g, " ")
    .trim();
}

export interface NamedDocument {
  id: string;
  filename: string;
  normalizedName: string;
}

export function findSimilarDocument<T extends NamedDocument>(
  candidateFilename: string,
  existingDocs: readonly T[]
): T | null {
  const candidateNorm = normalizeFilename(candidateFilename);
  const candidateStem = stemFilename(candidateFilename);

  const exact = existingDocs.find((d) => d.normalizedName === candidateNorm);
  if (exact) {
    return exact;
  }

  if (candidateStem.length < 3) {
    return null;
  }

  const stemMatch = existingDocs.find((d) => stemFilename(d.filename) === candidateStem);
  return stemMatch ?? null;
}
