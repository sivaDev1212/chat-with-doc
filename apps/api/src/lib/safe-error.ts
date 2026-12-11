import { PdfProcessingError } from "../services/pdf-extractor.js";

export interface SafeErrorInfo {
  errorClass: string;
  providerStatus: number | null;
  sanitizedMessage: string;
  userMessage: string;
  isPermanent: boolean;
}

function scrubSecrets(raw: string): string {
  return raw
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "[REDACTED_KEY]")
    .replace(/([?&]key=)[^&\s"']+/gi, "$1[REDACTED_KEY]")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1[REDACTED_TOKEN]")
    .replace(/\s+/g, " ")
    .trim();
}

function extractReadableProviderMessage(rawMessage: string): string {
  const trimmed = rawMessage.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: { message?: unknown } };
      if (typeof parsed.error?.message === "string") {
        return parsed.error.message;
      }
    } catch {
      // fall back to raw message
    }
  }
  return trimmed;
}

export function extractSafeErrorInfo(err: unknown): SafeErrorInfo {
  if (err instanceof PdfProcessingError) {
    return {
      errorClass: err.name,
      providerStatus: null,
      sanitizedMessage: err.message,
      userMessage: err.message,
      isPermanent: true
    };
  }

  const errorClass = err instanceof Error ? err.name : typeof err;
  const providerStatus =
    typeof err === "object" &&
    err !== null &&
    "status" in err &&
    typeof (err as { status?: unknown }).status === "number"
      ? (err as { status: number }).status
      : null;

  let rawMessage = err instanceof Error ? err.message : "Unknown error";
  if (errorClass === "ZodError") {
    rawMessage = "Model returned output that failed schema validation";
  } else {
    rawMessage = extractReadableProviderMessage(rawMessage);
  }

  const sanitizedMessage = scrubSecrets(rawMessage).slice(0, 200);

  let userMessage = "Document processing failed";
  let isPermanent = false;

  if (providerStatus === 400 || providerStatus === 401 || providerStatus === 403) {
    userMessage = `Model provider rejected request (HTTP ${providerStatus})`;
    isPermanent = true;
  } else if (providerStatus === 404) {
    userMessage = "Configured AI model was not found (HTTP 404)";
    isPermanent = true;
  } else if (providerStatus === 429 || providerStatus === 503 || providerStatus === 500) {
    userMessage = `Model provider temporarily unavailable (HTTP ${providerStatus})`;
  }

  return {
    errorClass,
    providerStatus,
    sanitizedMessage,
    userMessage,
    isPermanent
  };
}
