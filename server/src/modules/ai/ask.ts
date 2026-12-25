import type { Pool } from "pg";
import { z } from "zod";
import { AppError } from "../../middleware/errorHandler.js";
import { computeMatchSummary, type BallRecord } from "../scoring/scoring.js";
import type { LlmClient } from "./llm.js";

export const ASK_QUERY_TYPES = [
  "score",
  "top_scorer",
  "batter_stats",
  "bowler_figures",
  "wickets",
  "run_rate",
  "recent_over",
  "unsupported",
] as const;

export type AskQueryType = (typeof ASK_QUERY_TYPES)[number];

export interface AskIntent {
  type: AskQueryType;
  subject: string | null;
}

export interface AskResponse {
  answer: string;
  claimId: string | null;
  type: AskQueryType;
  subject: string | null;
  ball_seqs: number[];
}

export interface ComputedClaimResult {
  answer: string;
  value: string;
  subject: string | null;
  ballSeqs: number[];
  supported: boolean;
}

const llmIntentSchema = z.object({
  type: z.enum(ASK_QUERY_TYPES),
  subject: z.string().trim().max(80).nullable().optional(),
});

const UNSUPPORTED_PATTERNS = [
  /\b(who will win|predict|prediction|forecast|odds|chance|going to win|next ball|future|win probability)\b/i,
  /\b(opinion|better player|greatest|goat|should .+ retire|best captain|who is better|think about|feel about|why did)\b/i,
  /\b(weather|rain|pitch report|umpire name|crowd|stadium|attendance|toss winner|ticket|schedule)\b/i,
];

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

function findMentionedPlayer(question: string, names: string[]): string | null {
  const normQuestion = ` ${normalizeText(question)} `;
  // Sort longest first so full names match before surnames.
  const sorted = [...names].sort((a, b) => b.length - a.length);
  for (const name of sorted) {
    const normFull = normalizeText(name);
    if (normFull && normQuestion.includes(` ${normFull} `)) {
      return name;
    }
  }
  for (const name of sorted) {
    const parts = normalizeText(name).split(" ").filter((p) => p.length >= 4);
    for (const part of parts) {
      if (normQuestion.includes(` ${part} `)) {
        return name;
      }
    }
  }
  return null;
}

function matchPlayerName(candidate: string | null | undefined, names: string[]): string | null {
  if (!candidate) return null;
  const norm = normalizeText(candidate);
  if (!norm) return null;
  const exact = names.find((n) => normalizeText(n) === norm);
  if (exact) return exact;
  return findMentionedPlayer(candidate, names);
}

export function classifyQuestionByRules(
  question: string,
  knownBatters: string[],
  knownBowlers: string[]
): AskIntent {
  const trimmed = question.trim();
  if (!trimmed || UNSUPPORTED_PATTERNS.some((re) => re.test(trimmed))) {
    return { type: "unsupported", subject: null };
  }

  const lower = trimmed.toLowerCase();
  const matchedBatter = findMentionedPlayer(trimmed, knownBatters);
  const matchedBowler = findMentionedPlayer(trimmed, knownBowlers);

  if (/\b(top scorer|highest scorer|most runs|leading run)\b/.test(lower)) {
    return { type: "top_scorer", subject: null };
  }
  if (/\b(last over|recent over|previous over|current over|this over)\b/.test(lower)) {
    return { type: "recent_over", subject: null };
  }
  if (/\b(run rate|crr|scoring rate)\b/.test(lower)) {
    return { type: "run_rate", subject: null };
  }
  if (/\b(bowling|bowler|figures|economy|overs bowled|wickets taken|spell)\b/.test(lower)) {
    if (matchedBowler) {
      return { type: "bowler_figures", subject: matchedBowler };
    }
    return { type: "wickets", subject: null };
  }
  if (/\b(wickets?|out|dismissals?|fallen)\b/.test(lower)) {
    return { type: "wickets", subject: null };
  }
  if (/\b(score|total|match status|how many runs)\b/.test(lower) && !matchedBatter) {
    return { type: "score", subject: null };
  }
  if (matchedBatter) {
    return { type: "batter_stats", subject: matchedBatter };
  }
  if (matchedBowler) {
    return { type: "bowler_figures", subject: matchedBowler };
  }
  if (/\b(score|runs)\b/.test(lower)) {
    return { type: "score", subject: null };
  }
  return { type: "unsupported", subject: null };
}

