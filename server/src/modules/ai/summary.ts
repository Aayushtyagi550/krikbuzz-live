import type { Pool } from "pg";
import { AppError } from "../../middleware/errorHandler.js";
import {
  computeMatchSummary,
  type BallRecord,
  type InningsSummary,
  type MatchScoreSummary,
} from "../scoring/scoring.js";
import type { LlmClient } from "./llm.js";

export interface MatchSummaryResponse {
  matchId: string;
  title: string;
  cycle: number;
  status: MatchScoreSummary["status"];
  resultText: string | null;
  innings1: InningsSummary;
  innings2: InningsSummary | null;
  summaryText: string;
  headlineFacts: string[];
  generatedBy: "template" | "llm";
  updatedAt: string;
}

function topBatterLine(innings: InningsSummary): string | null {
  if (innings.batters.length === 0) return null;
  const best = [...innings.batters].sort(
    (a, b) => b.runs - a.runs || a.balls - b.balls || a.name.localeCompare(b.name)
  )[0];
  return `${best.name} leads with ${best.runs} (${best.balls})`;
}

function topBowlerLine(innings: InningsSummary): string | null {
  if (innings.bowlers.length === 0) return null;
  const best = [...innings.bowlers].sort(
    (a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded || a.name.localeCompare(b.name)
  )[0];
  return `${best.name} has ${best.wickets}/${best.runsConceded} (${best.overs} ov)`;
}

export function buildInningsFacts(score: MatchScoreSummary): string[] {
  const facts: string[] = [];
  const i1 = score.innings1;
  facts.push(
    `Innings 1: ${i1.battingTeam} ${i1.runs}/${i1.wickets} in ${i1.overs} overs (RR ${i1.runRate.toFixed(2)}).`
  );
  const i1Bat = topBatterLine(i1);
  if (i1Bat) facts.push(`Innings 1 top batter: ${i1Bat}.`);
  const i1Bowl = topBowlerLine(i1);
  if (i1Bowl) facts.push(`Innings 1 best bowler: ${i1Bowl}.`);

  if (score.innings2) {
    const i2 = score.innings2;
    facts.push(
      `Innings 2: ${i2.battingTeam} ${i2.runs}/${i2.wickets} in ${i2.overs} overs (RR ${i2.runRate.toFixed(2)}${i2.target !== null ? `, target ${i2.target}` : ""}).`
    );
    const i2Bat = topBatterLine(i2);
    if (i2Bat) facts.push(`Innings 2 top batter: ${i2Bat}.`);
    const i2Bowl = topBowlerLine(i2);
    if (i2Bowl) facts.push(`Innings 2 best bowler: ${i2Bowl}.`);
  }

  if (score.resultText) {
    facts.push(`Result: ${score.resultText}.`);
  }

  return facts;
}

export class SummaryService {
  constructor(
    private readonly pool: Pool,
    private readonly llm: LlmClient
  ) {}

  async getMatchSummary(matchId: string): Promise<MatchSummaryResponse> {
    const matchRes = await this.pool.query<{
      id: string;
      title: string;
      cycle: number;
      team_a: string;
      team_b: string;
    }>("SELECT id, title, cycle, team_a, team_b FROM matches WHERE id = $1", [matchId]);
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

    const score = computeMatchSummary(cycleBalls, match.cycle, match.team_a, match.team_b);
    const headlineFacts = buildInningsFacts(score);
    const templateSummary =
      cycleBalls.length === 0
        ? "No deliveries bowled in the current cycle yet. Check back once the match starts."
        : headlineFacts.join(" ");

    let summaryText = templateSummary;
    let generatedBy: "template" | "llm" = "template";

    // Grounded narrative polish (G2): AI may phrase a brief non-numeric takeaway while exact stats stay in headlineFacts.
    if (this.llm.enabled && cycleBalls.length > 0) {
      const prompt = [
        "Write one crisp editorial takeaway sentence summarizing the momentum of this match.",
        "Do NOT repeat or invent any numbers, scores, player totals, or predictions — keep it purely descriptive.",
        `Facts: ${headlineFacts.join(" ")}`,
      ].join("\n");

      const note = await this.llm.generateText(
        prompt,
        "You are a concise cricket analyst. Return exactly one sentence with NO digits or invented stats."
      );
      if (note && !/\d/.test(note)) {
        summaryText = `${note.replace(/\s+/g, " ").trim()} ${headlineFacts[0]}`;
        generatedBy = "llm";
      }
    }

    return {
      matchId: match.id,
      title: match.title,
      cycle: match.cycle,
      status: score.status,
      resultText: score.resultText,
      innings1: score.innings1,
      innings2: score.innings2,
      summaryText,
      headlineFacts,
      generatedBy,
      updatedAt: new Date().toISOString(),
    };
  }
}
