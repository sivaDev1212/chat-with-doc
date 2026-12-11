import { z } from "zod";

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z
    .string()
    .min(1)
    .default("postgres://app_user:change_me_app_user_pw@localhost:5432/chat_with_doc"),
  MIGRATOR_DATABASE_URL: z.string().optional(),
  APP_USER_PASSWORD: z.string().min(1).default("change_me_app_user_pw"),
  ALLOWED_ORIGINS: z.string().default("http://localhost:3000"),
  COOKIE_SECURE: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(168),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  GEMINI_API_KEY: z.string().default(""),
  GEMINI_TRANSCRIBE_MODEL: z.string().default("gemini-2.5-flash"),
  GEMINI_ANSWER_MODEL: z.string().default("gemini-2.5-flash"),
  GEMINI_VERIFY_MODEL: z.string().default("gemini-2.5-flash"),
  GEMINI_EMBED_MODEL: z.string().default("gemini-embedding-001"),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(768),
  PDF_TRANSCRIBE_BATCH_PAGES: z.coerce.number().int().min(1).max(10).default(4),
  MAX_FILE_SIZE_BYTES: z.coerce.number().int().positive().default(15 * 1024 * 1024),
  MAX_PDF_PAGES: z.coerce.number().int().positive().default(50),
  MAX_DOCS_PER_USER: z.coerce.number().int().positive().default(20)
});

export type AppEnv = z.infer<typeof EnvSchema>;

export function loadEnv(raw: NodeJS.ProcessEnv = process.env): AppEnv {
  return EnvSchema.parse(raw);
}
