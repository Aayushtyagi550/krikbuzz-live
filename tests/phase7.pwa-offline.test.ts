import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  formatLastUpdated,
  loadScorecardSnapshot,
  saveScorecardSnapshot,
  type StorageLike,
} from "../web/src/lib/offlineCache.js";
import type { MatchInfo, MatchScoreSummary } from "../web/src/lib/types.js";

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe("Phase 7: Offline PWA Scorecard & Assets", () => {
  it("persists and restores the last scorecard snapshot with updatedAt timestamp", () => {
    const storage = createMemoryStorage();
    expect(loadScorecardSnapshot(storage)).toBeNull();

    const match: MatchInfo = {
      id: "demo",
      status: "live",
      cycle: 1,
      next_seq: 7,
      title: "IND vs AUS · T20 Demo",
      team_a: "IND",
      team_b: "AUS",
    };

    const innings1 = {
      innings: 1 as const,
      battingTeam: "IND",
      bowlingTeam: "AUS",
      runs: 12,
      wickets: 0,
      legalBalls: 6,
      overs: "1.0",
      runRate: 12,
      target: null,
      currentOver: 2,
      isComplete: false,
      batters: [],
      bowlers: [],
      recentBalls: [],
    };

    const score: MatchScoreSummary = {
      cycle: 1,
      currentInnings: 1,
      status: "live",
      resultText: null,
      lastSeq: 6,
      currentOver: 2,
      nextOverToPredict: 3,
      innings1,
      innings2: null,
      current: innings1,
    };

    const updatedAt = "2026-12-25T14:40:00.000Z";
    saveScorecardSnapshot(storage, { match, score, balls: [], updatedAt });

    const loaded = loadScorecardSnapshot(storage);
    expect(loaded).not.toBeNull();
    expect(loaded?.score.current.runs).toBe(12);
    expect(loaded?.updatedAt).toBe(updatedAt);
    expect(formatLastUpdated(updatedAt)).not.toBe("Not yet synced");
  });

  it("includes valid PWA manifest, icon, and service worker files", () => {
    const publicDir = path.resolve(process.cwd(), "../web/public");
    const manifest = JSON.parse(fs.readFileSync(path.join(publicDir, "manifest.json"), "utf8")) as {
      name: string;
      start_url: string;
      display: string;
      icons: Array<{ src: string }>;
    };
    expect(manifest.name).toBe("Krikbuzz Live");
    expect(manifest.start_url).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(fs.existsSync(path.join(publicDir, manifest.icons[0].src.replace(/^\//, "")))).toBe(true);

    const swSource = fs.readFileSync(path.join(publicDir, "sw.js"), "utf8");
    expect(swSource).toContain("SHELL_CACHE");
    expect(swSource).toContain("API_CACHE");
    expect(swSource).toContain("/api/matches/");
  });
});
