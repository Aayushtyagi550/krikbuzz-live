import type { Pool } from "pg";
import { AppError } from "../../middleware/errorHandler.js";
import { computeMatchSummary, type BallRecord } from "../scoring/scoring.js";
import type { SimulatedDelivery } from "../simulator/simulator.js";
import type { CreatePredictionInput, PredictionBucket } from "./predictions.schema.js";

export interface PredictionRecord {
  id: string;
  user_id: string;
  match_id: string;
  cycle: number;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  points: number | null;
  status: "pending" | "scored" | "void";
  created_at: Date;
}

export interface LeaderboardEntry {
  rank: number;
  user_id: string;
  name: string;
  points: number;
  exact_hits: number;
  predictions_scored: number;
  predictions_void: number;
}

const BUCKET_INDEX: Record<PredictionBucket, number> = {
  "0-5": 0,
  "6-10": 1,
  "11+": 2,
};

export function runsToBucket(runs: number): PredictionBucket {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

export function scorePrediction(predicted: PredictionBucket, actualRuns: number): number {
  const actual = runsToBucket(actualRuns);
  const diff = Math.abs(BUCKET_INDEX[predicted] - BUCKET_INDEX[actual]);
  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

export class PredictionsService {
  constructor(private readonly pool: Pool) {}

  async createPrediction(
    userId: string,
    matchId: string,
    input: CreatePredictionInput
  ): Promise<PredictionRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      const matchRes = await client.query<{
        id: string;
        cycle: number;
        team_a: string;
        team_b: string;
      }>("SELECT id, cycle, team_a, team_b FROM matches WHERE id = $1 FOR UPDATE", [matchId]);
      const match = matchRes.rows[0];
      if (!match) {
        throw new AppError(404, "Match not found");
      }

      const { rows: cycleBalls } = await client.query<BallRecord>(
        `SELECT match_id, seq, cycle, innings, over, ball_no, batter, bowler,
                runs_bat, extras, extra_type, wicket, legal, commentary, created_at
         FROM balls
         WHERE match_id = $1 AND cycle = $2
         ORDER BY seq ASC`,
        [matchId, match.cycle]
      );

      const summary = computeMatchSummary(cycleBalls, match.cycle, match.team_a, match.team_b);
      if (summary.status === "completed") {
        throw new AppError(409, "Match cycle has ended; wait for the next match to predict");
      }

      if (input.innings === 1 && summary.innings1.isComplete) {
        throw new AppError(409, "Innings 1 has already ended");
      }

      // Lock an over as soon as its first delivery (including wides/no-balls) is bowled.
      const overStarted = cycleBalls.some(
        (b) => b.innings === input.innings && b.over === input.over
      );
      if (overStarted) {
        throw new AppError(409, `Innings ${input.innings} over ${input.over} is already locked`);
      }

      const insertRes = await client.query<PredictionRecord>(
        `INSERT INTO predictions (user_id, match_id, cycle, innings, over, bucket, points, status)
         VALUES ($1, $2, $3, $4, $5, $6, NULL, 'pending')
         RETURNING id, user_id, match_id, cycle, innings, over, bucket, points, status, created_at`,
        [userId, matchId, match.cycle, input.innings, input.over, input.bucket]
      );

      await client.query("COMMIT");
      return insertRes.rows[0];
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (err instanceof AppError) {
        throw err;
      }
      const pgCode = (err as { code?: string }).code;
      if (pgCode === "23505") {
        throw new AppError(409, "You already predicted this over");
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async getUserPredictions(userId: string, matchId: string): Promise<PredictionRecord[]> {
    const matchRes = await this.pool.query<{ id: string; cycle: number }>(
      "SELECT id, cycle FROM matches WHERE id = $1",
      [matchId]
    );
    const match = matchRes.rows[0];
    if (!match) {
      throw new AppError(404, "Match not found");
    }

    const { rows } = await this.pool.query<PredictionRecord>(
      `SELECT id, user_id, match_id, cycle, innings, over, bucket, points, status, created_at
       FROM predictions
       WHERE user_id = $1 AND match_id = $2 AND cycle = $3
       ORDER BY innings ASC, over ASC`,
      [userId, matchId, match.cycle]
    );
    return rows;
  }

  async getLeaderboard(matchId: string): Promise<LeaderboardEntry[]> {
    const matchRes = await this.pool.query<{ id: string }>(
      "SELECT id FROM matches WHERE id = $1",
      [matchId]
    );
    if (!matchRes.rows[0]) {
      throw new AppError(404, "Match not found");
    }

    const { rows } = await this.pool.query<{
      user_id: string;
      name: string;
      points: string;
      exact_hits: string;
      predictions_scored: string;
      predictions_void: string;
    }>(
      `SELECT
         u.id AS user_id,
         u.name,
         COALESCE(SUM(CASE WHEN p.status = 'scored' THEN p.points ELSE 0 END), 0)::text AS points,
         COUNT(*) FILTER (WHERE p.status = 'scored' AND p.points = 10)::text AS exact_hits,
         COUNT(*) FILTER (WHERE p.status = 'scored')::text AS predictions_scored,
         COUNT(*) FILTER (WHERE p.status = 'void')::text AS predictions_void
       FROM predictions p
       INNER JOIN users u ON u.id = p.user_id
       WHERE p.match_id = $1
       GROUP BY u.id, u.name
       ORDER BY
         COALESCE(SUM(CASE WHEN p.status = 'scored' THEN p.points ELSE 0 END), 0) DESC,
         COUNT(*) FILTER (WHERE p.status = 'scored' AND p.points = 10) DESC,
         u.name ASC`,
      [matchId]
    );

    return rows.map((row, index) => ({
      rank: index + 1,
      user_id: row.user_id,
      name: row.name,
      points: Number(row.points),
      exact_hits: Number(row.exact_hits),
      predictions_scored: Number(row.predictions_scored),
      predictions_void: Number(row.predictions_void),
    }));
  }

  async settleAfterDelivery(delivery: SimulatedDelivery): Promise<void> {
    const { ball, score } = delivery;
    const matchId = ball.match_id;
    const cycle = ball.cycle;
    const innings = ball.innings;

    const { rows: pending } = await this.pool.query<PredictionRecord>(
      `SELECT id, user_id, match_id, cycle, innings, over, bucket, points, status, created_at
       FROM predictions
       WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND status = 'pending'`,
      [matchId, cycle, innings]
    );

    if (pending.length === 0) {
      return;
    }

    const { rows: inningsBalls } = await this.pool.query<BallRecord>(
      `SELECT match_id, seq, cycle, innings, over, ball_no, batter, bowler,
              runs_bat, extras, extra_type, wicket, legal, commentary
       FROM balls
       WHERE match_id = $1 AND cycle = $2 AND innings = $3
       ORDER BY seq ASC`,
      [matchId, cycle, innings]
    );

    const ballsByOver = new Map<number, BallRecord[]>();
    for (const b of inningsBalls) {
      const list = ballsByOver.get(b.over) ?? [];
      list.push(b);
      ballsByOver.set(b.over, list);
    }

    const inningsSummary = innings === 1 ? score.innings1 : score.innings2;
    const inningsComplete = inningsSummary?.isComplete ?? false;

    for (const pred of pending) {
      const overBalls = ballsByOver.get(pred.over) ?? [];
      const legalCount = overBalls.filter((b) => b.legal).length;

      if (legalCount >= 6 || (inningsComplete && overBalls.length > 0)) {
        const overRuns = overBalls.reduce((sum, b) => sum + b.runs_bat + b.extras, 0);
        const points = scorePrediction(pred.bucket, overRuns);
        await this.pool.query(
          `UPDATE predictions
           SET points = $2, status = 'scored'
           WHERE id = $1 AND status = 'pending'`,
          [pred.id, points]
        );
      } else if (inningsComplete && overBalls.length === 0) {
        await this.pool.query(
          `UPDATE predictions
           SET points = NULL, status = 'void'
           WHERE id = $1 AND status = 'pending'`,
          [pred.id]
        );
      }
    }
  }
}
