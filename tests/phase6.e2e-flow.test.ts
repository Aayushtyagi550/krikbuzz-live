import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startTestServer, type TestContext } from "./helpers/testServer.js";

describe("Phase 6: Full Contract Flow (E2E)", () => {
  let ctx: TestContext;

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
  });

  afterAll(async () => {
    await ctx.close();
  });

  it("completes signup, login, match list, WS live ball, predict, score, leaderboard, chat, and ask", async () => {
    const health = await fetch(`${ctx.baseUrl}/api/health`);
    expect(await health.json()).toEqual({ status: "ok" });

    // Signup fan
    const fanSignup = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "phonefan@example.com",
        password: "password123",
        name: "Phone Fan",
      }),
    });
    expect(fanSignup.status).toBe(201);
    const { token: fanToken } = (await fanSignup.json()) as { token: string };

    // Admin login
    const adminLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: ctx.adminEmail, password: ctx.adminPassword }),
    });
    const { token: adminToken } = (await adminLogin.json()) as { token: string };

    // Public match list
    const matchesRes = await fetch(`${ctx.baseUrl}/api/matches`);
    expect(matchesRes.status).toBe(200);
    const { matches } = (await matchesRes.json()) as { matches: Array<{ id: string }> };
    expect(matches.some((m) => m.id === "demo")).toBe(true);

    // Fan predicts over 1 as 6-10 (exact: 6 singles = 6 runs -> 10 pts)
    const predRes = await fetch(`${ctx.baseUrl}/api/matches/demo/predictions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: "6-10" }),
    });
    expect(predRes.status).toBe(201);

    // Connect WS before bowling
    const ws = new WebSocket(`${ctx.wsUrl}?matchId=demo&since=0`);
    await new Promise<void>((resolve) => ws.once("open", resolve));
    const ballSeqs: number[] = [];
    const receivedChat: string[] = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type: string; seq?: number; text?: string };
      if (msg.type === "ball" && typeof msg.seq === "number") ballSeqs.push(msg.seq);
      if (msg.type === "chat" && msg.text) receivedChat.push(msg.text);
    });

    // Admin bowls 6 balls (complete over 1)
    for (let i = 0; i < 6; i += 1) {
      const sim = await fetch(`${ctx.baseUrl}/api/matches/demo/simulate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(sim.status).toBe(200);
    }

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Did not receive 6 balls")), 4000);
      const iv = setInterval(() => {
        if (ballSeqs.length >= 6) {
          clearInterval(iv);
          clearTimeout(timer);
          resolve();
        }
      }, 15);
    });
    expect(ballSeqs).toEqual([1, 2, 3, 4, 5, 6]);

    // Check leaderboard
    const lbRes = await fetch(`${ctx.baseUrl}/api/matches/demo/leaderboard`);
    const lb = (await lbRes.json()) as { leaderboard: Array<{ name: string; points: number }> };
    expect(lb.leaderboard[0]).toMatchObject({ name: "Phone Fan", points: 10 });

    // Send chat and confirm WS broadcast
    const chatRes = await fetch(`${ctx.baseUrl}/api/matches/demo/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: "Great first over!" }),
    });
    expect(chatRes.status).toBe(201);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    expect(receivedChat).toContain("Great first over!");

    // Ask the match
    const askRes = await fetch(`${ctx.baseUrl}/api/matches/demo/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "What is the current score?" }),
    });
    expect(askRes.status).toBe(200);
    const ask = (await askRes.json()) as { answer: string; claimId: string };
    expect(ask.answer).toContain("IND are 6/0 in 1.0 overs");
    expect(ask.claimId).toEqual(expect.any(String));

    ws.close();
  });
});
