import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LlmClient } from "../server/src/modules/ai/llm.js";
import {
  RedisPubSubBus,
  type RedisClientLike,
} from "../server/src/modules/ws/realtimeBus.js";
import type { WsOutgoingMessage } from "../server/src/modules/ws/ws.hub.js";
import { startTestServer, type TestContext } from "./helpers/testServer.js";

function createFakeRedisPair() {
  const listeners = new Map<string, Array<(channel: string, payload: string) => void>>();

  const makeClient = (): RedisClientLike => ({
    async publish(channel, message) {
      const subs = listeners.get(channel) ?? [];
      for (const listener of subs) listener(channel, message);
      return subs.length;
    },
    async subscribe(channel) {
      return channel;
    },
    on(event, listener) {
      if (event === "message") {
        // Store per global bus channel after first subscribe via wildcard key.
        const list = listeners.get("krikbuzz:events") ?? [];
        list.push(listener);
        listeners.set("krikbuzz:events", list);
      }
    },
    async quit() {
      return "OK";
    },
  });

  return { makeClient };
}

describe("Phase 9 (G1): Optional Redis Pub/Sub Scaling Bus", () => {
  it("fans out events across sibling server instances while ignoring self-emitted envelopes", async () => {
    const broker = createFakeRedisPair();
    const busA = new RedisPubSubBus(broker.makeClient(), broker.makeClient(), {
      originId: "node-a",
    });
    const busB = new RedisPubSubBus(broker.makeClient(), broker.makeClient(), {
      originId: "node-b",
    });

    const receivedA: WsOutgoingMessage[] = [];
    const receivedB: WsOutgoingMessage[] = [];
    busA.subscribe((_matchId, msg) => receivedA.push(msg));
    busB.subscribe((_matchId, msg) => receivedB.push(msg));

    const ballMsg: WsOutgoingMessage = {
      type: "ball",
      match_id: "demo",
      seq: 42,
      cycle: 1,
      innings: 1,
      over: 7,
      ball_no: 6,
      batter: "Virat Kohli",
      bowler: "Pat Cummins",
      runs_bat: 4,
      extras: 0,
      extra_type: null,
      wicket: false,
      legal: true,
      commentary: "FOUR!",
    };

    await busA.publish("demo", ballMsg);

    expect(receivedA).toHaveLength(0); // Self envelope skipped!
    expect(receivedB).toHaveLength(1); // Sibling instance receives event!
    expect(receivedB[0]).toMatchObject({ type: "ball", seq: 42 });

    await busA.close();
    await busB.close();
  });
});

describe("Phase 9 (G2): Innings Summary API & Grounded AI Guardrail", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await startTestServer({
      outcomeGenerator: () => ({
        runsBat: 4,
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

  it("returns full batting/bowling scorecard and template-grounded summary with AI off", async () => {
    const emptyRes = await fetch(`${ctx.baseUrl}/api/matches/demo/summary`);
    expect(emptyRes.status).toBe(200);
    const emptyBody = (await emptyRes.json()) as {
      generatedBy: string;
      summaryText: string;
    };
    expect(emptyBody.generatedBy).toBe("template");
    expect(emptyBody.summaryText).toContain("No deliveries bowled");

    await ctx.simulator.bowlDelivery("demo");
    await ctx.simulator.bowlDelivery("demo");

    const res = await fetch(`${ctx.baseUrl}/api/matches/demo/summary`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      generatedBy: string;
      innings1: { runs: number; overs: string; batters: Array<{ name: string; runs: number }> };
      headlineFacts: string[];
      summaryText: string;
    };
    expect(body.generatedBy).toBe("template");
    expect(body.innings1.runs).toBe(8);
    expect(body.innings1.overs).toBe("0.2");
    expect(body.innings1.batters[0]).toMatchObject({ name: "Rohit Sharma", runs: 8 });
    expect(body.summaryText).toContain("IND 8/0 in 0.2 overs");
  });

  it("accepts non-numeric LLM narrative polish and rejects hallucinated digits from LLM", async () => {
    const goodLlm: LlmClient = {
      enabled: true,
      async generateText() {
        return "The batting side has seized early momentum with crisp boundary hitting.";
      },
    };
    const goodCtx = await startTestServer(
      {
        outcomeGenerator: () => ({
          runsBat: 4,
          extras: 0,
          extraType: null,
          wicket: false,
          legal: true,
        }),
      },
      { llm: goodLlm }
    );
    await goodCtx.simulator.bowlDelivery("demo");
    const goodRes = await fetch(`${goodCtx.baseUrl}/api/matches/demo/summary`);
    const goodBody = (await goodRes.json()) as { generatedBy: string; summaryText: string };
    expect(goodBody.generatedBy).toBe("llm");
    expect(goodBody.summaryText).toContain("early momentum");
    expect(goodBody.summaryText).toContain("IND 4/0 in 0.1 overs");
    await goodCtx.close();

    const hallucinatingLlm: LlmClient = {
      enabled: true,
      async generateText() {
        return "India raced to 999 runs without losing a wicket!";
      },
    };
    const badCtx = await startTestServer(
      {
        outcomeGenerator: () => ({
          runsBat: 1,
          extras: 0,
          extraType: null,
          wicket: false,
          legal: true,
        }),
      },
      { llm: hallucinatingLlm }
    );
    await badCtx.simulator.bowlDelivery("demo");
    const badRes = await fetch(`${badCtx.baseUrl}/api/matches/demo/summary`);
    const badBody = (await badRes.json()) as { generatedBy: string; summaryText: string };
    expect(badBody.generatedBy).toBe("template");
    expect(badBody.summaryText).not.toContain("999");
    await badCtx.close();
  });
});
