import { Router } from "express";
import type { Pool } from "pg";
import type { AuthMiddleware } from "../../middleware/auth.js";
import { AppError, asyncHandler } from "../../middleware/errorHandler.js";
import { computeMatchSummary, type BallRecord } from "../scoring/scoring.js";
import type { MatchSimulator } from "../simulator/simulator.js";

interface MatchRow {
  id: string;
  status: string;
  cycle: number;
  next_seq: number;
  title: string;
  team_a: string;
  team_b: string;
  created_at: Date;
  updated_at: Date;
}

function parseSinceQuery(raw: unknown): number {
  if (raw === undefined || raw === "") {
    return 0;
  }
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    throw new AppError(400, "since must be a non-negative integer");
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new AppError(400, "since must be a non-negative integer");
  }
  return parsed;
}

export function createMatchesRouter(
  pool: Pool,
  authMiddleware: AuthMiddleware,
  simulator: MatchSimulator
): Router {
  const router = Router();

  router.get(
    "/",
    asyncHandler(async (_req, res) => {
      const { rows: matches } = await pool.query<MatchRow>(
        `SELECT id, status, cycle, next_seq, title, team_a, team_b, created_at, updated_at
         FROM matches
         ORDER BY created_at ASC`
      );

      const enriched = await Promise.all(
        matches.map(async (match) => {
          const { rows: cycleBalls } = await pool.query<BallRecord>(
            `SELECT match_id, seq, cycle, innings, over, ball_no, batter, bowler,
                    runs_bat, extras, extra_type, wicket, legal, commentary, created_at
             FROM balls
             WHERE match_id = $1 AND cycle = $2
             ORDER BY seq ASC`,
            [match.id, match.cycle]
          );
          const score = computeMatchSummary(cycleBalls, match.cycle, match.team_a, match.team_b);
          return { ...match, score };
        })
      );

      res.status(200).json({ matches: enriched });
    })
  );

  router.get(
    "/:id",
    asyncHandler(async (req, res) => {
      const { id } = req.params;
      const { rows } = await pool.query<MatchRow>(
        `SELECT id, status, cycle, next_seq, title, team_a, team_b, created_at, updated_at
         FROM matches
         WHERE id = $1`,
        [id]
      );
      const match = rows[0];
      if (!match) {
        throw new AppError(404, "Match not found");
      }

      const { rows: cycleBalls } = await pool.query<BallRecord>(
        `SELECT match_id, seq, cycle, innings, over, ball_no, batter, bowler,
                runs_bat, extras, extra_type, wicket, legal, commentary, created_at
         FROM balls
         WHERE match_id = $1 AND cycle = $2
         ORDER BY seq ASC`,
        [match.id, match.cycle]
      );

      const score = computeMatchSummary(cycleBalls, match.cycle, match.team_a, match.team_b);
      res.status(200).json({ match, score, updatedAt: new Date().toISOString() });
    })
  );

  router.get(
    "/:id/balls",
    asyncHandler(async (req, res) => {
      const { id } = req.params;
      const since = parseSinceQuery(req.query.since);

      const { rows: matchRows } = await pool.query<{ id: string }>(
        "SELECT id FROM matches WHERE id = $1",
        [id]
      );
      if (!matchRows[0]) {
        throw new AppError(404, "Match not found");
      }

      const { rows: balls } = await pool.query<BallRecord>(
        `SELECT match_id, seq, cycle, innings, over, ball_no, batter, bowler,
                runs_bat, extras, extra_type, wicket, legal, commentary, created_at
         FROM balls
         WHERE match_id = $1 AND seq > $2
         ORDER BY seq ASC`,
        [id, since]
      );

      res.status(200).json({ balls });
    })
  );

  router.post(
    "/:id/simulate",
    authMiddleware.requireAuth,
    authMiddleware.requireAdmin,
    asyncHandler(async (req, res) => {
      const { id } = req.params;
      try {
        const delivery = await simulator.bowlDelivery(id);
        res.status(200).json(delivery);
      } catch (err) {
        if (err instanceof Error && err.message === `MATCH_NOT_FOUND:${id}`) {
          throw new AppError(404, "Match not found");
        }
        throw err;
      }
    })
  );

  return router;
}
