import { Router, type RequestHandler } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { ChatAskRequestSchema } from "@chat-with-doc/shared";
import { withUserDb } from "../db/pool.js";
import { asyncHandler } from "../lib/http.js";
import { extractSafeErrorInfo } from "../lib/safe-error.js";
import type { ModelProvider } from "../providers/model-provider.js";
import {
  getConversationMessages,
  listUserConversations
} from "../repositories/chat.js";
import { answerUserQuestion, ConversationNotFoundError } from "../services/chat.js";

const UuidParamSchema = z.string().uuid();

export function createChatRouter(
  pool: Pool,
  requireAuth: RequestHandler,
  modelProvider?: ModelProvider
): Router {
  const router = Router();
  router.use(requireAuth);

  router.get(
    "/conversations",
    asyncHandler(async (req, res) => {
      const auth = req.auth!;
      const conversations = await withUserDb(pool, auth.userId, (client) =>
        listUserConversations(client, auth.userId)
      );
      res.status(200).json({ conversations });
    })
  );

  router.get(
    "/conversations/:id/messages",
    asyncHandler(async (req, res) => {
      const auth = req.auth!;
      const idCheck = UuidParamSchema.safeParse(req.params.id);
      if (!idCheck.success) {
        res.status(400).json({ error: "Invalid conversation ID" });
        return;
      }

      const messages = await withUserDb(pool, auth.userId, (client) =>
        getConversationMessages(client, auth.userId, idCheck.data)
      );
      if (!messages) {
        res.status(404).json({ error: "Conversation not found" });
        return;
      }

      res.status(200).json({ messages });
    })
  );

  router.post(
    "/ask",
    asyncHandler(async (req, res) => {
      if (!modelProvider) {
        res.status(503).json({ error: "AI model provider is not configured (missing GEMINI_API_KEY)" });
        return;
      }

      const auth = req.auth!;
      const parsed = ChatAskRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? "Invalid question payload"
        });
        return;
      }

      try {
        const result = await answerUserQuestion(pool, modelProvider, {
          ownerId: auth.userId,
          conversationId: parsed.data.conversationId,
          question: parsed.data.question
        });
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof ConversationNotFoundError) {
          res.status(404).json({ error: "Conversation not found" });
          return;
        }
        const safe = extractSafeErrorInfo(err);
        if (safe.providerStatus === 429 || safe.providerStatus === 503) {
          res.status(503).json({ error: safe.userMessage });
          return;
        }
        throw err;
      }
    })
  );

  return router;
}
