import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import multer from "multer";
import type { Pool } from "pg";
import { z } from "zod";
import type { AppEnv } from "../config/env.js";
import { withUserDb } from "../db/pool.js";
import { FileValidationError, validateUploadFile } from "../lib/file-validation.js";
import { asyncHandler } from "../lib/http.js";
import {
  createDocumentUpload,
  deleteUserDocumentCascade,
  DocumentQuotaError,
  findUserSimilarDocument,
  getUserDocumentActiveBlob,
  getUserDocumentById,
  getUserDocumentPageStatuses,
  listUserDocuments,
  replaceUserDocument,
  searchUserChunksFts
} from "../repositories/documents.js";
import { inspectAndExtractPdfTextLayers, PdfProcessingError } from "../services/pdf-extractor.js";

const UuidParamSchema = z.string().uuid();

const UploadFieldsSchema = z.object({
  mode: z.enum(["new", "replace"]).optional(),
  replaceDocumentId: z.string().uuid().optional()
});

function createUploadMiddleware(maxFileSizeBytes: number): RequestHandler {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxFileSizeBytes,
      files: 1
    }
  }).single("file");

  return (req: Request, res: Response, next: NextFunction) => {
    upload(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          res.status(413).json({
            error: `File exceeds maximum allowed size of ${maxFileSizeBytes} bytes`
          });
          return;
        }
        res.status(400).json({ error: err.message });
        return;
      }
      if (err) {
        next(err);
        return;
      }
      next();
    });
  };
}

