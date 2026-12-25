import type { Pool } from "pg";
import { computeMatchSummary, type BallRecord, type MatchScoreSummary } from "../scoring/scoring.js";

const TEAM_LINEUPS: Record<string, { batters: string[]; bowlers: string[] }> = {
  IND: {
    batters: [
      "Rohit Sharma",
      "Yashasvi Jaiswal",
      "Virat Kohli",
      "Suryakumar Yadav",
      "Hardik Pandya",
      "Rishabh Pant",
      "Ravindra Jadeja",
      "Axar Patel",
      "Kuldeep Yadav",
      "Jasprit Bumrah",
      "Arshdeep Singh",
    ],
    bowlers: [
      "Jasprit Bumrah",
      "Arshdeep Singh",
      "Hardik Pandya",
      "Ravindra Jadeja",
      "Kuldeep Yadav",
      "Axar Patel",
    ],
  },
  AUS: {
    batters: [
      "Travis Head",
      "Mitchell Marsh",
      "David Warner",
      "Glenn Maxwell",
      "Marcus Stoinis",
      "Josh Inglis",
      "Tim David",
      "Pat Cummins",
      "Mitchell Starc",
      "Adam Zampa",
      "Josh Hazlewood",
    ],
    bowlers: [
      "Mitchell Starc",
      "Josh Hazlewood",
      "Pat Cummins",
      "Adam Zampa",
      "Glenn Maxwell",
      "Marcus Stoinis",
    ],
  },
};

function getLineup(team: string): { batters: string[]; bowlers: string[] } {
  return (
    TEAM_LINEUPS[team] ?? {
      batters: Array.from({ length: 11 }, (_, i) => `${team} Batter ${i + 1}`),
      bowlers: Array.from({ length: 6 }, (_, i) => `${team} Bowler ${i + 1}`),
    }
  );
}

interface DeliveryOutcome {
  runsBat: number;
  extras: number;
  extraType: string | null;
  wicket: boolean;
  legal: boolean;
}

interface MatchRow {
  id: string;
  status: string;
  cycle: number;
  next_seq: number;
  team_a: string;
  team_b: string;
}

interface DerivedPlayState {
  shouldStartNewCycle: boolean;
  innings: 1 | 2;
  over: number;
  ballNo: number;
  striker: string;
  nonStriker: string;
  bowler: string;
}

export interface SimulatedDelivery {
  ball: BallRecord;
  match: {
    id: string;
    status: string;
    cycle: number;
    next_seq: number;
    team_a: string;
    team_b: string;
  };
  score: MatchScoreSummary;
}

export type BallCommittedListener = (delivery: SimulatedDelivery) => void | Promise<void>;

export type OutcomeGenerator = (rng: () => number) => DeliveryOutcome;

export function defaultOutcomeGenerator(rng: () => number): DeliveryOutcome {
  const roll = rng();
  if (roll < 0.28) return { runsBat: 0, extras: 0, extraType: null, wicket: false, legal: true };
  if (roll < 0.56) return { runsBat: 1, extras: 0, extraType: null, wicket: false, legal: true };
  if (roll < 0.67) return { runsBat: 2, extras: 0, extraType: null, wicket: false, legal: true };
  if (roll < 0.70) return { runsBat: 3, extras: 0, extraType: null, wicket: false, legal: true };
  if (roll < 0.81) return { runsBat: 4, extras: 0, extraType: null, wicket: false, legal: true };
  if (roll < 0.87) return { runsBat: 6, extras: 0, extraType: null, wicket: false, legal: true };
  if (roll < 0.92) return { runsBat: 0, extras: 0, extraType: null, wicket: true, legal: true };
  if (roll < 0.955) return { runsBat: 0, extras: 1, extraType: "wide", wicket: false, legal: false };
  if (roll < 0.98) {
    const nbRuns = rng() < 0.5 ? 0 : rng() < 0.75 ? 1 : 4;
    return { runsBat: nbRuns, extras: 1, extraType: "noball", wicket: false, legal: false };
  }
  return { runsBat: 0, extras: 1, extraType: "legbye", wicket: false, legal: true };
}

