import { Router, type RequestHandler } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { withUserDb } from "../db/pool.js";
import { asyncHandler } from "../lib/http.js";
import {
  deleteUserDocumentCascade,
  getUserDocumentActiveBlob,
  getUserDocumentById,
  listUserDocuments,
  searchUserChunksFts
} from "../repositories/documents.js";

const UuidParamSchema = z.string().uuid();

export function createDocumentsRouter(pool: Pool, requireAuth: RequestHandler): Router {
  const router = Router();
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

  router.get(
    "/:id",
    asyncHandler(async (req, res) => {
      const auth = req.auth!;
      const idCheck = UuidParamSchema.safeParse(req.params.id);
      if (!idCheck.success) {
        res.status(400).json({ error: "Invalid document ID" });
        return;
      }

      const document = await withUserDb(pool, auth.userId, (client) =>
        getUserDocumentById(client, auth.userId, idCheck.data)
      );
      if (!document) {
        res.status(404).json({ error: "Document not found" });
        return;
      }

      res.status(200).json({ document });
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
      res.setHeader("Content-Type", blob.mimeType);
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

  router.post(
    "/:id/replace",
    asyncHandler(async (req, res) => {
      const auth = req.auth!;
      const idCheck = UuidParamSchema.safeParse(req.params.id);
      if (!idCheck.success) {
        res.status(400).json({ error: "Invalid document ID" });
        return;
      }

      const existing = await withUserDb(pool, auth.userId, (client) =>
        getUserDocumentById(client, auth.userId, idCheck.data)
      );
      if (!existing) {
        res.status(404).json({ error: "Document not found" });
        return;
      }

      res.status(501).json({ error: "Document version replacement upload is implemented in Phase 2" });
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
