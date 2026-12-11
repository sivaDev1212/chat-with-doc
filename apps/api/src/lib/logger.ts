import pino, { type DestinationStream, type Logger } from "pino";

const REDACT_PATHS = [
  "req.headers.cookie",
  "req.headers.authorization",
  "req.body",
  "res.body",
  "password",
  "passwordHash",
  "apiKey",
  "GEMINI_API_KEY",
  "token",
  "tokenHash",
  "question",
  "answer",
  "quote",
  "content",
  "markdown",
  "markdownText",
  "textLayerText",
  "documentText",
  "fileBytes",
  "*.password",
  "*.apiKey",
  "*.question",
  "*.answer",
  "*.quote",
  "*.content",
  "*.markdown",
  "*.documentText",
  "*.fileBytes"
];

export function createLogger(level = process.env.LOG_LEVEL ?? "info", destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      redact: {
        paths: REDACT_PATHS,
        censor: "[REDACTED]"
      },
      base: { service: "chat-with-doc-api" }
    },
    destination
  );
}

export const logger = createLogger();
