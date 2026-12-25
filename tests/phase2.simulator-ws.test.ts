import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  calculateRunRate,
  computeInningsSummary,
  formatOvers,
  type BallRecord,
} from "../server/src/modules/scoring/scoring.js";
import { MatchSimulator } from "../server/src/modules/simulator/simulator.js";
import { startTestServer, type TestContext } from "./helpers/testServer.js";

function waitForMessages<T extends { type?: string }>(
  ws: WebSocket,
  count: number,
  timeoutMs = 5000,
  typeFilter?: string
): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const received: T[] = [];
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error(`Timed out waiting for ${count} WS messages (got ${received.length})`));
    }, timeoutMs);

    const onMessage = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString()) as T;
      if (typeFilter && parsed.type !== typeFilter) {
        return;
      }
      received.push(parsed);
      if (received.length >= count) {
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve(received);
      }
    };

    ws.on("message", onMessage);
  });
}

function waitForCloseOrError(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("Expected WS upgrade rejection"));
    }, 5000);

    ws.on("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.on("open", () => {
      clearTimeout(timer);
      ws.close();
      reject(new Error("Expected WS upgrade to be rejected, but it opened"));
    });
    ws.on("error", () => {
      // Handled by unexpected-response.
    });
  });
}

describe("Phase 2: Scoring Unit Rules", () => {
  it("excludes wides and no-balls from legal balls and overs while adding their runs", () => {
    const balls: BallRecord[] = [
      {
        match_id: "demo",
        seq: 1,
        cycle: 1,
        innings: 1,
        over: 1,
        ball_no: 1,
        batter: "A",
        bowler: "B",
        runs_bat: 4,
        extras: 0,
        extra_type: null,
        wicket: false,
        legal: true,
        commentary: "",
      },
      {
        match_id: "demo",
        seq: 2,
        cycle: 1,
        innings: 1,
        over: 1,
        ball_no: 2,
        batter: "A",
        bowler: "B",
        runs_bat: 0,
        extras: 1,
        extra_type: "wide",
        wicket: false,
        legal: false,
        commentary: "",
      },
      {
        match_id: "demo",
        seq: 3,
        cycle: 1,
        innings: 1,
        over: 1,
        ball_no: 3,
        batter: "A",
        bowler: "B",
        runs_bat: 2,
        extras: 1,
        extra_type: "noball",
        wicket: false,
        legal: false,
        commentary: "",
      },
      {
        match_id: "demo",
        seq: 4,
        cycle: 1,
        innings: 1,
        over: 1,
        ball_no: 4,
        batter: "A",
        bowler: "B",
        runs_bat: 0,
        extras: 1,
        extra_type: "legbye",
        wicket: false,
        legal: true,
        commentary: "",
      },
      {
        match_id: "demo",
        seq: 5,
        cycle: 1,
        innings: 1,
        over: 1,
        ball_no: 5,
        batter: "A",
        bowler: "B",
        runs_bat: 0,
        extras: 0,
        extra_type: null,
        wicket: true,
        legal: true,
        commentary: "",
      },
    ];

    const summary = computeInningsSummary(balls, 1, "IND", "AUS");
    expect(summary.runs).toBe(9); // 4 + 1 + (2+1) + 1 + 0
    expect(summary.legalBalls).toBe(3); // excludes wide and noball
    expect(summary.overs).toBe("0.3");
    expect(summary.wickets).toBe(1);
    expect(summary.runRate).toBe(18); // 9 / (3/6) = 18
    expect(summary.batters[0].runs).toBe(6);
    expect(summary.batters[0].balls).toBe(4); // wide excluded, noball/legbye/legal included
    expect(summary.batters[0].out).toBe(true);
    expect(summary.bowlers[0].runsConceded).toBe(8); // legbye excluded
    expect(summary.bowlers[0].wides).toBe(1);
    expect(summary.bowlers[0].noBalls).toBe(1);
    expect(summary.bowlers[0].wickets).toBe(1);
    expect(formatOvers(14)).toBe("2.2");
    expect(calculateRunRate(10, 0)).toBe(0);
  });
});

