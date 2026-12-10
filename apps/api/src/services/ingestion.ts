import type { Pool } from "pg";
import {
  chunkMarkdownPages,
  crossCheckPageNumbers,
  type PageVerificationStatus
} from "@chat-with-doc/shared";
import type { AppEnv } from "../config/env.js";
import { withUserDb } from "../db/pool.js";
import { logger } from "../lib/logger.js";
import type { ModelProvider } from "../providers/model-provider.js";
import {
  inspectAndExtractPdfTextLayers,
  PdfProcessingError,
  slicePdfPages
} from "./pdf-extractor.js";

export interface ClaimedIngestionJob {
  job_id: string;
  owner_id: string;
  document_id: string;
  version_id: string;
  attempts: number;
  max_attempts: number;
}

export interface IngestionHooks {
  beforePublish?: () => Promise<void>;
}

export interface IngestionOutcome {
  status: "completed" | "aborted" | "requeued" | "failed";
  pageCount?: number;
  chunkCount?: number;
}

interface LoadedJobPayload {
  mimeType: string;
  versionStatus: string;
  content: Buffer;
}

interface ProcessedPage {
  pageNumber: number;
  markdownText: string;
  textLayerText: string;
  verificationStatus: PageVerificationStatus;
  mismatchDetails: {
    missingInTextLayer: string[];
    missingInMarkdown: string[];
  } | null;
}

function toVectorLiteral(vec: readonly number[]): string {
  return `[${vec.join(",")}]`;
}

function sanitizeErrorMessage(err: unknown): string {
  if (err instanceof PdfProcessingError) {
    return err.message;
  }
  if (err instanceof Error) {
    // Keep only safe operational error names/short messages without document text
    if (/timeout|rate|429|503|empty transcription|missing transcription/i.test(err.message)) {
      return "Model provider failed during document transcription";
    }
  }
  return "Document processing failed";
}

