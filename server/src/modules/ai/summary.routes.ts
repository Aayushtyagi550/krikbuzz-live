import { Router } from "express";
import { asyncHandler } from "../../middleware/errorHandler.js";
import type { SummaryService } from "./summary.js";

export function createSummaryRouter(summaryService: SummaryService): Router {
  const router = Router();

  router.get(
    "/:id/summary",
    asyncHandler(async (req, res) => {
      const summary = await summaryService.getMatchSummary(req.params.id);
      res.status(200).json(summary);
    })
  );

  return router;
}
