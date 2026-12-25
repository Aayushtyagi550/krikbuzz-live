import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { computeReconnectDelayMs, mergeBallsWithGapCheck } from "../web/src/lib/ballStream.js";
import type { BallRecord } from "../web/src/lib/types.js";
import { WsHub } from "../server/src/modules/ws/ws.hub.js";
import { startTestServer, type TestContext } from "./helpers/testServer.js";

interface BallFrame extends BallRecord {
  type: "ball";
}

class TrackingClient {
  ws: WebSocket;
  readonly received: BallFrame[] = [];
  readonly receivedAt = new Map<number, number>();
  readonly duplicates: number[] = [];
  private readonly seen = new Set<number>();

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string; seq?: number };
      if (msg.type !== "ball" || typeof msg.seq !== "number") return;
      const frame = msg as BallFrame;
      if (this.seen.has(frame.seq)) {
        this.duplicates.push(frame.seq);
      } else {
        this.seen.add(frame.seq);
        this.receivedAt.set(frame.seq, Date.now());
      }
      this.received.push(frame);
    });
  }

  waitOpen(timeoutMs = 5000): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS open timeout")), timeoutMs);
      this.ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  reconnect(url: string): void {
    this.ws = new WebSocket(url);
    this.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string; seq?: number };
      if (msg.type !== "ball" || typeof msg.seq !== "number") return;
      const frame = msg as BallFrame;
      if (this.seen.has(frame.seq)) {
        this.duplicates.push(frame.seq);
      } else {
        this.seen.add(frame.seq);
        this.receivedAt.set(frame.seq, Date.now());
      }
      this.received.push(frame);
    });
  }

  get lastSeq(): number {
    return this.received.length > 0 ? this.received[this.received.length - 1].seq : 0;
  }

  waitForSeq(targetSeq: number, timeoutMs = 5000): Promise<void> {
    if (this.seen.has(targetSeq)) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const interval = setInterval(() => {
        if (this.seen.has(targetSeq)) {
          clearInterval(interval);
          clearTimeout(timer);
          resolve();
        }
      }, 10);
      const timer = setTimeout(() => {
        clearInterval(interval);
        reject(new Error(`Client timed out waiting for seq ${targetSeq} (last=${this.lastSeq})`));
      }, timeoutMs);
    });
  }

  close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }
}

function makeStubBall(seq: number): BallRecord {
  return {
    match_id: "demo",
    seq,
    cycle: 1,
    innings: 1,
    over: 1,
    ball_no: seq,
    batter: "Virat Kohli",
    bowler: "Mitchell Starc",
    runs_bat: 1,
    extras: 0,
    extra_type: null,
    wicket: false,
    legal: true,
    commentary: "",
  };
}

describe("Phase 3: Client Gap Check & Reconnect Backoff", () => {
  it("detects gaps, deduplicates seqs, and tracks contiguous seq", () => {
    const merged = mergeBallsWithGapCheck(
      [makeStubBall(1), makeStubBall(2)],
      [makeStubBall(2), makeStubBall(4)]
    );
    expect(merged.hasGap).toBe(true);
    expect(merged.lastContiguousSeq).toBe(2);
    expect(merged.maxSeq).toBe(4);
    expect(merged.balls.map((b) => b.seq)).toEqual([4, 2, 1]);

    const healed = mergeBallsWithGapCheck(merged.balls, [makeStubBall(3)]);
    expect(healed.hasGap).toBe(false);
    expect(healed.lastContiguousSeq).toBe(4);
    expect(healed.balls.map((b) => b.seq)).toEqual([4, 3, 2, 1]);
  });

  it("applies capped exponential backoff with random jitter", () => {
    expect(computeReconnectDelayMs(0, 0)).toBe(1000);
    expect(computeReconnectDelayMs(0, 0.5)).toBe(1250);
    expect(computeReconnectDelayMs(10, 0.99)).toBe(15495);
  });
});

describe("Phase 3: 50-Client Load Test, Replay Storm & Heartbeat", () => {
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

  it("delivers every live ball to 50 concurrent clients within 1s and replays with zero gaps after reconnect", async () => {
    // Seed 5 initial balls before clients connect.
    for (let i = 0; i < 5; i += 1) {
      await ctx.simulator.bowlDelivery("demo");
    }

    const clientCount = 50;
    const clients = Array.from(
      { length: clientCount },
      () => new TrackingClient(`${ctx.wsUrl}?matchId=demo&since=0`)
    );

    await Promise.all(clients.map((c) => c.waitOpen()));
    await Promise.all(clients.map((c) => c.waitForSeq(5)));

    // Bowl 10 live balls and measure max delivery latency across all 50 x 10 = 500 frames.
    const sentAt = new Map<number, number>();
    const unsubscribe = ctx.simulator.onBallCommitted((delivery) => {
      sentAt.set(delivery.ball.seq, Date.now());
    });

    for (let i = 6; i <= 15; i += 1) {
      await ctx.simulator.bowlDelivery("demo");
      await Promise.all(clients.map((c) => c.waitForSeq(i)));
    }

    let maxLatencyMs = 0;
    for (const client of clients) {
      for (let seq = 6; seq <= 15; seq += 1) {
        const latency = (client.receivedAt.get(seq) ?? Infinity) - (sentAt.get(seq) ?? 0);
        if (latency > maxLatencyMs) {
          maxLatencyMs = latency;
        }
      }
      expect(client.duplicates).toEqual([]);
      expect(client.received.map((b) => b.seq)).toEqual(
        Array.from({ length: 15 }, (_, idx) => idx + 1)
      );
    }
    expect(maxLatencyMs).toBeLessThan(1000);

    // Disconnect half the clients (25), bowl 8 balls while disconnected, then reconnect during a live burst.
    const reconnecting = clients.slice(0, 25);
    await Promise.all(reconnecting.map((c) => c.close()));

    for (let i = 16; i <= 23; i += 1) {
      await ctx.simulator.bowlDelivery("demo");
    }

    // Reconnect all 25 concurrently with since=15 while bowling 24..28 simultaneously!
    const reconnectPromises = reconnecting.map((c) => {
      c.reconnect(`${ctx.wsUrl}?matchId=demo&since=${c.lastSeq}`);
      return c.waitOpen();
    });
    const burstPromise = (async () => {
      for (let i = 24; i <= 28; i += 1) {
        await ctx.simulator.bowlDelivery("demo");
      }
    })();

    await Promise.all([...reconnectPromises, burstPromise]);
    await Promise.all(clients.map((c) => c.waitForSeq(28)));

    const expectedSeqs = Array.from({ length: 28 }, (_, idx) => idx + 1);
    for (const client of clients) {
      expect(client.duplicates).toEqual([]);
      expect(client.received.map((b) => b.seq)).toEqual(expectedSeqs);
    }

    unsubscribe();
    await Promise.all(clients.map((c) => c.close()));
  });

  it("drops dead sockets that do not reply to heartbeat pings", async () => {
    const http = await import("node:http");
    const server = http.createServer();
    const hbHub = new WsHub(ctx.pool, {
      allowedOrigins: ["http://localhost:3000"],
      heartbeatIntervalMs: 80,
    });
    hbHub.attach(server);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;

    const deadSocket = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=999`, {
      autoPong: false,
    } as WebSocket.ClientOptions);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Expected heartbeat to drop dead socket")), 3000);
      deadSocket.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });

    expect(hbHub.getClientCount("demo")).toBe(0);

    await hbHub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