export function buildTemplateCommentary(ball: Pick<
  BallRecord,
  "batter" | "bowler" | "runs_bat" | "extras" | "extra_type" | "wicket" | "over" | "ball_no"
>): string {
  if (ball.wicket) {
    return `WICKET! ${ball.bowler} gets the breakthrough — ${ball.batter} has to walk back.`;
  }
  if (ball.extra_type === "wide") {
    return `Wide ball from ${ball.bowler}, ${ball.extras} extra run added.`;
  }
  if (ball.extra_type === "noball") {
    return ball.runs_bat > 0
      ? `No-ball! ${ball.batter} takes advantage for ${ball.runs_bat} off ${ball.bowler} (+${ball.extras} extra).`
      : `No-ball from ${ball.bowler}, ${ball.extras} extra run and a free hit coming.`;
  }
  if (ball.extra_type === "legbye" || ball.extra_type === "bye") {
    return `${ball.extra_type === "legbye" ? "Leg bye" : "Bye"} taken, ${ball.extras} run added.`;
  }
  if (ball.runs_bat === 6) {
    return `SIX! ${ball.batter} launches ${ball.bowler} deep into the stands.`;
  }
  if (ball.runs_bat === 4) {
    return `FOUR! ${ball.batter} punches ${ball.bowler} through the gap to the fence.`;
  }
  if (ball.runs_bat === 0) {
    return `Dot ball — ${ball.bowler} keeps ${ball.batter} quiet.`;
  }
  return `${ball.batter} picks up ${ball.runs_bat} run${ball.runs_bat === 1 ? "" : "s"} off ${ball.bowler}.`;
}

function replayInningsState(
  inningsBalls: BallRecord[],
  battingXI: string[],
  bowlingAttack: string[]
): {
  runs: number;
  wickets: number;
  legalBalls: number;
  deliveriesInCurrentOver: number;
  striker: string;
  nonStriker: string;
  nextBatterIdx: number;
  bowler: string;
} {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let deliveriesInCurrentOver = 0;
  let striker = battingXI[0];
  let nonStriker = battingXI[1];
  let nextBatterIdx = 2;

  for (const ball of inningsBalls) {
    const prevOverCount = Math.floor(legalBalls / 6);
    runs += ball.runs_bat + ball.extras;

    if (ball.wicket) {
      wickets += 1;
      if (nextBatterIdx < battingXI.length) {
        striker = battingXI[nextBatterIdx];
        nextBatterIdx += 1;
      }
    } else if (ball.runs_bat % 2 === 1) {
      [striker, nonStriker] = [nonStriker, striker];
    }

    if (ball.legal) {
      legalBalls += 1;
      const newOverCount = Math.floor(legalBalls / 6);
      if (newOverCount > prevOverCount) {
        deliveriesInCurrentOver = 0;
        [striker, nonStriker] = [nonStriker, striker];
      } else {
        deliveriesInCurrentOver += 1;
      }
    } else {
      deliveriesInCurrentOver += 1;
    }
  }

  const nextOverIndex = Math.floor(legalBalls / 6);
  const bowler = bowlingAttack[nextOverIndex % bowlingAttack.length];

  return {
    runs,
    wickets,
    legalBalls,
    deliveriesInCurrentOver,
    striker,
    nonStriker,
    nextBatterIdx,
    bowler,
  };
}

export function deriveNextPlayState(
  cycleBalls: BallRecord[],
  teamA: string,
  teamB: string
): DerivedPlayState {
  const lineupA = getLineup(teamA);
  const lineupB = getLineup(teamB);

  const inn1Balls = cycleBalls.filter((b) => b.innings === 1);
  const inn1 = replayInningsState(inn1Balls, lineupA.batters, lineupB.bowlers);
  const inn1Complete = inn1.legalBalls >= 120 || inn1.wickets >= 10;

  if (!inn1Complete) {
    return {
      shouldStartNewCycle: false,
      innings: 1,
      over: Math.min(20, Math.floor(inn1.legalBalls / 6) + 1),
      ballNo: inn1.deliveriesInCurrentOver + 1,
      striker: inn1.striker,
      nonStriker: inn1.nonStriker,
      bowler: inn1.bowler,
    };
  }

  const inn2Balls = cycleBalls.filter((b) => b.innings === 2);
  const inn2 = replayInningsState(inn2Balls, lineupB.batters, lineupA.bowlers);
  const target = inn1.runs + 1;
  const inn2Complete = inn2.legalBalls >= 120 || inn2.wickets >= 10 || inn2.runs >= target;

  if (!inn2Complete) {
    return {
      shouldStartNewCycle: false,
      innings: 2,
      over: Math.min(20, Math.floor(inn2.legalBalls / 6) + 1),
      ballNo: inn2.deliveriesInCurrentOver + 1,
      striker: inn2.striker,
      nonStriker: inn2.nonStriker,
      bowler: inn2.bowler,
    };
  }

  return {
    shouldStartNewCycle: true,
    innings: 1,
    over: 1,
    ballNo: 1,
    striker: lineupA.batters[0],
    nonStriker: lineupA.batters[1],
    bowler: lineupB.bowlers[0],
  };
}

