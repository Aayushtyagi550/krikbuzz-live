import { Router } from "express";
import type { Pool } from "pg";
import type { AuthMiddleware } from "../../middleware/auth.js";
import { AppError, asyncHandler } from "../../middleware/errorHandler.js";

export function createMatchesRouter(
  pool: Pool,
  authMiddleware: AuthMiddleware
): Router {
  const router = Router();

  router.post(
    "/:id/simulate",
    authMiddleware.requireAuth,
    authMiddleware.requireAdmin,
    asyncHandler(async (req, res) => {
      const { id } = req.params;
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM matches WHERE id = $1",
        [id]
      );
      if (!rows[0]) {
        throw new AppError(404, "Match not found");
      }

      // Phase 1 check establishes admin-only access; Phase 2 attaches the live ball simulator here.
      res.status(200).json({
        ok: true,
        matchId: rows[0].id,
        message: "Simulator will bowl deliveries in Phase 2",
      });
    })
  );

  return router;
}
