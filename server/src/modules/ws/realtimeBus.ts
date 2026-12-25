import crypto from "node:crypto";
import { Redis } from "ioredis";
import type { WsOutgoingMessage } from "./ws.hub.js";

export type BusMessageHandler = (matchId: string, message: WsOutgoingMessage) => void;

export interface RealtimeBus {
  readonly mode: "memory" | "redis";
  publish(matchId: string, message: WsOutgoingMessage): Promise<void>;
  subscribe(handler: BusMessageHandler): void;
  close(): Promise<void>;
}

export interface RedisClientLike {
  publish(channel: string, message: string): Promise<number>;
  subscribe(channel: string): Promise<unknown>;
  on(event: "message", listener: (channel: string, payload: string) => void): unknown;
  quit(): Promise<unknown>;
}

interface Envelope {
  originId: string;
  matchId: string;
  message: WsOutgoingMessage;
}

const DEFAULT_CHANNEL = "krikbuzz:events";

/**
 * Single-instance default bus: local WsHub already fans out synchronously,
 * so publish is a zero-overhead no-op.
 */
export class InMemoryBus implements RealtimeBus {
  readonly mode = "memory" as const;

  async publish(_matchId: string, _message: WsOutgoingMessage): Promise<void> {
    // Delivered locally in WsHub.
  }

  subscribe(_handler: BusMessageHandler): void {
    // No remote fan-out needed in single-instance mode.
  }

  async close(): Promise<void> {
    // Nothing to release.
  }
}

/**
 * Multi-instance Redis pub/sub bus (G1).
 * Publishes every local match event to Redis and forwards remote events from sibling
 * server instances into the local WsHub while ignoring self-emitted envelopes.
 */
export class RedisPubSubBus implements RealtimeBus {
  readonly mode = "redis" as const;
  private readonly originId: string;
  private readonly channel: string;
  private readonly handlers = new Set<BusMessageHandler>();
  private closed = false;

  constructor(
    private readonly publisher: RedisClientLike,
    private readonly subscriber: RedisClientLike,
    options: { channel?: string; originId?: string } = {}
  ) {
    this.channel = options.channel ?? DEFAULT_CHANNEL;
    this.originId = options.originId ?? crypto.randomUUID();

    this.subscriber.on("message", (channel, payload) => {
      if (channel !== this.channel || this.closed) return;
      try {
        const envelope = JSON.parse(payload) as Partial<Envelope>;
        if (
          !envelope ||
          envelope.originId === this.originId ||
          typeof envelope.matchId !== "string" ||
          !envelope.message
        ) {
          return;
        }
        for (const handler of this.handlers) {
          handler(envelope.matchId, envelope.message);
        }
      } catch {
        // Ignore malformed pub/sub frames.
      }
    });

    void this.subscriber.subscribe(this.channel).catch((err) => {
      console.error("Redis subscribe failed:", err);
    });
  }

  static fromUrl(redisUrl: string, channel = DEFAULT_CHANNEL): RedisPubSubBus {
    const pub = new Redis(redisUrl, { maxRetriesPerRequest: 2, lazyConnect: false });
    const sub = new Redis(redisUrl, { maxRetriesPerRequest: 2, lazyConnect: false });
    pub.on("error", (err: Error) => console.error("Redis publisher error:", err.message));
    sub.on("error", (err: Error) => console.error("Redis subscriber error:", err.message));
    return new RedisPubSubBus(pub, sub, { channel });
  }

  async publish(matchId: string, message: WsOutgoingMessage): Promise<void> {
    if (this.closed) return;
    const envelope: Envelope = { originId: this.originId, matchId, message };
    try {
      await this.publisher.publish(this.channel, JSON.stringify(envelope));
    } catch (err) {
      console.error("Redis publish error:", err);
    }
  }

  subscribe(handler: BusMessageHandler): void {
    this.handlers.add(handler);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.handlers.clear();
    await Promise.allSettled([this.publisher.quit(), this.subscriber.quit()]);
  }
}

export function createRealtimeBus(redisUrl: string | undefined): RealtimeBus {
  const trimmed = redisUrl?.trim();
  if (!trimmed) {
    return new InMemoryBus();
  }
  return RedisPubSubBus.fromUrl(trimmed);
}
