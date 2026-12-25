import type { BallRecord } from "./types";

export interface BallMergeResult {
  balls: BallRecord[];
  lastContiguousSeq: number;
  maxSeq: number;
  hasGap: boolean;
}

/**
 * Merges incoming balls into descending display order while tracking the highest
 * contiguous sequence number so transient gap-refetch failures never hide a missing ball.
 */
export function mergeBallsWithGapCheck(
  existing: BallRecord[],
  incoming: BallRecord[],
  maxStored = 80
): BallMergeResult {
  const bySeq = new Map<number, BallRecord>();
  for (const ball of existing) bySeq.set(ball.seq, ball);
  for (const ball of incoming) bySeq.set(ball.seq, ball);

  const ascSeqs = Array.from(bySeq.keys()).sort((a, b) => a - b);
  const maxSeq = ascSeqs[ascSeqs.length - 1] ?? 0;

  let lastContiguousSeq = ascSeqs[0] ?? 0;
  let hasGap = false;
  for (let i = 1; i < ascSeqs.length; i += 1) {
    if (ascSeqs[i] === lastContiguousSeq + 1) {
      lastContiguousSeq = ascSeqs[i];
    } else if (ascSeqs[i] > lastContiguousSeq + 1) {
      hasGap = true;
      break;
    }
  }

  const desc = Array.from(bySeq.values())
    .sort((a, b) => b.seq - a.seq)
    .slice(0, maxStored);

  return {
    balls: desc,
    lastContiguousSeq,
    maxSeq,
    hasGap,
  };
}

export function computeReconnectDelayMs(attempt: number, randomValue = Math.random()): number {
  const cappedAttempt = Math.min(Math.max(0, attempt), 6);
  const baseDelay = Math.min(1000 * 2 ** cappedAttempt, 15_000);
  const jitter = Math.floor(Math.max(0, Math.min(0.9999, randomValue)) * 500);
  return baseDelay + jitter;
}
