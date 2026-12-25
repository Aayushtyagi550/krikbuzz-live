export interface BallRecord {
  match_id: string;
  seq: number;
  cycle: number;
  innings: 1 | 2;
  over: number;
  ball_no: number;
  batter: string;
  bowler: string;
  runs_bat: number;
  extras: number;
  extra_type: string | null;
  wicket: boolean;
  legal: boolean;
  commentary: string;
  created_at?: string | Date;
}

export interface BatterStats {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  out: boolean;
  strikeRate: number;
}

export interface BowlerStats {
  name: string;
  legalBalls: number;
  overs: string;
  runsConceded: number;
  wickets: number;
  economy: number;
  wides: number;
  noBalls: number;
}

export interface InningsSummary {
  innings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  target: number | null;
  currentOver: number;
  isComplete: boolean;
  batters: BatterStats[];
  bowlers: BowlerStats[];
  recentBalls: BallRecord[];
}

export interface MatchScoreSummary {
  cycle: number;
  currentInnings: 1 | 2;
  status: "live" | "innings_break" | "completed";
  resultText: string | null;
  lastSeq: number;
  currentOver: number;
  nextOverToPredict: number | null;
  innings1: InningsSummary;
  innings2: InningsSummary | null;
  current: InningsSummary;
}

export function formatOvers(legalBalls: number): string {
  const completedOvers = Math.floor(legalBalls / 6);
  const ballsInOver = legalBalls % 6;
  return `${completedOvers}.${ballsInOver}`;
}

export function calculateRunRate(runs: number, legalBalls: number): number {
  if (legalBalls <= 0) {
    return 0;
  }
  return Number((runs / (legalBalls / 6)).toFixed(2));
}

export function calculateStrikeRate(runs: number, ballsFaced: number): number {
  if (ballsFaced <= 0) {
    return 0;
  }
  return Number(((runs / ballsFaced) * 100).toFixed(2));
}

export function totalBallRuns(ball: Pick<BallRecord, "runs_bat" | "extras">): number {
  return ball.runs_bat + ball.extras;
}

export function isBowlerConcededExtra(extraType: string | null): boolean {
  return extraType === "wide" || extraType === "noball";
}

export function isBallFacedByBatter(extraType: string | null): boolean {
  return extraType !== "wide";
}

export function computeInningsSummary(
  balls: BallRecord[],
  innings: 1 | 2,
  battingTeam: string,
  bowlingTeam: string,
  target: number | null = null
): InningsSummary {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;

  const batterMap = new Map<string, BatterStats>();
  const bowlerMap = new Map<string, BowlerStats>();

  const getBatter = (name: string): BatterStats => {
    let entry = batterMap.get(name);
    if (!entry) {
      entry = { name, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, strikeRate: 0 };
      batterMap.set(name, entry);
    }
    return entry;
  };

  const getBowler = (name: string): BowlerStats => {
    let entry = bowlerMap.get(name);
    if (!entry) {
      entry = {
        name,
        legalBalls: 0,
        overs: "0.0",
        runsConceded: 0,
        wickets: 0,
        economy: 0,
        wides: 0,
        noBalls: 0,
      };
      bowlerMap.set(name, entry);
    }
    return entry;
  };

  for (const ball of balls) {
    runs += totalBallRuns(ball);
    if (ball.wicket) {
      wickets += 1;
    }
    if (ball.legal) {
      legalBalls += 1;
    }

    const batter = getBatter(ball.batter);
    batter.runs += ball.runs_bat;
    if (isBallFacedByBatter(ball.extra_type)) {
      batter.balls += 1;
    }
    if (ball.runs_bat === 4) {
      batter.fours += 1;
    }
    if (ball.runs_bat === 6) {
      batter.sixes += 1;
    }
    if (ball.wicket) {
      batter.out = true;
    }

    const bowler = getBowler(ball.bowler);
    if (ball.legal) {
      bowler.legalBalls += 1;
    }
    bowler.runsConceded += ball.runs_bat + (isBowlerConcededExtra(ball.extra_type) ? ball.extras : 0);
    if (ball.wicket) {
      bowler.wickets += 1;
    }
    if (ball.extra_type === "wide") {
      bowler.wides += 1;
    }
    if (ball.extra_type === "noball") {
      bowler.noBalls += 1;
    }
  }

  const batters = Array.from(batterMap.values()).map((b) => ({
    ...b,
    strikeRate: calculateStrikeRate(b.runs, b.balls),
  }));

  const bowlers = Array.from(bowlerMap.values()).map((b) => ({
    ...b,
    overs: formatOvers(b.legalBalls),
    economy: calculateRunRate(b.runsConceded, b.legalBalls),
  }));

  const chasedTarget = target !== null && runs >= target;
  const isComplete = legalBalls >= 120 || wickets >= 10 || chasedTarget;
  const currentOver = Math.min(20, Math.floor(legalBalls / 6) + 1);

  return {
    innings,
    battingTeam,
    bowlingTeam,
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: calculateRunRate(runs, legalBalls),
    target,
    currentOver,
    isComplete,
    batters,
    bowlers,
    recentBalls: balls.slice(-12),
  };
}

export function computeMatchSummary(
  cycleBalls: BallRecord[],
  cycle: number,
  teamA = "IND",
  teamB = "AUS"
): MatchScoreSummary {
  const inn1Balls = cycleBalls.filter((b) => b.innings === 1);
  const inn2Balls = cycleBalls.filter((b) => b.innings === 2);

  const innings1 = computeInningsSummary(inn1Balls, 1, teamA, teamB, null);
  const target = innings1.isComplete ? innings1.runs + 1 : null;
  const hasStartedInn2 = inn2Balls.length > 0;
  const innings2 =
    hasStartedInn2 || innings1.isComplete
      ? computeInningsSummary(inn2Balls, 2, teamB, teamA, target)
      : null;

  const current = innings2 ?? innings1;
  const lastSeq = cycleBalls.length > 0 ? cycleBalls[cycleBalls.length - 1].seq : 0;

  let status: MatchScoreSummary["status"] = "live";
  let resultText: string | null = null;

  if (innings2 && innings2.isComplete) {
    status = "completed";
    if (innings2.runs >= (innings2.target ?? Number.MAX_SAFE_INTEGER)) {
      const wicketsLeft = Math.max(0, 10 - innings2.wickets);
      resultText = `${teamB} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? "" : "s"}`;
    } else if (innings2.runs < innings1.runs) {
      const margin = innings1.runs - innings2.runs;
      resultText = `${teamA} won by ${margin} run${margin === 1 ? "" : "s"}`;
    } else {
      resultText = "Match tied";
    }
  } else if (innings1.isComplete && !hasStartedInn2) {
    status = "innings_break";
  }

  let nextOverToPredict: number | null = null;
  if (status !== "completed") {
    if (current.legalBalls === 0 && current.recentBalls.length === 0) {
      nextOverToPredict = 1;
    } else if (current.currentOver < 20) {
      nextOverToPredict = current.currentOver + 1;
    }
  }

  return {
    cycle,
    currentInnings: current.innings,
    status,
    resultText,
    lastSeq,
    currentOver: current.currentOver,
    nextOverToPredict,
    innings1,
    innings2,
    current,
  };
}
