import { Router } from "express";
import { z } from "zod";
import type { AuthMiddleware } from "../../middleware/auth.js";
import { AppError, asyncHandler } from "../../middleware/errorHandler.js";
import type { DrsService } from "./drs.service.js";

const drsReviewSchema = z.object({
  claimId: z.string().uuid("Valid claimId UUID is required"),
});

export function createDrsRouter(
  drsService: DrsService,
  authMiddleware: AuthMiddleware
): Router {
  const router = Router();

  router.get(
    "/:id/drs/status",
    authMiddleware.requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.user) {
        throw new AppError(401, "Authentication required");
      }
      const status = await drsService.getStatus(req.user.id, req.params.id);
      res.status(200).json(status);
    })
  );

  router.post(
    "/:id/drs",
    authMiddleware.requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.user) {
        throw new AppError(401, "Authentication required");
      }
      const { claimId } = drsReviewSchema.parse(req.body);
      const result = await drsService.reviewClaim(req.user.id, req.params.id, claimId);
      res.status(200).json(result);
    })
  );

  router.post(
    "/:id/drs/demo-wrong",
    authMiddleware.requireAuth,
    authMiddleware.requireAdmin,
    asyncHandler(async (req, res) => {
      const claim = await drsService.createDemoWrongClaim(req.params.id);
      res.status(201).json(claim);
    })
  );

  return router;
}
