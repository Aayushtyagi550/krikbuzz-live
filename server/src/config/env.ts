import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Load root .env if present (useful in local monorepo runs); falls back to process.env in cloud deployments.
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });
dotenv.config();

export interface AppConfig {
  port: number;
  nodeEnv: string;
  webOrigins: string[];
  databaseUrl: string;
  databaseSsl: boolean;
  jwtSecret: string;
  jwtExpiresIn: string;
  adminEmail: string;
  adminPassword: string;
  adminName: string;
  llmProvider: "gemini" | "groq";
  llmApiKey: string;
  llmModel: string;
  llmTimeoutMs: number;
  redisUrl: string;
}

function parseOrigins(raw: string | undefined): string[] {
  const value = raw?.trim() || "http://localhost:3000";
  return value
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const nodeEnv = overrides.nodeEnv ?? process.env.NODE_ENV ?? "development";
  const databaseUrl = overrides.databaseUrl ?? process.env.DATABASE_URL ?? "";
  const jwtSecret = overrides.jwtSecret ?? process.env.JWT_SECRET ?? "";

  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }
  if (!jwtSecret) {
    throw new Error("JWT_SECRET is required");
  }
  if (nodeEnv === "production" && jwtSecret.length < 16) {
    throw new Error("JWT_SECRET must be at least 16 characters in production");
  }

  return {
    port: overrides.port ?? Number(process.env.PORT ?? 4000),
    nodeEnv,
    webOrigins: overrides.webOrigins ?? parseOrigins(process.env.WEB_ORIGIN),
    databaseUrl,
    databaseSsl: overrides.databaseSsl ?? process.env.DATABASE_SSL === "true",
    jwtSecret,
    jwtExpiresIn: overrides.jwtExpiresIn ?? process.env.JWT_EXPIRES_IN ?? "7d",
    adminEmail: (overrides.adminEmail ?? process.env.ADMIN_EMAIL ?? "admin@krikbuzz.live").trim().toLowerCase(),
    adminPassword: overrides.adminPassword ?? process.env.ADMIN_PASSWORD ?? "",
    adminName: (overrides.adminName ?? process.env.ADMIN_NAME ?? "Match Admin").trim(),
    llmProvider:
      (overrides.llmProvider ?? (process.env.LLM_PROVIDER === "groq" ? "groq" : "gemini")),
    llmApiKey: (overrides.llmApiKey ?? process.env.LLM_API_KEY ?? "").trim(),
    llmModel: (overrides.llmModel ?? process.env.LLM_MODEL ?? "").trim(),
    llmTimeoutMs: overrides.llmTimeoutMs ?? Number(process.env.LLM_TIMEOUT_MS ?? 3500),
    redisUrl: (overrides.redisUrl ?? process.env.REDIS_URL ?? "").trim(),
  };
}