describe("Phase 2: Simulator, Matches/Balls API & WebSocket", () => {
  let ctx: TestContext;
  let adminToken: string;

  beforeAll(async () => {
    ctx = await startTestServer({
      outcomeGenerator: () => ({
        runsBat: 1,
        extras: 0,
        extraType: null,
        wicket: false,
        legal: true,
      }),
    });

    const loginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: ctx.adminEmail,
        password: ctx.adminPassword,
      }),
    });
    const loginBody = (await loginRes.json()) as { token: string };
    adminToken = loginBody.token;
  });

  afterAll(async () => {
    await ctx.close();
  });

  it("GET /api/matches is public and returns the demo match", async () => {
    const res = await fetch(`${ctx.baseUrl}/api/matches`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { matches: Array<{ id: string; cycle: number; next_seq: number }> };
    expect(body.matches.length).toBeGreaterThanOrEqual(1);
    expect(body.matches.find((m) => m.id === "demo")).toBeDefined();
  });

  it("admin POST /simulate bowls and saves before broadcasting; balls API filters by since", async () => {
    let dbCountAtBroadcast = 0;
    const unsubscribe = ctx.simulator.onBallCommitted(async (delivery) => {
      const { rows } = await ctx.pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM balls WHERE match_id = 'demo' AND seq = $1",
        [delivery.ball.seq]
      );
      dbCountAtBroadcast = Number(rows[0].count);
    });

    for (let i = 1; i <= 3; i += 1) {
      const simRes = await fetch(`${ctx.baseUrl}/api/matches/demo/simulate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(simRes.status).toBe(200);
      const body = (await simRes.json()) as { ball: BallRecord };
      expect(body.ball.seq).toBe(i);
      expect(body.ball.cycle).toBe(1);
      expect(dbCountAtBroadcast).toBe(1);
    }

    unsubscribe();

    const allRes = await fetch(`${ctx.baseUrl}/api/matches/demo/balls?since=0`);
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { balls: BallRecord[] };
    expect(allBody.balls.map((b) => b.seq)).toEqual([1, 2, 3]);

    const sinceRes = await fetch(`${ctx.baseUrl}/api/matches/demo/balls?since=1`);
    expect(sinceRes.status).toBe(200);
    const sinceBody = (await sinceRes.json()) as { balls: BallRecord[] };
    expect(sinceBody.balls.map((b) => b.seq)).toEqual([2, 3]);

    const badSinceRes = await fetch(`${ctx.baseUrl}/api/matches/demo/balls?since=-2`);
    expect(badSinceRes.status).toBe(400);

    const missingMatchRes = await fetch(`${ctx.baseUrl}/api/matches/nope/balls?since=0`);
    expect(missingMatchRes.status).toBe(404);
  });

  it("WS replays missed balls since=<seq> and streams live balls with increasing integer seq", async () => {
    const ws = new WebSocket(`${ctx.wsUrl}?matchId=demo&since=1`);
    const initialPromise = waitForMessages<{ type: string; seq: number }>(ws, 2, 5000, "ball");

    const initial = await initialPromise;
    expect(initial.map((m) => [m.type, m.seq])).toEqual([
      ["ball", 2],
      ["ball", 3],
    ]);

    const livePromise = waitForMessages<{ type: string; seq: number }>(ws, 2, 5000, "ball");
    await ctx.simulator.bowlDelivery("demo");
    await ctx.simulator.bowlDelivery("demo");

    const live = await livePromise;
    expect(live.map((m) => [m.type, m.seq])).toEqual([
      ["ball", 4],
      ["ball", 5],
    ]);

    ws.close();
  });

  it("WS rejects missing matchId, unknown matchId, and disallowed Origin", async () => {
    expect(await waitForCloseOrError(`${ctx.wsUrl}?since=0`)).toBe(400);
    expect(await waitForCloseOrError(`${ctx.wsUrl}?matchId=missing&since=0`)).toBe(404);
    expect(
      await waitForCloseOrError(`${ctx.wsUrl}?matchId=demo&since=0`, {
        Origin: "https://evil.example",
      })
    ).toBe(403);
  });

  it("resumes from database on restart and increments cycle without resetting seq", async () => {
    const restartedSimulator = new MatchSimulator(ctx.pool, {
      outcomeGenerator: () => ({
        runsBat: 0,
        extras: 0,
        extraType: null,
        wicket: true,
        legal: true,
      }),
    });

    // Previous test ended at seq 5, cycle 1, innings 1.
    const next = await restartedSimulator.bowlDelivery("demo");
    expect(next.ball.seq).toBe(6);
    expect(next.ball.cycle).toBe(1);
    expect(next.ball.innings).toBe(1);
    expect(next.ball.wicket).toBe(true);

    // 9 more wickets finish innings 1 (total 10 wickets).
    for (let i = 0; i < 9; i += 1) {
      await restartedSimulator.bowlDelivery("demo");
    }

    // Next 10 wickets finish innings 2 (total 10 wickets).
    let lastInn2 = await restartedSimulator.bowlDelivery("demo");
    expect(lastInn2.ball.innings).toBe(2);
    for (let i = 0; i < 9; i += 1) {
      lastInn2 = await restartedSimulator.bowlDelivery("demo");
    }
    expect(lastInn2.score.status).toBe("completed");
    const lastSeqBeforeRollover = lastInn2.ball.seq;

    // Next delivery starts cycle 2 while seq keeps incrementing.
    const cycle2Ball = await restartedSimulator.bowlDelivery("demo");
    expect(cycle2Ball.ball.cycle).toBe(2);
    expect(cycle2Ball.ball.innings).toBe(1);
    expect(cycle2Ball.ball.seq).toBe(lastSeqBeforeRollover + 1);
  });
});
