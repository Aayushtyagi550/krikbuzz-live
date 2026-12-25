import type { Pool } from "pg";
import { AppError } from "../../middleware/errorHandler.js";
import {
  ASK_QUERY_TYPES,
  evaluateClaimFromBalls,
  type AskQueryType,
} from "../ai/ask.js";
import { computeMatchSummary, type BallRecord } from "../scoring/scoring.js";

const MAX_REVIEWS_PER_INNINGS = 2;

interface ClaimRow {
  id: string;
  match_id: string;
  cycle: number;
  type: string;
  subject: string | null;
  value: string;
  ball_seqs: number[];
  is_demo_wrong: boolean;
}

export interface DrsStatus {
  cycle: number;
  innings: 1 | 2;
  reviewsUsed: number;
  reviewsRemaining: number;
  maxReviewsPerInnings: number;
}

export interface DrsReviewResult {
  reviewId: string;
  claimId: string;
  verdict: "upheld" | "overturned";
  originalValue: string;
  recomputedValue: string;
  recomputedAnswer: string;
  supportingBalls: BallRecord[];
  reviewsUsed: number;
  reviewsRemaining: number;
  maxReviewsPerInnings: number;
}

export interface DemoWrongClaimResult {
  answer: string;
  claimId: string;
  type: "score";
  subject: string | null;
  ball_seqs: number[];
  isDemoWrong: true;
}

function isAskQueryType(value: string): value is AskQueryType {
  return (ASK_QUERY_TYPES as readonly string[]).includes(value);
}

export class DrsService {
  constructor(private readonly pool: Pool) {}

  private async getCurrentMatchContext(matchId: string): Promise<{
    cycle: number;
    innings: 1 | 2;
    teamA: string;
    teamB: string;
    cycleBalls: BallRecord[];
  }> {
    const matchRes = await this.pool.query<{
      id: string;
      cycle: number;
      team_a: string;
      team_b: string;
    }>("SELECT id, cycle, team_a, team_b FROM matches WHERE id = $1", [matchId]);
    const match = matchRes.rows[0];
    if (!match) {
      throw new AppError(404, "Match not found");
    }

    const { rows: cycleBalls } = await this.pool.query<BallRecord>(
      `SELECT match_id, seq, cycle, innings, over, ball_no, batter, bowler,
              runs_bat, extras, extra_type, wicket, legal, commentary, created_at
       FROM balls
       WHERE match_id = $1 AND cycle = $2
       ORDER BY seq ASC`,
      [matchId, match.cycle]
    );

    const summary = computeMatchSummary(cycleBalls, match.cycle, match.team_a, match.team_b);
    return {
      cycle: match.cycle,
      innings: summary.currentInnings,
      teamA: match.team_a,
      teamB: match.team_b,
      cycleBalls,
    };
  }

