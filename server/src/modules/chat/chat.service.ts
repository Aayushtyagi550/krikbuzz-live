import type { Pool } from "pg";
import { AppError } from "../../middleware/errorHandler.js";
import type { LlmClient } from "../ai/llm.js";
import type { ChatWsMessage, WsHub } from "../ws/ws.hub.js";

const BANNED_WORDS = [
  "fuck",
  "shit",
  "bitch",
  "bastard",
  "asshole",
  "motherfucker",
  "cunt",
  "dickhead",
  "slut",
  "whore",
  "idiot",
  "moron",
  "stupid",
  "loser",
  "hate you",
  "kill yourself",
  "kys",
  "die",
  "scam",
  "mc",
  "bc",
  "chutiya",
  "madarchod",
  "bhenchod",
  "harami",
  "gandu",
];

const LEET_MAP: Record<string, string> = {
  "0": "o",
  "1": "i",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  "@": "a",
  "$": "s",
  "!": "i",
  "*": "",
};

function normalizeForFilter(input: string): string {
  const lowered = input.toLowerCase();
  let mapped = "";
  for (const ch of lowered) {
    mapped += LEET_MAP[ch] ?? ch;
  }
  return mapped
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/(.)\1{2,}/g, "$1$1")
    .replace(/\s+/g, " ")
    .trim();
}

const BANNED_PATTERNS = [
  /\bf[\W_]*[u*]?[\W_]*c[\W_]*k\b/i,
  /\bs[\W_]*h[\W_]*[i1!*][\W_]*t\b/i,
  /\bb[\W_]*[i1!*][\W_]*t[\W_]*c[\W_]*h\b/i,
];

export function isAbusiveByWordFilter(text: string): boolean {
  if (BANNED_PATTERNS.some((re) => re.test(text))) {
    return true;
  }
  const normalized = normalizeForFilter(text);
  const padded = ` ${normalized} `;
  for (const term of BANNED_WORDS) {
    if (padded.includes(` ${term} `)) {
      return true;
    }
  }
  return false;
}

const RATE_LIMIT_MAX_MESSAGES = 5;
const RATE_LIMIT_WINDOW_MS = 10_000;

export interface ChatMessageRecord {
  id: string;
  user_id: string;
  user_name: string;
  match_id: string;
  text: string;
  created_at: string;
}

export class ChatService {
  private readonly timestampsByUser = new Map<string, number[]>();

  constructor(
    private readonly pool: Pool,
    private readonly llm: LlmClient,
    private readonly wsHub: WsHub,
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  private checkAndRecordRateLimit(userId: string): boolean {
    const now = this.nowFn();
    const recent = (this.timestampsByUser.get(userId) ?? []).filter(
      (ts) => now - ts < RATE_LIMIT_WINDOW_MS
    );
    if (recent.length >= RATE_LIMIT_MAX_MESSAGES) {
      this.timestampsByUser.set(userId, recent);
      return false;
    }
    recent.push(now);
    this.timestampsByUser.set(userId, recent);
    return true;
  }

  private async isAbusive(text: string): Promise<boolean> {
    // Word filter runs first and remains the fallback if the LLM is off, fails, or times out.
    if (isAbusiveByWordFilter(text)) {
      return true;
    }

    if (!this.llm.enabled) {
      return false;
    }

    const verdict = await this.llm.generateText(
      `Classify this live cricket fan chat message as SAFE or ABUSIVE (harassment, slurs, threats, severe profanity, hate speech). Reply with one word only.\nMessage: ${text}`,
      "Reply strictly with SAFE or ABUSIVE."
    );
    if (!verdict) {
      return false;
    }
    return verdict.trim().toUpperCase().startsWith("ABUSIVE");
  }

  async postMessage(
    matchId: string,
    user: { id: string; name: string },
    text: string
  ): Promise<ChatMessageRecord> {
    const { rows: matchRows } = await this.pool.query<{ id: string }>(
      "SELECT id FROM matches WHERE id = $1",
      [matchId]
    );
    if (!matchRows[0]) {
      throw new AppError(404, "Match not found");
    }

    if (!this.checkAndRecordRateLimit(user.id)) {
      throw new AppError(429, "Rate limit exceeded: max 5 messages per 10 seconds");
    }

    const abusive = await this.isAbusive(text);
    if (abusive) {
      throw new AppError(422, "Message rejected by moderation");
    }

    const { rows } = await this.pool.query<{
      id: string;
      user_id: string;
      match_id: string;
      text: string;
      created_at: Date;
    }>(
      `INSERT INTO chat_messages (user_id, match_id, text)
       VALUES ($1, $2, $3)
       RETURNING id, user_id, match_id, text, created_at`,
      [user.id, matchId, text]
    );

    const saved = rows[0];
    const message: ChatMessageRecord = {
      id: saved.id,
      user_id: saved.user_id,
      user_name: user.name,
      match_id: saved.match_id,
      text: saved.text,
      created_at: saved.created_at.toISOString(),
    };

    const wsPayload: ChatWsMessage = {
      type: "chat",
      ...message,
    };
    this.wsHub.broadcastChat(wsPayload);

    return message;
  }

  async listRecentMessages(matchId: string, limit = 50): Promise<ChatMessageRecord[]> {
    const { rows: matchRows } = await this.pool.query<{ id: string }>(
      "SELECT id FROM matches WHERE id = $1",
      [matchId]
    );
    if (!matchRows[0]) {
      throw new AppError(404, "Match not found");
    }

    const safeLimit = Math.min(Math.max(1, limit), 100);
    const { rows } = await this.pool.query<{
      id: string;
      user_id: string;
      user_name: string;
      match_id: string;
      text: string;
      created_at: Date;
    }>(
      `SELECT c.id, c.user_id, u.name AS user_name, c.match_id, c.text, c.created_at
       FROM chat_messages c
       INNER JOIN users u ON u.id = c.user_id
       WHERE c.match_id = $1
       ORDER BY c.created_at DESC
       LIMIT $2`,
      [matchId, safeLimit]
    );

    return rows.reverse().map((row) => ({
      id: row.id,
      user_id: row.user_id,
      user_name: row.user_name,
      match_id: row.match_id,
      text: row.text,
      created_at: row.created_at.toISOString(),
    }));
  }
}
