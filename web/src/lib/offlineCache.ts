import type { BallRecord, MatchInfo, MatchScoreSummary } from "./types";

export const SCORECARD_CACHE_KEY = "krikbuzz_scorecard_snapshot_v1";

export interface CachedScorecardSnapshot {
  match: MatchInfo;
  score: MatchScoreSummary;
  balls: BallRecord[];
  updatedAt: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function saveScorecardSnapshot(
  storage: StorageLike,
  snapshot: CachedScorecardSnapshot
): void {
  try {
    storage.setItem(SCORECARD_CACHE_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

export function loadScorecardSnapshot(storage: StorageLike): CachedScorecardSnapshot | null {
  try {
    const raw = storage.getItem(SCORECARD_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedScorecardSnapshot>;
    if (!parsed || !parsed.match || !parsed.score || !parsed.updatedAt) {
      return null;
    }
    return {
      match: parsed.match,
      score: parsed.score,
      balls: Array.isArray(parsed.balls) ? parsed.balls : [],
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}

export function formatLastUpdated(isoTimestamp: string | null): string {
  if (!isoTimestamp) return "Not yet synced";
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return isoTimestamp;
  return date.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}
