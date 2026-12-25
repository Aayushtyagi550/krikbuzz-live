import type { Pool } from "pg";
import type { BallRecord } from "../scoring/scoring.js";
import { buildTemplateCommentary } from "../simulator/simulator.js";
import type { WsHub } from "../ws/ws.hub.js";
import type { LlmClient } from "./llm.js";

function sanitizeSingleLine(raw: string, fallback: string): string {
  const cleaned = raw.replace(/\s+/g, " ").trim().slice(0, 180);
  return cleaned.length > 0 ? cleaned : fallback;
}

export class CommentaryService {
  constructor(
    private readonly pool: Pool,
    private readonly llm: LlmClient,
    private readonly wsHub: WsHub
  ) {}

  scheduleForBall(ball: BallRecord): void {
    // Strictly fire-and-forget so the live ball broadcast path never awaits the LLM.
    void this.generateAndPublish(ball).catch(() => undefined);
  }

  async generateAndPublish(ball: BallRecord): Promise<string> {
    const fallback = buildTemplateCommentary(ball);
    let finalLine = fallback;

    if (this.llm.enabled) {
      const prompt = [
        "Write one punchy cricket commentary sentence strictly from this single delivery.",
        "Do not invent match totals, milestones, or facts outside this JSON.",
        JSON.stringify({
          innings: ball.innings,
          over: ball.over,
          ball_no: ball.ball_no,
          batter: ball.batter,
          bowler: ball.bowler,
          runs_bat: ball.runs_bat,
          extras: ball.extras,
          extra_type: ball.extra_type,
          wicket: ball.wicket,
          legal: ball.legal,
        }),
      ].join("\n");

      const generated = await this.llm.generateText(
        prompt,
        "You are a concise cricket commentator. Return exactly one line, plain text, no quotes."
      );
      if (generated) {
        finalLine = sanitizeSingleLine(generated, fallback);
      }
    }

    await this.pool.query(
      "UPDATE balls SET commentary = $3 WHERE match_id = $1 AND seq = $2",
      [ball.match_id, ball.seq, finalLine]
    );
    this.wsHub.broadcastCommentary(ball.match_id, ball.seq, finalLine);
    return finalLine;
  }
}
