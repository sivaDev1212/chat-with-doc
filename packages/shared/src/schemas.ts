import { z } from "zod";

export const DEFAULT_MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024;
export const DEFAULT_MAX_PDF_PAGES = 50;
export const DEFAULT_MAX_DOCS_PER_USER = 20;

export const EmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email("Please enter a valid email address")
  .max(254);

export const PasswordSchema = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(128, "Password must be at most 128 characters");

export const SignupRequestSchema = z.object({
  email: EmailSchema,
  password: PasswordSchema
});

export const LoginRequestSchema = z.object({
  email: EmailSchema,
  password: z.string().min(1, "Password is required").max(128)
});

export const UserDtoSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  createdAt: z.string()
});

export const VersionStatusSchema = z.enum([
  "queued",
  "processing",
  "ready",
  "failed",
  "superseded"
]);

export const PageVerificationStatusSchema = z.enum([
  "verified",
  "number_mismatch",
  "scanned_unverified"
]);

export const DocumentSummarySchema = z.object({
  id: z.string().uuid(),
  filename: z.string(),
  mimeType: z.string(),
  activeVersionId: z.string().uuid().nullable(),
  latestVersionNumber: z.number().int().positive(),
  status: VersionStatusSchema,
  pageCount: z.number().int().nullable(),
  sizeBytes: z.number().int().nonnegative(),
  hasUnverifiedPages: z.boolean(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
});

export const DocumentPageStatusSchema = z.object({
  pageNumber: z.number().int().positive(),
  verificationStatus: PageVerificationStatusSchema,
  mismatchDetails: z
    .object({
      missingInTextLayer: z.array(z.string()),
      missingInMarkdown: z.array(z.string())
    })
    .nullable()
});

export const UploadConflictResponseSchema = z.object({
  code: z.literal("SIMILAR_DOCUMENT_EXISTS"),
  prompt: z.string(),
  match: z.object({
    id: z.string().uuid(),
    filename: z.string()
  })
});

export type SignupRequest = z.infer<typeof SignupRequestSchema>;
export type LoginRequest = z.infer<typeof LoginRequestSchema>;
export type UserDto = z.infer<typeof UserDtoSchema>;
export type VersionStatus = z.infer<typeof VersionStatusSchema>;
export type PageVerificationStatus = z.infer<typeof PageVerificationStatusSchema>;
export type DocumentSummary = z.infer<typeof DocumentSummarySchema>;
export type DocumentPageStatus = z.infer<typeof DocumentPageStatusSchema>;
export type UploadConflictResponse = z.infer<typeof UploadConflictResponseSchema>;