export async function classifyQuestion(
  llm: LlmClient,
  question: string,
  knownBatters: string[],
  knownBowlers: string[]
): Promise<AskIntent> {
  // Always guard obvious unsupported predictions/opinions deterministically.
  if (UNSUPPORTED_PATTERNS.some((re) => re.test(question))) {
    return { type: "unsupported", subject: null };
  }

  if (llm.enabled) {
    const prompt = [
      "Classify the cricket question into JSON: {\"type\":\"...\",\"subject\":string|null}.",
      `Allowed types: ${ASK_QUERY_TYPES.join(", ")}.`,
      "If the question asks for predictions, opinions, future events, or unavailable info, return unsupported.",
      `Known batters: ${knownBatters.join(", ") || "none"}`,
      `Known bowlers: ${knownBowlers.join(", ") || "none"}`,
      `Question: ${question}`,
    ].join("\n");

    const raw = await llm.generateText(
      prompt,
      "Respond ONLY with a single JSON object containing keys type and subject. Never output statistics."
    );
    if (raw) {
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const parsed = llmIntentSchema.safeParse(JSON.parse(jsonMatch[0]));
          if (parsed.success) {
            const type = parsed.data.type;
            if (type === "batter_stats") {
              return {
                type,
                subject: matchPlayerName(parsed.data.subject, knownBatters) ?? parsed.data.subject ?? null,
              };
            }
            if (type === "bowler_figures") {
              return {
                type,
                subject: matchPlayerName(parsed.data.subject, knownBowlers) ?? parsed.data.subject ?? null,
              };
            }
            return { type, subject: null };
          }
        } catch {
          // Fall through to deterministic classifier.
        }
      }
    }
  }

  return classifyQuestionByRules(question, knownBatters, knownBowlers);
}

/**
 * Computes the factual answer strictly from stored balls of the current cycle using code templates.
 * Reused verbatim by DRS verification in Phase 8 so claims are 100% reproducible.
 */
export function evaluateClaimFromBalls(
  cycleBalls: BallRecord[],
  cycle: number,
  teamA: string,
  teamB: string,
  intent: AskIntent
): ComputedClaimResult {
  if (intent.type === "unsupported") {
    return {
      answer:
        "I can only answer factual stats from the current match cycle: score, run rate, wickets, top scorer, batter stats, bowler figures, and recent over. Predictions, opinions, and off-field questions are not supported.",
      value: "unsupported",
      subject: null,
      ballSeqs: [],
      supported: false,
    };
  }

  if (cycleBalls.length === 0) {
    return {
      answer: "No deliveries have been bowled in the current cycle yet, so there are no stats available.",
      value: "no_data",
      subject: intent.subject,
      ballSeqs: [],
      supported: false,
    };
  }

  const summary = computeMatchSummary(cycleBalls, cycle, teamA, teamB);
  const currentInningsBalls = cycleBalls.filter((b) => b.innings === summary.currentInnings);

  switch (intent.type) {
    case "score": {
      const inn = summary.current;
      const targetPart = inn.target !== null ? `, chasing ${inn.target}` : "";
      const answer = `${inn.battingTeam} are ${inn.runs}/${inn.wickets} in ${inn.overs} overs (run rate ${inn.runRate.toFixed(2)})${targetPart}.`;
      return {
        answer,
        value: `${inn.battingTeam} ${inn.runs}/${inn.wickets} (${inn.overs}) RR ${inn.runRate.toFixed(2)}`,
        subject: inn.battingTeam,
        ballSeqs: currentInningsBalls.map((b) => b.seq),
        supported: true,
      };
    }

    case "run_rate": {
      const inn = summary.current;
      const answer = `Current run rate is ${inn.runRate.toFixed(2)} (${inn.runs} runs in ${inn.overs} overs, ${inn.legalBalls} legal balls).`;
      return {
        answer,
        value: `${inn.runRate.toFixed(2)}`,
        subject: inn.battingTeam,
        ballSeqs: currentInningsBalls.map((b) => b.seq),
        supported: true,
      };
    }

    case "wickets": {
      const inn = summary.current;
      const wicketBalls = currentInningsBalls.filter((b) => b.wicket);
      const answer =
        wicketBalls.length === 0
          ? `${inn.battingTeam} have lost 0 wickets in ${inn.overs} overs.`
          : `${inn.battingTeam} have lost ${inn.wickets} wicket${inn.wickets === 1 ? "" : "s"} in ${inn.overs} overs (${wicketBalls.map((b) => b.batter).join(", ")}).`;
      return {
        answer,
        value: `${inn.wickets}`,
        subject: inn.battingTeam,
        ballSeqs: currentInningsBalls.map((b) => b.seq),
        supported: true,
      };
    }

    case "top_scorer": {
      const allBatters = [
        ...summary.innings1.batters,
        ...(summary.innings2?.batters ?? []),
      ];
      if (allBatters.length === 0) {
        return {
          answer: "No batters have faced a delivery in the current cycle yet.",
          value: "no_data",
          subject: null,
          ballSeqs: [],
          supported: false,
        };
      }
      allBatters.sort((a, b) => b.runs - a.runs || a.balls - b.balls || a.name.localeCompare(b.name));
      const top = allBatters[0];
      const topBalls = cycleBalls.filter((b) => b.batter === top.name);
      const answer = `Top scorer in the current cycle is ${top.name} with ${top.runs} run${top.runs === 1 ? "" : "s"} off ${top.balls} ball${top.balls === 1 ? "" : "s"} (${top.fours} fours, ${top.sixes} sixes, SR ${top.strikeRate.toFixed(2)}).`;
      return {
        answer,
        value: `${top.name}:${top.runs}(${top.balls})`,
        subject: top.name,
        ballSeqs: topBalls.map((b) => b.seq),
        supported: true,
      };
    }

    case "batter_stats": {
      const allBatters = [
        ...summary.innings1.batters,
        ...(summary.innings2?.batters ?? []),
      ];
      const matched = intent.subject
        ? allBatters.find((b) => normalizeText(b.name) === normalizeText(intent.subject!))
        : null;
      if (!matched) {
        return {
          answer: intent.subject
            ? `No batting data is available for ${intent.subject} in the current cycle yet.`
            : "Please name a batter who has batted in the current cycle.",
          value: "no_data",
          subject: intent.subject,
          ballSeqs: [],
          supported: false,
        };
      }
      const batterBalls = cycleBalls.filter((b) => b.batter === matched.name);
      const statusText = matched.out ? "out" : "not out";
      const answer = `${matched.name} has ${matched.runs} run${matched.runs === 1 ? "" : "s"} off ${matched.balls} ball${matched.balls === 1 ? "" : "s"} (${matched.fours} fours, ${matched.sixes} sixes, SR ${matched.strikeRate.toFixed(2)}, ${statusText}).`;
      return {
        answer,
        value: `${matched.name}:${matched.runs}(${matched.balls}):${matched.fours}:${matched.sixes}:${statusText}`,
        subject: matched.name,
        ballSeqs: batterBalls.map((b) => b.seq),
        supported: true,
      };
    }

    case "bowler_figures": {
      const allBowlers = [
        ...summary.innings1.bowlers,
        ...(summary.innings2?.bowlers ?? []),
      ];
      const matched = intent.subject
        ? allBowlers.find((b) => normalizeText(b.name) === normalizeText(intent.subject!))
        : null;
      if (!matched) {
        return {
          answer: intent.subject
            ? `No bowling figures are available for ${intent.subject} in the current cycle yet.`
            : "Please name a bowler who has bowled in the current cycle.",
          value: "no_data",
          subject: intent.subject,
          ballSeqs: [],
          supported: false,
        };
      }
      const bowlerBalls = cycleBalls.filter((b) => b.bowler === matched.name);
      const answer = `${matched.name} has figures of ${matched.wickets}/${matched.runsConceded} in ${matched.overs} overs (economy ${matched.economy.toFixed(2)}).`;
      return {
        answer,
        value: `${matched.name}:${matched.wickets}/${matched.runsConceded}:${matched.overs}`,
        subject: matched.name,
        ballSeqs: bowlerBalls.map((b) => b.seq),
        supported: true,
      };
    }

    case "recent_over": {
      const latestBall = currentInningsBalls[currentInningsBalls.length - 1];
      if (!latestBall) {
        return {
          answer: "No over has started in the current innings yet.",
          value: "no_data",
          subject: null,
          ballSeqs: [],
          supported: false,
        };
      }
      const overNum = latestBall.over;
      const overBalls = currentInningsBalls.filter((b) => b.over === overNum);
      const overRuns = overBalls.reduce((sum, b) => sum + b.runs_bat + b.extras, 0);
      const overWickets = overBalls.filter((b) => b.wicket).length;
      const legalCount = overBalls.filter((b) => b.legal).length;
      const answer = `Over ${overNum} (${legalCount}/6 legal balls): ${overRuns} run${overRuns === 1 ? "" : "s"}, ${overWickets} wicket${overWickets === 1 ? "" : "s"}.`;
      return {
        answer,
        value: `over:${overNum}:${overRuns}/${overWickets}`,
        subject: `Over ${overNum}`,
        ballSeqs: overBalls.map((b) => b.seq),
        supported: true,
      };
    }
  }
}

