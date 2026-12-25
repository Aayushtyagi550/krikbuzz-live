import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createLlmClient, type LlmClient } from "../server/src/modules/ai/llm.js";
import { isAbusiveByWordFilter } from "../server/src/modules/chat/chat.service.js";
import { startTestServer, type TestContext } from "./helpers/testServer.js";

describe("Phase 5: Moderation Word Filter & LLM Timeout Fallback (Unit)", () => {
  it("catches profanity and obfuscations without flagging innocent cricket words", () => {
    expect(isAbusiveByWordFilter("What a classic shot from Virat!")).toBe(false);
    expect(isAbusiveByWordFilter("Pass the bat, great class act")).toBe(false);
    expect(isAbusiveByWordFilter("you are an idiot")).toBe(true);
    expect(isAbusiveByWordFilter("f*ck this match")).toBe(true);
    expect(isAbusiveByWordFilter("sh1t bowling")).toBe(true);
  });

  it("returns null safely when LLM key is missing or provider times out/errors", async () => {
    const disabled = createLlmClient({ provider: "gemini", apiKey: "" });
    expect(disabled.enabled).toBe(false);
    expect(await disabled.generateText("hi")).toBeNull();

    const failing = createLlmClient({
      provider: "groq",
      apiKey: "fake-key",
      fetchFn: async () => new Response("rate limited", { status: 429 }),
    });
    expect(await failing.generateText("hi")).toBeNull();

    const slow = createLlmClient({
      provider: "gemini",
      apiKey: "fake-key",
      timeoutMs: 30,
      fetchFn: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    expect(await slow.generateText("hi")).toBeNull();
  });
});

describe("Phase 5: Chat Rate Limit, Abuse 422, Async Commentary & Ask (AI Off)", () => {
  let ctx: TestContext;
  let fanToken: string;
  let fan2Token: string;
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
    return ((await res.json()) as { token: string }).token;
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
    fanToken = await signup("chatter1@example.com", "Ravi");
    fan2Token = await signup("chatter2@example.com", "Meera");
  });

  afterAll(async () => {
    await ctx.close();
  });

  it("allows 5 chat messages in 10 seconds and blocks the 6th with 429", async () => {
    for (let i = 1; i <= 5; i += 1) {
      const res = await fetch(`${ctx.baseUrl}/api/matches/demo/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${fanToken}`,
        },
        body: JSON.stringify({ text: `Go India! Message ${i}` }),
      });
      expect(res.status).toBe(201);
    }

    const sixth = await fetch(`${ctx.baseUrl}/api/matches/demo/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${fanToken}`,
      },
      body: JSON.stringify({ text: "Message 6 should be blocked" }),
    });
    expect(sixth.status).toBe(429);
  });

  it("blocks abusive chat messages with 422 before saving or broadcasting", async () => {
    const ws = new WebSocket(`${ctx.wsUrl}?matchId=demo&since=0`);
    const wsEvents: Array<{ type: string; text?: string }> = [];
    await new Promise<void>((resolve) => ws.once("open", resolve));
    ws.on("message", (raw) => wsEvents.push(JSON.parse(raw.toString())));

    const abuseRes = await fetch(`${ctx.baseUrl}/api/matches/demo/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${fan2Token}`,
      },
      body: JSON.stringify({ text: "You are an idiot" }),
    });
    expect(abuseRes.status).toBe(422);

    const listRes = await fetch(`${ctx.baseUrl}/api/matches/demo/chat`);
    const listBody = (await listRes.json()) as { messages: Array<{ text: string }> };
    expect(listBody.messages.some((m) => m.text.includes("idiot"))).toBe(false);
    expect(wsEvents.some((e) => e.type === "chat" && e.text?.includes("idiot"))).toBe(false);

    ws.close();
  });

  it("runs match and sends async template commentary over WS even with AI off", async () => {
    const ws = new WebSocket(`${ctx.wsUrl}?matchId=demo&since=0`);
    await new Promise<void>((resolve) => ws.once("open", resolve));

    const events: Array<{ type: string; seq?: number; text?: string }> = [];
    const commentaryReceived = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for commentary event")), 4000);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; seq?: number; text?: string };
        events.push(msg);
        if (msg.type === "commentary" && msg.seq === 1) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    outcomeQueue.push(
      { runsBat: 4, extras: 0, extraType: null, wicket: false, legal: true },
      { runsBat: 6, extras: 0, extraType: null, wicket: false, legal: true },
      { runsBat: 0, extras: 0, extraType: null, wicket: true, legal: true }
    );
    await ctx.simulator.bowlDelivery("demo");
    await ctx.simulator.bowlDelivery("demo");
    await ctx.simulator.bowlDelivery("demo");

    await commentaryReceived;
    const comm1 = events.find((e) => e.type === "commentary" && e.seq === 1);
    expect(comm1?.text).toMatch(/FOUR!/);
    ws.close();
  });

  it("Ask the match answers from computed current-cycle stats with claimId and refuses unsupported questions", async () => {
    const scoreRes = await fetch(`${ctx.baseUrl}/api/matches/demo/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "What is the current score?" }),
    });
    expect(scoreRes.status).toBe(200);
    const scoreBody = (await scoreRes.json()) as {
      answer: string;
      claimId: string | null;
      ball_seqs: number[];
    };
    expect(scoreBody.answer).toContain("IND are 10/1 in 0.3 overs");
    expect(scoreBody.claimId).toEqual(expect.any(String));
    expect(scoreBody.ball_seqs).toEqual([1, 2, 3]);

    const topRes = await fetch(`${ctx.baseUrl}/api/matches/demo/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "Who is the top scorer?" }),
    });
    const topBody = (await topRes.json()) as { answer: string; claimId: string | null };
    expect(topBody.answer).toContain("Rohit Sharma");
    expect(topBody.answer).toContain("10 runs");
    expect(topBody.claimId).toEqual(expect.any(String));

    const rrRes = await fetch(`${ctx.baseUrl}/api/matches/demo/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "What is the run rate?" }),
    });
    const rrBody = (await rrRes.json()) as { answer: string };
    expect(rrBody.answer).toContain("20.00");

    const predictRes = await fetch(`${ctx.baseUrl}/api/matches/demo/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "Who will win this match?" }),
    });
    const predictBody = (await predictRes.json()) as { answer: string; claimId: string | null };
    expect(predictBody.answer.toLowerCase()).toContain("not supported");
    expect(predictBody.claimId).toBeNull();
  });
});