export async function processIngestionJob(
  pool: Pool,
  provider: ModelProvider,
  env: AppEnv,
  job: ClaimedIngestionJob,
  hooks?: IngestionHooks
): Promise<IngestionOutcome> {
  const payload = await withUserDb<LoadedJobPayload | null>(pool, job.owner_id, async (client) => {
    const res = await client.query<{
      mime_type: string;
      status: string;
      content: Buffer;
    }>(
      `SELECT d.mime_type, v.status, b.content
       FROM document_versions v
       JOIN documents d ON d.id = v.document_id AND d.owner_id = $1
       JOIN document_blobs b ON b.version_id = v.id AND b.owner_id = $1
       WHERE v.owner_id = $1 AND v.id = $2
       FOR UPDATE OF v`,
      [job.owner_id, job.version_id]
    );
    const row = res.rows[0];
    if (!row || row.status === "superseded" || row.status === "ready") {
      return null;
    }

    await client.query(
      `UPDATE document_versions
       SET status = 'processing'
       WHERE owner_id = $1 AND id = $2 AND status = 'queued'`,
      [job.owner_id, job.version_id]
    );

    return {
      mimeType: row.mime_type,
      versionStatus: row.status,
      content: row.content
    };
  });

  if (!payload) {
    logger.info({ jobId: job.job_id, versionId: job.version_id }, "Skipping aborted/superseded job");
    return { status: "aborted" };
  }

  try {
    let processedPages: ProcessedPage[] = [];

    if (payload.mimeType === "text/plain" || payload.mimeType === "text/markdown") {
      const text = payload.content.toString("utf8");
      processedPages = [
        {
          pageNumber: 1,
          markdownText: text,
          textLayerText: text,
          verificationStatus: "verified",
          mismatchDetails: null
        }
      ];
    } else if (payload.mimeType === "application/pdf") {
      const inspected = await inspectAndExtractPdfTextLayers(payload.content, env.MAX_PDF_PAGES);
      const batchSize = env.PDF_TRANSCRIBE_BATCH_PAGES;

      for (let idx = 0; idx < inspected.pages.length; idx += batchSize) {
        const batchPages = inspected.pages.slice(idx, idx + batchSize);
        const batchPageNumbers = batchPages.map((p) => p.pageNumber);
        const slicedPdf = await slicePdfPages(payload.content, batchPageNumbers);
        const transcribed = await provider.transcribePdfBatch({
          pdfBytes: slicedPdf,
          pageNumbers: batchPageNumbers
        });

        for (let b = 0; b < batchPages.length; b += 1) {
          const layerPage = batchPages[b]!;
          const mdPage = transcribed.find((p) => p.pageNumber === layerPage.pageNumber);
          if (!mdPage) {
            throw new Error(`Missing transcription for page ${layerPage.pageNumber}`);
          }
          const check = crossCheckPageNumbers(mdPage.markdown, layerPage.textLayerText);
          processedPages.push({
            pageNumber: layerPage.pageNumber,
            markdownText: mdPage.markdown,
            textLayerText: layerPage.textLayerText,
            verificationStatus: check.status,
            mismatchDetails:
              check.status === "number_mismatch"
                ? {
                    missingInTextLayer: check.missingInTextLayer,
                    missingInMarkdown: check.missingInMarkdown
                  }
                : null
          });
        }
      }
    } else {
      throw new Error(`Unsupported MIME type: ${payload.mimeType}`);
    }

    const structuredChunks = chunkMarkdownPages(
      processedPages.map((p) => ({
        pageNumber: p.pageNumber,
        markdownText: p.markdownText,
        pageVerified: p.verificationStatus === "verified"
      }))
    );

    const embeddings =
      structuredChunks.length > 0
        ? await provider.embedBatch(structuredChunks.map((c) => c.content))
        : [];

    if (embeddings.length !== structuredChunks.length) {
      throw new Error("Embedding count mismatch");
    }

    if (hooks?.beforePublish) {
      await hooks.beforePublish();
    }

    const published = await withUserDb(pool, job.owner_id, async (client) => {
      // Serialization guard: ensure version still exists and was neither deleted nor superseded
      const versionLock = await client.query<{ status: string }>(
        `SELECT status
         FROM document_versions
         WHERE owner_id = $1 AND id = $2
         FOR UPDATE`,
        [job.owner_id, job.version_id]
      );
      const lockedVersion = versionLock.rows[0];
      if (!lockedVersion || lockedVersion.status === "superseded") {
        return false;
      }

      const jobLock = await client.query<{ status: string }>(
        `SELECT status
         FROM ingestion_jobs
         WHERE owner_id = $1 AND id = $2
         FOR UPDATE`,
        [job.owner_id, job.job_id]
      );
      if (jobLock.rows[0]?.status === "cancelled") {
        return false;
      }

      for (const page of processedPages) {
        await client.query(
          `INSERT INTO document_pages
             (owner_id, document_id, version_id, page_number, markdown_text, text_layer_text, verification_status, mismatch_details)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            job.owner_id,
            job.document_id,
            job.version_id,
            page.pageNumber,
            page.markdownText,
            page.textLayerText,
            page.verificationStatus,
            page.mismatchDetails ? JSON.stringify(page.mismatchDetails) : null
          ]
        );
      }

      for (let i = 0; i < structuredChunks.length; i += 1) {
        const chunk = structuredChunks[i]!;
        const vec = embeddings[i]!;
        await client.query(
          `INSERT INTO chunks
             (owner_id, document_id, version_id, page_number, chunk_index, chunk_type, heading_path, content, page_verified, embedding)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::vector)`,
          [
            job.owner_id,
            job.document_id,
            job.version_id,
            chunk.pageNumber,
            chunk.chunkIndex,
            chunk.chunkType,
            chunk.headingPath,
            chunk.content,
            chunk.pageVerified,
            toVectorLiteral(vec)
          ]
        );
      }

      const hasUnverifiedPages = processedPages.some((p) => p.verificationStatus !== "verified");

      await client.query(
        `UPDATE document_versions
         SET
           status = 'ready',
           is_active = true,
           page_count = $3,
           has_unverified_pages = $4,
           error_message = NULL
         WHERE owner_id = $1 AND id = $2`,
        [job.owner_id, job.version_id, processedPages.length, hasUnverifiedPages]
      );

      await client.query(
        `UPDATE documents
         SET active_version_id = $3, updated_at = now()
         WHERE owner_id = $1 AND id = $2`,
        [job.owner_id, job.document_id, job.version_id]
      );

      await client.query(
        `UPDATE ingestion_jobs
         SET status = 'completed', lease_expires_at = NULL, last_error = NULL, updated_at = now()
         WHERE owner_id = $1 AND id = $2`,
        [job.owner_id, job.job_id]
      );

      return true;
    });

    if (!published) {
      logger.info(
        { jobId: job.job_id, versionId: job.version_id },
        "Discarded ingestion publish because document was deleted or superseded"
      );
      return { status: "aborted" };
    }

    logger.info(
      {
        jobId: job.job_id,
        versionId: job.version_id,
        pageCount: processedPages.length,
        chunkCount: structuredChunks.length
      },
      "Ingestion completed"
    );
    return {
      status: "completed",
      pageCount: processedPages.length,
      chunkCount: structuredChunks.length
    };
  } catch (err) {
    const safeMessage = sanitizeErrorMessage(err);
    const permanent = err instanceof PdfProcessingError;
    const shouldFail = permanent || job.attempts >= job.max_attempts;

    await withUserDb(pool, job.owner_id, async (client) => {
      const versionLock = await client.query<{ status: string }>(
        `SELECT status
         FROM document_versions
         WHERE owner_id = $1 AND id = $2
         FOR UPDATE`,
        [job.owner_id, job.version_id]
      );
      const locked = versionLock.rows[0];
      if (!locked || locked.status === "superseded") {
        return;
      }

      if (shouldFail) {
        await client.query(
          `UPDATE document_versions
           SET status = 'failed', is_active = false, error_message = $3
           WHERE owner_id = $1 AND id = $2`,
          [job.owner_id, job.version_id, safeMessage]
        );
        await client.query(
          `UPDATE ingestion_jobs
           SET status = 'failed', lease_expires_at = NULL, last_error = $3, updated_at = now()
           WHERE owner_id = $1 AND id = $2`,
          [job.owner_id, job.job_id, safeMessage]
        );
      } else {
        await client.query(
          `UPDATE document_versions
           SET status = 'queued'
           WHERE owner_id = $1 AND id = $2`,
          [job.owner_id, job.version_id]
        );
        await client.query(
          `UPDATE ingestion_jobs
           SET status = 'queued', lease_expires_at = NULL, last_error = $3, updated_at = now()
           WHERE owner_id = $1 AND id = $2`,
          [job.owner_id, job.job_id, safeMessage]
        );
      }
    });

    logger.warn(
      {
        jobId: job.job_id,
        versionId: job.version_id,
        shouldFail,
        errorCode: err instanceof PdfProcessingError ? err.code : "processing_error"
      },
      "Ingestion job error"
    );

    return { status: shouldFail ? "failed" : "requeued" };
  }
}
