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

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: "fan" | "admin";
}

export interface PredictionRecord {
  id: string;
  user_id: string;
  match_id: string;
  cycle: number;
  innings: number;
  over: number;
  bucket: "0-5" | "6-10" | "11+";
  points: number | null;
  status: "pending" | "scored" | "void";
  created_at: string;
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

export interface ChatMessageRecord {
  id: string;
  user_id: string;
  user_name: string;
  match_id: string;
  text: string;
  created_at: string;
}

export interface AskResponse {
  answer: string;
  claimId: string | null;
  type: string;
  subject: string | null;
  ball_seqs: number[];
}

export interface DrsVerdictResponse {
  reviewId: string;
  claimId: string;
  verdict: "upheld" | "overturned";
  originalValue: string;
  recomputedValue: string;
  recomputedAnswer: string;
  supportingBalls: BallRecord[];
  reviewsRemaining: number;
  reviewsUsed: number;
  maxReviewsPerInnings: number;
}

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

export interface BallWsMessage extends BallRecord {
  type: "ball";
}

export interface CommentaryWsMessage {
  type: "commentary";
  match_id: string;
  seq: number;
  text: string;
}

export interface ChatWsMessage extends ChatMessageRecord {
  type: "chat";
}