export interface MatchSimulatorOptions {
  matchId?: string;
  intervalMs?: number;
  outcomeGenerator?: OutcomeGenerator;
  rng?: () => number;
}

export class MatchSimulator {
  private readonly matchId: string;
  private readonly intervalMs: number;
  private readonly outcomeGenerator: OutcomeGenerator;
  private readonly rng: () => number;
  private readonly listeners = new Set<BallCommittedListener>();
  private timer: NodeJS.Timeout | null = null;
  private activeQueue: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(private readonly pool: Pool, options: MatchSimulatorOptions = {}) {
    this.matchId = options.matchId ?? "demo";
    this.intervalMs = options.intervalMs ?? 2500;
    this.outcomeGenerator = options.outcomeGenerator ?? defaultOutcomeGenerator;
    this.rng = options.rng ?? Math.random;
  }

  onBallCommitted(listener: BallCommittedListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.stopped = false;
    this.timer = setInterval(() => {
      if (this.stopped) return;
      void this.bowlDelivery(this.matchId).catch((err) => {
        console.error("Simulator tick failed:", err);
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async bowlDelivery(matchId = this.matchId): Promise<SimulatedDelivery> {
    const run = this.activeQueue.then(() => this.executeBowl(matchId));
    this.activeQueue = run.catch(() => undefined);
    return run;
  }

  private async executeBowl(matchId: string): Promise<SimulatedDelivery> {
    const client = await this.pool.connect();
    let delivery: SimulatedDelivery;

    try {
      await client.query("BEGIN");

      const matchRes = await client.query<MatchRow>(
        "SELECT id, status, cycle, next_seq, team_a, team_b FROM matches WHERE id = $1 FOR UPDATE",
        [matchId]
      );
      const match = matchRes.rows[0];
      if (!match) {
        await client.query("ROLLBACK");
        throw new Error(`MATCH_NOT_FOUND:${matchId}`);
      }

      const cycleBallsRes = await client.query<BallRecord>(
        `SELECT match_id, seq, cycle, innings, over, ball_no, batter, bowler,
                runs_bat, extras, extra_type, wicket, legal, commentary, created_at
         FROM balls
         WHERE match_id = $1 AND cycle = $2
         ORDER BY seq ASC`,
        [matchId, match.cycle]
      );

      let activeCycle = match.cycle;
      let activeCycleBalls = cycleBallsRes.rows;
      let playState = deriveNextPlayState(activeCycleBalls, match.team_a, match.team_b);

      if (playState.shouldStartNewCycle) {
        activeCycle = match.cycle + 1;
        activeCycleBalls = [];
        playState = deriveNextPlayState([], match.team_a, match.team_b);
      }

      const outcome = this.outcomeGenerator(this.rng);
      const seq = match.next_seq;
      const commentary = buildTemplateCommentary({
        batter: playState.striker,
        bowler: playState.bowler,
        runs_bat: outcome.runsBat,
        extras: outcome.extras,
        extra_type: outcome.extraType,
        wicket: outcome.wicket,
        over: playState.over,
        ball_no: playState.ballNo,
      });

      const insertRes = await client.query<BallRecord>(
        `INSERT INTO balls (
           match_id, seq, cycle, innings, over, ball_no, batter, bowler,
           runs_bat, extras, extra_type, wicket, legal, commentary
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING match_id, seq, cycle, innings, over, ball_no, batter, bowler,
                   runs_bat, extras, extra_type, wicket, legal, commentary, created_at`,
        [
          matchId,
          seq,
          activeCycle,
          playState.innings,
          playState.over,
          playState.ballNo,
          playState.striker,
          playState.bowler,
          outcome.runsBat,
          outcome.extras,
          outcome.extraType,
          outcome.wicket,
          outcome.legal,
          commentary,
        ]
      );

      const savedBall = insertRes.rows[0];
      const updatedCycleBalls = [...activeCycleBalls, savedBall];
      const score = computeMatchSummary(updatedCycleBalls, activeCycle, match.team_a, match.team_b);

      const updateRes = await client.query<MatchRow>(
        `UPDATE matches
         SET cycle = $2,
             next_seq = $3,
             status = $4,
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, status, cycle, next_seq, team_a, team_b`,
        [matchId, activeCycle, seq + 1, score.status]
      );

      await client.query("COMMIT");

      delivery = {
        ball: savedBall,
        match: updateRes.rows[0],
        score,
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    // Broadcast and fire post-commit hooks strictly after DB commit succeeds.
    for (const listener of this.listeners) {
      try {
        await listener(delivery);
      } catch (err) {
        console.error("Post-commit ball listener error:", err);
      }
    }

    return delivery;
  }
}
