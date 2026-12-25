import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runsToBucket, scorePrediction } from "../server/src/modules/predictions/predictions.service.js";
import { startTestServer, type TestContext } from "./helpers/testServer.js";

describe("Phase 4: Predictions Scoring Rules (Unit)", () => {
  it("scores 10 exact, 3 neighbouring, 0 otherwise", () => {
    expect(runsToBucket(0)).toBe("0-5");
    expect(runsToBucket(5)).toBe("0-5");
    expect(runsToBucket(6)).toBe("6-10");
    expect(runsToBucket(10)).toBe("6-10");
    expect(runsToBucket(11)).toBe("11+");

    expect(scorePrediction("0-5", 4)).toBe(10);
    expect(scorePrediction("6-10", 4)).toBe(3);
    expect(scorePrediction("11+", 4)).toBe(0);

    expect(scorePrediction("6-10", 8)).toBe(10);
    expect(scorePrediction("0-5", 8)).toBe(3);
    expect(scorePrediction("11+", 8)).toBe(3);

    expect(scorePrediction("11+", 15)).toBe(10);
    expect(scorePrediction("6-10", 15)).toBe(3);
    expect(scorePrediction("0-5", 15)).toBe(0);
  });
});

describe("Phase 4: Predictions API, Locking, Voiding & Leaderboard", () => {
  let ctx: TestContext;
  let fanAToken: string;
  let fanBToken: string;
  let fanCToken: string;
  let outcomeQueue: Array<{
    runsBat: number;
    extras: number;
    extraType: string | null;
    wicket: boolean;
    legal: boolean;
  }> = [];

  async function signup(email: string, name: string): Promise<string> {
    const res = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "password123", name }),
    });
    const body = (await res.json()) as { token: string };
    return body.token;
  }

  beforeAll(async () => {
    ctx = await startTestServer({
      outcomeGenerator: () =>
        outcomeQueue.shift() ?? {
          runsBat: 1,
          extras: 0,
          extraType: null,
          wicket: false,
          legal: true,
        },
    });
    fanAToken = await signup("fana@example.com", "Asha");
    fanBToken = await signup("fanb@example.com", "Bharat");
    fanCToken = await signup("fanc@example.com", "Chitra");
  });

  afterAll(async () => {
    await ctx.close();
  });

  it("rejects unauthenticated and invalid prediction requests", async () => {
    const unauth = await fetch(`${ctx.baseUrl}/api/matches/demo/predictions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ innings: 1, over: 1, bucket: "0-5" }),
    });
    expect(unauth.status).toBe(401);

    const badBucket = await fetch(`${ctx.baseUrl}/api/matches/demo/predictions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${fanAToken}`,
      },
      body: JSON.stringify({ innings: 1, over: 1, bucket: "100+" }),
    });
    expect(badBucket.status).toBe(400);

    const badOver = await fetch(`${ctx.baseUrl}/api/matches/demo/predictions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${fanAToken}`,
      },
      body: JSON.stringify({ innings: 1, over: 21, bucket: "0-5" }),
    });
    expect(badOver.status).toBe(400);
  });

  it("accepts picks before over starts, rejects duplicate picks, and locks on first delivery (even a wide)", async () => {
    const pickA = await fetch(`${ctx.baseUrl}/api/matches/demo/predictions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${fanAToken}`,
      },
      body: JSON.stringify({ innings: 1, over: 1, bucket: "6-10" }),
    });
    expect(pickA.status).toBe(201);

    // Duplicate pick for same user/match/cycle/innings/over rejected
    const dupA = await fetch(`${ctx.baseUrl}/api/matches/demo/predictions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${fanAToken}`,
      },
      body: JSON.stringify({ innings: 1, over: 1, bucket: "0-5" }),
    });
    expect(dupA.status).toBe(409);

    // Other fans pick over 1 too
    await fetch(`${ctx.baseUrl}/api/matches/demo/predictions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${fanBToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: "0-5" }),
    });
    await fetch(`${ctx.baseUrl}/api/matches/demo/predictions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${fanCToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: "11+" }),
    });

    // Also predict over 5 (will be voided when innings 1 ends early!)
    const voidPick = await fetch(`${ctx.baseUrl}/api/matches/demo/predictions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${fanAToken}` },
      body: JSON.stringify({ innings: 1, over: 5, bucket: "0-5" }),
    });
    expect(voidPick.status).toBe(201);

    // First delivery is a wide (illegal ball, still locks over 1!)
    outcomeQueue.push({
      runsBat: 0,
      extras: 1,
      extraType: "wide",
      wicket: false,
      legal: false,
    });
    await ctx.simulator.bowlDelivery("demo");

    // Late pick by Fan C for over 2? Wait: over 1 is locked, over 2 still open!
    const lateOver1 = await fetch(`${ctx.baseUrl}/api/matches/demo/predictions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${fanCToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: "6-10" }),
    });
    expect(lateOver1.status).toBe(409);

    const openOver2 = await fetch(`${ctx.baseUrl}/api/matches/demo/predictions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${fanCToken}` },
      body: JSON.stringify({ innings: 1, over: 2, bucket: "0-5" }),
    });
    expect(openOver2.status).toBe(201);

    // Finish over 1 with 6 legal balls totalling 7 runs + 1 wide = 8 total runs -> bucket '6-10'.
    outcomeQueue.push(
      { runsBat: 4, extras: 0, extraType: null, wicket: false, legal: true },
      { runsBat: 1, extras: 0, extraType: null, wicket: false, legal: true },
      { runsBat: 1, extras: 0, extraType: null, wicket: false, legal: true },
      { runsBat: 1, extras: 0, extraType: null, wicket: false, legal: true },
      { runsBat: 0, extras: 0, extraType: null, wicket: false, legal: true },
      { runsBat: 0, extras: 0, extraType: null, wicket: false, legal: true }
    );
    for (let i = 0; i < 6; i += 1) {
      await ctx.simulator.bowlDelivery("demo");
    }

    // Check leaderboard (public, no auth required!)
    const lbRes = await fetch(`${ctx.baseUrl}/api/matches/demo/leaderboard`);
    expect(lbRes.status).toBe(200);
    const lbBody = (await lbRes.json()) as {
      leaderboard: Array<{ name: string; points: number; rank: number; email?: string }>;
    };
    expect(lbBody.leaderboard).toHaveLength(3);
    expect(lbBody.leaderboard[0]).toMatchObject({ rank: 1, name: "Asha", points: 10 });
    expect(lbBody.leaderboard[0].email).toBeUndefined();
    expect(lbBody.leaderboard[1]).toMatchObject({ rank: 2, name: "Bharat", points: 3 });
    expect(lbBody.leaderboard[2]).toMatchObject({ rank: 3, name: "Chitra", points: 3 });

    // End innings 1 in over 2 with 10 wickets so over 5 never starts -> Asha's over 5 pick is voided!
    for (let i = 0; i < 10; i += 1) {
      outcomeQueue.push({
        runsBat: 0,
        extras: 0,
        extraType: null,
        wicket: true,
        legal: true,
      });
      await ctx.simulator.bowlDelivery("demo");
    }

    const myPredsRes = await fetch(`${ctx.baseUrl}/api/matches/demo/predictions/me`, {
      headers: { Authorization: `Bearer ${fanAToken}` },
    });
    const myPreds = (await myPredsRes.json()) as {
      predictions: Array<{ over: number; status: string; points: number | null }>;
    };
    const over1 = myPreds.predictions.find((p) => p.over === 1);
    const over5 = myPreds.predictions.find((p) => p.over === 5);
    expect(over1?.status).toBe("scored");
    expect(over1?.points).toBe(10);
    expect(over5?.status).toBe("void");
    expect(over5?.points).toBeNull();

    // Predict innings 1 over 10 after innings 1 ended -> rejected 409.
    const lateInnings1 = await fetch(`${ctx.baseUrl}/api/matches/demo/predictions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${fanBToken}` },
      body: JSON.stringify({ innings: 1, over: 10, bucket: "0-5" }),
    });
    expect(lateInnings1.status).toBe(409);
  });
});
