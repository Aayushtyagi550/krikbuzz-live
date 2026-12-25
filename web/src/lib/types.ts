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
  created_at?: string;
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

export interface MatchInfo {
  id: string;
  status: string;
  cycle: number;
  next_seq: number;
  title: string;
  team_a: string;
  team_b: string;
}

export interface BallWsMessage extends BallRecord {
  type: "ball";
}
