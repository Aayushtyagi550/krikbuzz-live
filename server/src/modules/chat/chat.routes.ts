import { Router } from "express";
import type { AuthMiddleware } from "../../middleware/auth.js";
import { AppError, asyncHandler } from "../../middleware/errorHandler.js";
import { createChatSchema } from "./chat.schema.js";
import type { ChatService } from "./chat.service.js";

export function createChatRouter(
  chatService: ChatService,
  authMiddleware: AuthMiddleware
): Router {
  const router = Router();

  router.get(
    "/:id/chat",
    asyncHandler(async (req, res) => {
      const messages = await chatService.listRecentMessages(req.params.id);
      res.status(200).json({ messages });
    })
  );

  router.post(
    "/:id/chat",
    authMiddleware.requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.user) {
        throw new AppError(401, "Authentication required");
      }
      const input = createChatSchema.parse(req.body);
      const message = await chatService.postMessage(
        req.params.id,
        { id: req.user.id, name: req.user.name },
        input.text
      );
      res.status(201).json({ message });
    })
  );

  return router;
}
