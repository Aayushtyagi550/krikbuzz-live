import type http from "node:http";
import type { Socket } from "node:net";
import type { Pool } from "pg";
import { WebSocket, WebSocketServer } from "ws";
import type { BallRecord } from "../scoring/scoring.js";
import { InMemoryBus, type RealtimeBus } from "./realtimeBus.js";

export interface BallWsMessage extends BallRecord {
  type: "ball";
}

export interface CommentaryWsMessage {
  type: "commentary";
  match_id: string;
  seq: number;
  text: string;
}

export interface ChatWsMessage {
  type: "chat";
  id: string;
  match_id: string;
  user_id: string;
  user_name: string;
  text: string;
  created_at: string;
}

export type WsOutgoingMessage = BallWsMessage | CommentaryWsMessage | ChatWsMessage;

interface ClientState {
  socket: WebSocket;
  matchId: string;
  replaying: boolean;
  lastSentSeq: number;
  buffer: WsOutgoingMessage[];
  isAlive: boolean;
}

export interface WsHubOptions {
  allowedOrigins: string[];
  heartbeatIntervalMs?: number;
  bus?: RealtimeBus;
}

function parseSince(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") {
    return 0;
  }
  if (!/^\d+$/.test(raw.trim())) {
    return null;
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function rejectUpgrade(socket: Socket, statusCode: number, reason: string): void {
  socket.write(
    `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${reason}`
  );
  socket.destroy();
}

export class WsHub {
  private readonly wss: WebSocketServer;
  private readonly clientsByMatch = new Map<string, Set<ClientState>>();
  private readonly allowedOrigins: Set<string>;
  private readonly heartbeatIntervalMs: number;
  private readonly bus: RealtimeBus;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private upgradeHandler:
    | ((req: http.IncomingMessage, socket: Socket, head: Buffer) => void)
    | null = null;
  private attachedServer: http.Server | null = null;

  constructor(private readonly pool: Pool, options: WsHubOptions) {
    this.wss = new WebSocketServer({ noServer: true });
    this.allowedOrigins = new Set(options.allowedOrigins);
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;
    this.bus = options.bus ?? new InMemoryBus();
    this.bus.subscribe((matchId, message) => {
      this.deliverLocal(matchId, message);
    });
  }

  attach(server: http.Server): void {
    this.attachedServer = server;
    this.upgradeHandler = (req, socket, head) => {
      void this.handleUpgrade(req, socket, head);
    };
    server.on("upgrade", this.upgradeHandler);

    this.heartbeatTimer = setInterval(() => {
      this.runHeartbeat();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.attachedServer && this.upgradeHandler) {
      this.attachedServer.off("upgrade", this.upgradeHandler);
      this.attachedServer = null;
      this.upgradeHandler = null;
    }

    for (const set of this.clientsByMatch.values()) {
      for (const client of set) {
        client.socket.terminate();
      }
      set.clear();
    }
    this.clientsByMatch.clear();

    await this.bus.close();

    return new Promise((resolve) => {
      this.wss.close(() => resolve());
    });
  }

  getClientCount(matchId?: string): number {
    if (matchId !== undefined) {
      return this.clientsByMatch.get(matchId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.clientsByMatch.values()) {
      total += set.size;
    }
    return total;
  }

  broadcastBall(ball: BallRecord): void {
    const message: BallWsMessage = {
      type: "ball",
      ...ball,
    };
    this.broadcastToMatch(ball.match_id, message);
  }

  broadcastCommentary(matchId: string, seq: number, text: string): void {
    const message: CommentaryWsMessage = {
      type: "commentary",
      match_id: matchId,
      seq,
      text,
    };
    this.broadcastToMatch(matchId, message);
  }

  broadcastChat(message: ChatWsMessage): void {
    this.broadcastToMatch(message.match_id, message);
  }

  private broadcastToMatch(matchId: string, message: WsOutgoingMessage): void {
    this.deliverLocal(matchId, message);
    void this.bus.publish(matchId, message);
  }

  private deliverLocal(matchId: string, message: WsOutgoingMessage): void {
    const clients = this.clientsByMatch.get(matchId);
    if (!clients || clients.size === 0) {
      return;
    }

    const serialized = JSON.stringify(message);

    for (const client of clients) {
      if (client.socket.readyState !== WebSocket.OPEN) {
        continue;
      }

      // Section 5 replay rule: buffer live messages while replaying missed balls from Postgres.
      if (client.replaying) {
        client.buffer.push(message);
        continue;
      }

      if (message.type === "ball") {
        if (message.seq <= client.lastSentSeq) {
          continue;
        }
        client.lastSentSeq = message.seq;
      }

      client.socket.send(serialized);
    }
  }

  private runHeartbeat(): void {
    for (const [matchId, clients] of this.clientsByMatch.entries()) {
      for (const client of clients) {
        if (!client.isAlive) {
          clients.delete(client);
          client.socket.terminate();
          continue;
        }
        client.isAlive = false;
        if (client.socket.readyState === WebSocket.OPEN) {
          client.socket.ping();
        }
      }
      if (clients.size === 0) {
        this.clientsByMatch.delete(matchId);
      }
    }
  }

  private async handleUpgrade(
    req: http.IncomingMessage,
    socket: Socket,
    head: Buffer
  ): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }

    if (url.pathname !== "/ws") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    const origin = req.headers.origin?.replace(/\/+$/, "");
    if (origin && !this.allowedOrigins.has(origin)) {
      rejectUpgrade(socket, 403, "Forbidden Origin");
      return;
    }

    const matchId = url.searchParams.get("matchId")?.trim();
    if (!matchId) {
      rejectUpgrade(socket, 400, "matchId is required");
      return;
    }

    const since = parseSince(url.searchParams.get("since"));
    if (since === null) {
      rejectUpgrade(socket, 400, "since must be a non-negative integer");
      return;
    }

    try {
      const { rows } = await this.pool.query<{ id: string }>(
        "SELECT id FROM matches WHERE id = $1",
        [matchId]
      );
      if (!rows[0]) {
        rejectUpgrade(socket, 404, "Match not found");
        return;
      }
    } catch (err) {
      console.error("WS match lookup failed:", err);
      rejectUpgrade(socket, 500, "Internal Server Error");
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      void this.onConnection(ws, matchId, since);
    });
  }

  private async onConnection(
    ws: WebSocket,
    matchId: string,
    since: number
  ): Promise<void> {
    const client: ClientState = {
      socket: ws,
      matchId,
      replaying: true,
      lastSentSeq: since,
      buffer: [],
      isAlive: true,
    };

    // Step 1: Register socket immediately and buffer live deliveries.
    let matchClients = this.clientsByMatch.get(matchId);
    if (!matchClients) {
      matchClients = new Set();
      this.clientsByMatch.set(matchId, matchClients);
    }
    matchClients.add(client);

    const cleanup = () => {
      const set = this.clientsByMatch.get(matchId);
      if (!set) return;
      set.delete(client);
      if (set.size === 0) {
        this.clientsByMatch.delete(matchId);
      }
    };

    ws.on("pong", () => {
      client.isAlive = true;
    });
    ws.on("close", cleanup);
    ws.on("error", cleanup);

    try {
      // Step 2: Query and send balls with seq > since in ascending order.
      const { rows } = await this.pool.query<BallRecord>(
        `SELECT match_id, seq, cycle, innings, over, ball_no, batter, bowler,
                runs_bat, extras, extra_type, wicket, legal, commentary, created_at
         FROM balls
         WHERE match_id = $1 AND seq > $2
         ORDER BY seq ASC`,
        [matchId, since]
      );

      if (ws.readyState !== WebSocket.OPEN) {
        cleanup();
        return;
      }

      for (const ball of rows) {
        if (ball.seq <= client.lastSentSeq) {
          continue;
        }
        client.lastSentSeq = ball.seq;
        const payload: BallWsMessage = { type: "ball", ...ball };
        ws.send(JSON.stringify(payload));
      }

      // Step 3: Synchronously flush buffered live messages, skipping duplicate seqs, then stream live.
      const pending = client.buffer;
      client.buffer = [];
      for (const msg of pending) {
        if (ws.readyState !== WebSocket.OPEN) {
          cleanup();
          return;
        }
        if (msg.type === "ball") {
          if (msg.seq <= client.lastSentSeq) {
            continue;
          }
          client.lastSentSeq = msg.seq;
        }
        ws.send(JSON.stringify(msg));
      }
      client.replaying = false;
    } catch (err) {
      console.error("WS replay failed:", err);
      cleanup();
      ws.close(1011, "Replay failed");
    }
  }
}