export function createDocumentsRouter(
  pool: Pool,
  env: AppEnv,
  requireAuth: RequestHandler
): Router {
  const router = Router();
  const uploadMiddleware = createUploadMiddleware(env.MAX_FILE_SIZE_BYTES);
  router.use(requireAuth);

  router.get(
    "/",
    asyncHandler(async (req, res) => {
      const auth = req.auth!;
      const documents = await withUserDb(pool, auth.userId, (client) =>
        listUserDocuments(client, auth.userId)
      );
      res.status(200).json({ documents });
    })
  );

  router.get(
    "/search",
    asyncHandler(async (req, res) => {
      const auth = req.auth!;
      const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
      if (!q) {
        res.status(400).json({ error: "Search query parameter 'q' is required" });
        return;
      }

      const results = await withUserDb(pool, auth.userId, (client) =>
        searchUserChunksFts(client, auth.userId, q)
      );
      res.status(200).json({ results });
    })
  );

  router.post(
    "/",
    uploadMiddleware,
    asyncHandler(async (req, res) => {
      const auth = req.auth!;
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: "No file uploaded" });
        return;
      }

      const fieldsParsed = UploadFieldsSchema.safeParse(req.body ?? {});
      if (!fieldsParsed.success) {
        res.status(400).json({ error: "Invalid upload options" });
        return;
      }

      let validated;
      try {
        validated = validateUploadFile({
          originalname: file.originalname,
          buffer: file.buffer,
          maxFileSizeBytes: env.MAX_FILE_SIZE_BYTES
        });
      } catch (err) {
        if (err instanceof FileValidationError) {
          res.status(err.statusCode).json({ error: err.message });
          return;
        }
        throw err;
      }

      // Reject readable PDFs over MAX_PDF_PAGES immediately; corrupt/encrypted PDFs proceed to failed worker state
      if (validated.mimeType === "application/pdf") {
        try {
          await inspectAndExtractPdfTextLayers(validated.buffer, env.MAX_PDF_PAGES);
        } catch (err) {
          if (err instanceof PdfProcessingError && err.code === "page_limit_exceeded") {
            res.status(413).json({ error: err.message });
            return;
          }
        }
      }

      const sha256 = crypto.createHash("sha256").update(validated.buffer).digest("hex");
      const { mode, replaceDocumentId } = fieldsParsed.data;

      try {
        const outcome = await withUserDb(pool, auth.userId, async (client) => {
          if (replaceDocumentId) {
            const replaced = await replaceUserDocument(client, {
              ownerId: auth.userId,
              documentId: replaceDocumentId,
              filename: validated.filename,
              mimeType: validated.mimeType,
              buffer: validated.buffer,
              sha256
            });
            if (!replaced) {
              return { kind: "not_found" as const };
            }
            return { kind: "ok" as const, document: replaced };
          }

          if (mode !== "new") {
            const similar = await findUserSimilarDocument(client, auth.userId, validated.filename);
            if (similar) {
              return { kind: "conflict" as const, match: similar };
            }
          }

          const created = await createDocumentUpload(client, {
            ownerId: auth.userId,
            filename: validated.filename,
            mimeType: validated.mimeType,
            buffer: validated.buffer,
            sha256,
            maxDocsPerUser: env.MAX_DOCS_PER_USER
          });
          return { kind: "ok" as const, document: created };
        });

        if (outcome.kind === "not_found") {
          res.status(404).json({ error: "Document to replace was not found" });
          return;
        }
        if (outcome.kind === "conflict") {
          res.status(409).json({
            code: "SIMILAR_DOCUMENT_EXISTS",
            prompt: "Is this a new version?",
            match: outcome.match
          });
          return;
        }

        res.status(202).json({ document: outcome.document });
      } catch (err) {
        if (err instanceof DocumentQuotaError) {
          res.status(429).json({ error: err.message });
          return;
        }
        throw err;
      }
    })
  );

  router.post(
    "/:id/replace",
    uploadMiddleware,
    asyncHandler(async (req, res) => {
      const auth = req.auth!;
      const idCheck = UuidParamSchema.safeParse(req.params.id);
      if (!idCheck.success) {
        res.status(400).json({ error: "Invalid document ID" });
        return;
      }

      // Check ownership before buffering/validating error details or if no file was sent
      const existing = await withUserDb(pool, auth.userId, (client) =>
        getUserDocumentById(client, auth.userId, idCheck.data)
      );
      if (!existing) {
        res.status(404).json({ error: "Document not found" });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: "No replacement file uploaded" });
        return;
      }

      let validated;
      try {
        validated = validateUploadFile({
          originalname: file.originalname,
          buffer: file.buffer,
          maxFileSizeBytes: env.MAX_FILE_SIZE_BYTES
        });
      } catch (err) {
        if (err instanceof FileValidationError) {
          res.status(err.statusCode).json({ error: err.message });
          return;
        }
        throw err;
      }

      if (validated.mimeType === "application/pdf") {
        try {
          await inspectAndExtractPdfTextLayers(validated.buffer, env.MAX_PDF_PAGES);
        } catch (err) {
          if (err instanceof PdfProcessingError && err.code === "page_limit_exceeded") {
            res.status(413).json({ error: err.message });
            return;
          }
        }
      }

      const sha256 = crypto.createHash("sha256").update(validated.buffer).digest("hex");
      const replaced = await withUserDb(pool, auth.userId, (client) =>
        replaceUserDocument(client, {
          ownerId: auth.userId,
          documentId: idCheck.data,
          filename: validated.filename,
          mimeType: validated.mimeType,
          buffer: validated.buffer,
          sha256
        })
      );

      if (!replaced) {
        res.status(404).json({ error: "Document not found" });
        return;
      }

      res.status(202).json({ document: replaced });
    })
  );

  router.get(
    "/:id",
    asyncHandler(async (req, res) => {
      const auth = req.auth!;
      const idCheck = UuidParamSchema.safeParse(req.params.id);
      if (!idCheck.success) {
        res.status(400).json({ error: "Invalid document ID" });
        return;
      }

      const detail = await withUserDb(pool, auth.userId, async (client) => {
        const document = await getUserDocumentById(client, auth.userId, idCheck.data);
        if (!document) {
          return null;
        }
        const pages = await getUserDocumentPageStatuses(client, auth.userId, idCheck.data);
        return { document, pages };
      });

      if (!detail) {
        res.status(404).json({ error: "Document not found" });
        return;
      }

      res.status(200).json(detail);
    })
  );

  router.get(
    "/:id/file",
    asyncHandler(async (req, res) => {
      const auth = req.auth!;
      const idCheck = UuidParamSchema.safeParse(req.params.id);
      if (!idCheck.success) {
        res.status(400).json({ error: "Invalid document ID" });
        return;
      }

      const blob = await withUserDb(pool, auth.userId, (client) =>
        getUserDocumentActiveBlob(client, auth.userId, idCheck.data)
      );
      if (!blob) {
        res.status(404).json({ error: "Document not found" });
        return;
      }

      const safeName = blob.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
      const servedType =
        blob.mimeType === "application/pdf" ? "application/pdf" : "text/plain; charset=utf-8";
      res.setHeader("Content-Type", servedType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Disposition", `inline; filename="${safeName}"`);

      const rangeHeader = req.get("range");
      if (rangeHeader && rangeHeader.startsWith("bytes=")) {
        const [startStr, endStr] = rangeHeader.replace("bytes=", "").split("-");
        const total = blob.content.length;
        const start = startStr ? Number.parseInt(startStr, 10) : 0;
        const end = endStr ? Math.min(Number.parseInt(endStr, 10), total - 1) : total - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start < 0) {
          res.status(416).setHeader("Content-Range", `bytes */${total}`).end();
          return;
        }
        const chunk = blob.content.subarray(start, end + 1);
        res
          .status(206)
          .setHeader("Content-Range", `bytes ${start}-${end}/${total}`)
          .setHeader("Content-Length", String(chunk.length))
          .send(chunk);
        return;
      }

      res.setHeader("Content-Length", String(blob.content.length));
      res.status(200).send(blob.content);
    })
  );

  router.delete(
    "/:id",
    asyncHandler(async (req, res) => {
      const auth = req.auth!;
      const idCheck = UuidParamSchema.safeParse(req.params.id);
      if (!idCheck.success) {
        res.status(400).json({ error: "Invalid document ID" });
        return;
      }

      const deleted = await withUserDb(pool, auth.userId, (client) =>
        deleteUserDocumentCascade(client, auth.userId, idCheck.data)
      );
      if (!deleted) {
        res.status(404).json({ error: "Document not found" });
        return;
      }

      res.status(204).send();
    })
  );

  return router;
}