describe("Phase 5: LLM Moderation & Classifier Integration (Mocked LLM)", () => {
  let ctx: TestContext;
  let fanToken: string;

  beforeAll(async () => {
    const mockLlm: LlmClient = {
      enabled: true,
      async generateText(prompt) {
        if (prompt.includes("Classify this live cricket fan chat message")) {
          return prompt.includes("subtle harassment") ? "ABUSIVE" : "SAFE";
        }
        if (prompt.includes("Classify the cricket question")) {
          return JSON.stringify({ type: "score", subject: null });
        }
        return "Smashing cover drive from the middle of the bat!";
      },
    };
    ctx = await startTestServer(
      {
        outcomeGenerator: () => ({
          runsBat: 4,
          extras: 0,
          extraType: null,
          wicket: false,
          legal: true,
        }),
      },
      { llm: mockLlm }
    );
    const res = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "llmfan@example.com", password: "password123", name: "Kiran" }),
    });
    fanToken = ((await res.json()) as { token: string }).token;
  });

  afterAll(async () => {
    await ctx.close();
  });

  it("blocks LLM-flagged abuse with 422 while template-computing stats even if LLM tries to classify", async () => {
    await ctx.simulator.bowlDelivery("demo");

    const blocked = await fetch(`${ctx.baseUrl}/api/matches/demo/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: "this is subtle harassment" }),
    });
    expect(blocked.status).toBe(422);

    const ask = await fetch(`${ctx.baseUrl}/api/matches/demo/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "tell me how the batting team is doing" }),
    });
    const askBody = (await ask.json()) as { answer: string; claimId: string };
    expect(askBody.answer).toContain("IND are 4/0 in 0.1 overs");
    expect(askBody.claimId).toEqual(expect.any(String));
  });
});
