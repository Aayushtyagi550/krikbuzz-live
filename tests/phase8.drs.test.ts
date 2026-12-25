import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestServer, type TestContext } from "./helpers/testServer.js";

describe("Phase 8: DRS Claim Verification, Review Budget & Demo Wrong Mode", () => {
  let ctx: TestContext;
  let fanToken: string;
  let adminToken: string;

  beforeAll(async () => {
    ctx = await startTestServer({
      outcomeGenerator: () => ({
        runsBat: 2,
        extras: 0,
        extraType: null,
        wicket: false,
        legal: true,
      }),
    });

    const fanRes = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "drsfan@example.com", password: "password123", name: "DRS Fan" }),
    });
    fanToken = ((await fanRes.json()) as { token: string }).token;

    const adminRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: ctx.adminEmail, password: ctx.adminPassword }),
    });
    adminToken = ((await adminRes.json()) as { token: string }).token;
  });

  afterAll(async () => {
    await ctx.close();
  });

  it("restricts demo wrong claim creation to admin users", async () => {
    await ctx.simulator.bowlDelivery("demo");
    await ctx.simulator.bowlDelivery("demo");

    const unauth = await fetch(`${ctx.baseUrl}/api/matches/demo/drs/demo-wrong`, {
      method: "POST",
    });
    expect(unauth.status).toBe(401);

    const fanTry = await fetch(`${ctx.baseUrl}/api/matches/demo/drs/demo-wrong`, {
      method: "POST",
      headers: { Authorization: `Bearer ${fanToken}` },
    });
    expect(fanTry.status).toBe(403);
  });

  it("demonstrates both overturned (retains review) and upheld (uses review up to 2/innings) verdicts", async () => {
    // Ask real score at seq 2 (IND 4/0 in 0.2 ov).
    const askRes = await fetch(`${ctx.baseUrl}/api/matches/demo/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "What is the current score?" }),
    });
    const realClaim = (await askRes.json()) as { claimId: string; ball_seqs: number[] };
    expect(realClaim.ball_seqs).toEqual([1, 2]);

    // Admin creates an intentionally wrong claim at seq 2.
    const wrongRes = await fetch(`${ctx.baseUrl}/api/matches/demo/drs/demo-wrong`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(wrongRes.status).toBe(201);
    const wrongClaim = (await wrongRes.json()) as { claimId: string; isDemoWrong: boolean };
    expect(wrongClaim.isDemoWrong).toBe(true);

    // Bowl 2 MORE balls (seq 3, 4) to confirm DRS only uses balls up to the claim's latest seq (2)!
    await ctx.simulator.bowlDelivery("demo");
    await ctx.simulator.bowlDelivery("demo");

    // 1. Challenge wrong claim -> OVERTURNED, review RETAINED (remaining stays 2!)
    const overturnedRes = await fetch(`${ctx.baseUrl}/api/matches/demo/drs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${fanToken}`,
      },
      body: JSON.stringify({ claimId: wrongClaim.claimId }),
    });
    expect(overturnedRes.status).toBe(200);
    const overturned = (await overturnedRes.json()) as {
      verdict: string;
      reviewsUsed: number;
      reviewsRemaining: number;
      supportingBalls: Array<{ seq: number }>;
    };
    expect(overturned.verdict).toBe("overturned");
    expect(overturned.reviewsUsed).toBe(0);
    expect(overturned.reviewsRemaining).toBe(2);
    expect(overturned.supportingBalls.map((b) => b.seq)).toEqual([1, 2]);

    // 2. Challenge real claim (captured at seq 2, even though seq 4 is now live) -> UPHELD, 1 review used!
    const upheld1Res = await fetch(`${ctx.baseUrl}/api/matches/demo/drs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${fanToken}`,
      },
      body: JSON.stringify({ claimId: realClaim.claimId }),
    });
    expect(upheld1Res.status).toBe(200);
    const upheld1 = (await upheld1Res.json()) as {
      verdict: string;
      reviewsUsed: number;
      reviewsRemaining: number;
      supportingBalls: Array<{ seq: number }>;
    };
    expect(upheld1.verdict).toBe("upheld");
    expect(upheld1.reviewsUsed).toBe(1);
    expect(upheld1.reviewsRemaining).toBe(1);
    expect(upheld1.supportingBalls.map((b) => b.seq)).toEqual([1, 2]);

    // 3. Challenge again -> UPHELD, 2nd review used (0 remaining).
    const upheld2Res = await fetch(`${ctx.baseUrl}/api/matches/demo/drs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${fanToken}`,
      },
      body: JSON.stringify({ claimId: realClaim.claimId }),
    });
    expect(upheld2Res.status).toBe(200);
    const upheld2 = (await upheld2Res.json()) as { reviewsUsed: number; reviewsRemaining: number };
    expect(upheld2.reviewsUsed).toBe(2);
    expect(upheld2.reviewsRemaining).toBe(0);

    // 4. 3rd review attempt in the same innings -> 409 rejected!
    const exhaustedRes = await fetch(`${ctx.baseUrl}/api/matches/demo/drs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${fanToken}`,
      },
      body: JSON.stringify({ claimId: wrongClaim.claimId }),
    });
    expect(exhaustedRes.status).toBe(409);
  });
});
