import { z } from "zod";

export const DEFAULT_MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024;
export const DEFAULT_MAX_PDF_PAGES = 50;
export const DEFAULT_MAX_DOCS_PER_USER = 20;
export const REFUSAL_MESSAGE = "I couldn't find this in your documents";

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

export const RawModelClaimSchema = z.object({
  text: z.string().min(1),
  chunkIds: z.array(z.string().uuid()).min(1),
  quote: z.string().min(1)
});

export const AnswerGenerationOutputSchema = z.object({
  claims: z.array(RawModelClaimSchema),
  insufficientEvidence: z.boolean().optional(),
  hasContradiction: z.boolean().optional()
});

export const ClaimVerificationVerdictSchema = z.object({
  claimIndex: z.number().int().nonnegative(),
  verdict: z.enum(["supported", "unsupported", "misleading"]),
  reason: z.string()
});

export const VerifiedCitationDtoSchema = z.object({
  documentId: z.string().uuid(),
  documentName: z.string(),
  versionId: z.string().uuid(),
  chunkId: z.string().uuid(),
  pageNumber: z.number().int().positive(),
  quote: z.string(),
  pageVerified: z.boolean()
});

export const VerifiedClaimDtoSchema = z.object({
  text: z.string(),
  citations: z.array(VerifiedCitationDtoSchema).min(1)
});

export const ClosestPassageDtoSchema = z.object({
  documentId: z.string().uuid(),
  documentName: z.string(),
  versionId: z.string().uuid(),
  chunkId: z.string().uuid(),
  pageNumber: z.number().int().positive(),
  excerpt: z.string(),
  pageVerified: z.boolean()
});

export const ChatMessageDtoSchema = z.object({
  id: z.string().uuid(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  claims: z.array(VerifiedClaimDtoSchema).nullable(),
  closestPassages: z.array(ClosestPassageDtoSchema).nullable(),
  refused: z.boolean(),
  isOutdated: z.boolean(),
  createdAt: z.string()
});

export const ConversationSummaryDtoSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
});

export const ChatAskRequestSchema = z.object({
  conversationId: z.string().uuid().optional(),
  question: z.string().trim().min(1, "Question is required").max(2000)
});

export type SignupRequest = z.infer<typeof SignupRequestSchema>;
export type LoginRequest = z.infer<typeof LoginRequestSchema>;
export type UserDto = z.infer<typeof UserDtoSchema>;
export type VersionStatus = z.infer<typeof VersionStatusSchema>;
export type PageVerificationStatus = z.infer<typeof PageVerificationStatusSchema>;
export type DocumentSummary = z.infer<typeof DocumentSummarySchema>;
export type DocumentPageStatus = z.infer<typeof DocumentPageStatusSchema>;
export type UploadConflictResponse = z.infer<typeof UploadConflictResponseSchema>;
export type RawModelClaim = z.infer<typeof RawModelClaimSchema>;
export type AnswerGenerationOutput = z.infer<typeof AnswerGenerationOutputSchema>;
export type ClaimVerificationVerdict = z.infer<typeof ClaimVerificationVerdictSchema>;
export type VerifiedCitationDto = z.infer<typeof VerifiedCitationDtoSchema>;
export type VerifiedClaimDto = z.infer<typeof VerifiedClaimDtoSchema>;
export type ClosestPassageDto = z.infer<typeof ClosestPassageDtoSchema>;
export type ChatMessageDto = z.infer<typeof ChatMessageDtoSchema>;
export type ConversationSummaryDto = z.infer<typeof ConversationSummaryDtoSchema>;
export type ChatAskRequest = z.infer<typeof ChatAskRequestSchema>;