  private async countUpheldReviews(
    userId: string,
    matchId: string,
    cycle: number,
    innings: 1 | 2
  ): Promise<number> {
    const { rows } = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM reviews r
       INNER JOIN claims c ON c.id = r.claim_id
       WHERE r.user_id = $1
         AND c.match_id = $2
         AND r.cycle = $3
         AND r.innings = $4
         AND r.verdict = 'upheld'`,
      [userId, matchId, cycle, innings]
    );
    return Number(rows[0].count);
  }

  async getStatus(userId: string, matchId: string): Promise<DrsStatus> {
    const context = await this.getCurrentMatchContext(matchId);
    const reviewsUsed = await this.countUpheldReviews(
      userId,
      matchId,
      context.cycle,
      context.innings
    );
    return {
      cycle: context.cycle,
      innings: context.innings,
      reviewsUsed,
      reviewsRemaining: Math.max(0, MAX_REVIEWS_PER_INNINGS - reviewsUsed),
      maxReviewsPerInnings: MAX_REVIEWS_PER_INNINGS,
    };
  }

  async reviewClaim(
    userId: string,
    matchId: string,
    claimId: string
  ): Promise<DrsReviewResult> {
    const context = await this.getCurrentMatchContext(matchId);

    const usedBefore = await this.countUpheldReviews(
      userId,
      matchId,
      context.cycle,
      context.innings
    );
    if (usedBefore >= MAX_REVIEWS_PER_INNINGS) {
      throw new AppError(409, "No DRS reviews remaining for this innings");
    }

    const claimRes = await this.pool.query<ClaimRow>(
      `SELECT id, match_id, cycle, type, subject, value, ball_seqs, is_demo_wrong
       FROM claims
       WHERE id = $1 AND match_id = $2`,
      [claimId, matchId]
    );
    const claim = claimRes.rows[0];
    if (!claim) {
      throw new AppError(404, "Claim not found");
    }
    if (!isAskQueryType(claim.type)) {
      throw new AppError(400, "Unsupported claim type");
    }

    const claimBallSeqs = Array.isArray(claim.ball_seqs) ? claim.ball_seqs : [];
    const maxClaimSeq = claimBallSeqs.length > 0 ? Math.max(...claimBallSeqs) : 0;

    // Recompute strictly using stored balls up to the latest seq the claim used.
    const { rows: ballsUpToClaim } = await this.pool.query<BallRecord>(
      `SELECT match_id, seq, cycle, innings, over, ball_no, batter, bowler,
              runs_bat, extras, extra_type, wicket, legal, commentary, created_at
       FROM balls
       WHERE match_id = $1 AND cycle = $2 AND seq <= $3
       ORDER BY seq ASC`,
      [matchId, claim.cycle, maxClaimSeq]
    );

    const recomputed = evaluateClaimFromBalls(
      ballsUpToClaim,
      claim.cycle,
      context.teamA,
      context.teamB,
      { type: claim.type, subject: claim.subject }
    );

    const verdict: "upheld" | "overturned" =
      recomputed.supported && recomputed.value === claim.value ? "upheld" : "overturned";

    const claimSeqSet = new Set(claimBallSeqs);
    const supportingBalls = ballsUpToClaim.filter((b) => claimSeqSet.has(b.seq));

    const insertRes = await this.pool.query<{ id: string }>(
      `INSERT INTO reviews (user_id, claim_id, cycle, innings, verdict)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [userId, claim.id, context.cycle, context.innings, verdict]
    );

    // An overturned verdict keeps the review; only upheld reviews consume the budget.
    const reviewsUsed = verdict === "upheld" ? usedBefore + 1 : usedBefore;

    return {
      reviewId: insertRes.rows[0].id,
      claimId: claim.id,
      verdict,
      originalValue: claim.value,
      recomputedValue: recomputed.value,
      recomputedAnswer: recomputed.answer,
      supportingBalls,
      reviewsUsed,
      reviewsRemaining: Math.max(0, MAX_REVIEWS_PER_INNINGS - reviewsUsed),
      maxReviewsPerInnings: MAX_REVIEWS_PER_INNINGS,
    };
  }

  async createDemoWrongClaim(matchId: string): Promise<DemoWrongClaimResult> {
    const context = await this.getCurrentMatchContext(matchId);
    if (context.cycleBalls.length === 0) {
      throw new AppError(409, "Bowl at least one delivery before creating a demo wrong claim");
    }

    const summary = computeMatchSummary(
      context.cycleBalls,
      context.cycle,
      context.teamA,
      context.teamB
    );
    const real = evaluateClaimFromBalls(
      context.cycleBalls,
      context.cycle,
      context.teamA,
      context.teamB,
      { type: "score", subject: null }
    );

    const wrongRuns = summary.current.runs + 17;
    const wrongValue = `${summary.current.battingTeam} ${wrongRuns}/${summary.current.wickets} (${summary.current.overs}) RR ${summary.current.runRate.toFixed(2)}`;
    const wrongAnswer = `[TEST MODE — INTENTIONALLY WRONG DEMO CLAIM] ${summary.current.battingTeam} are ${wrongRuns}/${summary.current.wickets} in ${summary.current.overs} overs.`;

    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO claims (match_id, cycle, type, subject, value, ball_seqs, is_demo_wrong)
       VALUES ($1, $2, 'score', $3, $4, $5, TRUE)
       RETURNING id`,
      [matchId, context.cycle, real.subject, wrongValue, real.ballSeqs]
    );

    return {
      answer: wrongAnswer,
      claimId: rows[0].id,
      type: "score",
      subject: real.subject,
      ball_seqs: real.ballSeqs,
      isDemoWrong: true,
    };
  }
}
