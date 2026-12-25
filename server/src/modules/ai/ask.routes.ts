import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../middleware/errorHandler.js";
import type { AskService } from "./ask.js";

const askSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1, "Question is required")
    .max(300, "Question must be at most 300 characters"),
});

export function createAskRouter(askService: AskService): Router {
  const router = Router();

  router.post(
    "/:id/ask",
    asyncHandler(async (req, res) => {
      const { question } = askSchema.parse(req.body);
      const result = await askService.answerQuestion(req.params.id, question);
      res.status(200).json(result);
    })
  );

  return router;
}
