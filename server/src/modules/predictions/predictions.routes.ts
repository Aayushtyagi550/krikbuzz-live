import { Router } from "express";
import type { AuthMiddleware } from "../../middleware/auth.js";
import { AppError, asyncHandler } from "../../middleware/errorHandler.js";
import { createPredictionSchema } from "./predictions.schema.js";
import type { PredictionsService } from "./predictions.service.js";

export function createPredictionsRouter(
  predictionsService: PredictionsService,
  authMiddleware: AuthMiddleware
): Router {
  const router = Router();

  router.post(
    "/:id/predictions",
    authMiddleware.requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.user) {
        throw new AppError(401, "Authentication required");
      }
      const input = createPredictionSchema.parse(req.body);
      const prediction = await predictionsService.createPrediction(
        req.user.id,
        req.params.id,
        input
      );
      res.status(201).json({ prediction });
    })
  );

  router.get(
    "/:id/predictions/me",
    authMiddleware.requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.user) {
        throw new AppError(401, "Authentication required");
      }
      const predictions = await predictionsService.getUserPredictions(
        req.user.id,
        req.params.id
      );
      res.status(200).json({ predictions });
    })
  );

  router.get(
    "/:id/leaderboard",
    asyncHandler(async (req, res) => {
      const leaderboard = await predictionsService.getLeaderboard(req.params.id);
      res.status(200).json({ leaderboard });
    })
  );

  return router;
}