export class AskService {
  constructor(
    private readonly pool: Pool,
    private readonly llm: LlmClient
  ) {}

  async answerQuestion(matchId: string, question: string): Promise<AskResponse> {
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

    const knownBatters = Array.from(new Set(cycleBalls.map((b) => b.batter)));
    const knownBowlers = Array.from(new Set(cycleBalls.map((b) => b.bowler)));

    const intent = await classifyQuestion(this.llm, question, knownBatters, knownBowlers);
    const computed = evaluateClaimFromBalls(
      cycleBalls,
      match.cycle,
      match.team_a,
      match.team_b,
      intent
    );

    let claimId: string | null = null;
    if (computed.supported && computed.ballSeqs.length > 0) {
      const claimRes = await this.pool.query<{ id: string }>(
        `INSERT INTO claims (match_id, cycle, type, subject, value, ball_seqs, is_demo_wrong)
         VALUES ($1, $2, $3, $4, $5, $6, FALSE)
         RETURNING id`,
        [matchId, match.cycle, intent.type, computed.subject, computed.value, computed.ballSeqs]
      );
      claimId = claimRes.rows[0].id;
    }

    return {
      answer: computed.answer,
      claimId,
      type: intent.type,
      subject: computed.subject,
      ball_seqs: computed.ballSeqs,
    };
  }
}
