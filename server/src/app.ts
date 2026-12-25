import cors from "cors";
import express, { type Express } from "express";
import type { Pool } from "pg";
import type { AppConfig } from "./config/env.js";
import { checkDbHealth } from "./db/pool.js";
import { createAuthMiddleware } from "./middleware/auth.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { createAskRouter } from "./modules/ai/ask.routes.js";
import { AskService } from "./modules/ai/ask.js";
import { CommentaryService } from "./modules/ai/commentary.js";
import { createLlmClient, type LlmClient } from "./modules/ai/llm.js";
import { createSummaryRouter } from "./modules/ai/summary.routes.js";
import { SummaryService } from "./modules/ai/summary.js";
import { createAuthRouter } from "./modules/auth/auth.routes.js";
import { AuthService } from "./modules/auth/auth.service.js";
import { createChatRouter } from "./modules/chat/chat.routes.js";
import { ChatService } from "./modules/chat/chat.service.js";
import { createDrsRouter } from "./modules/drs/drs.routes.js";
import { DrsService } from "./modules/drs/drs.service.js";
import { createMatchesRouter } from "./modules/matches/matches.routes.js";
import { createPredictionsRouter } from "./modules/predictions/predictions.routes.js";
import { PredictionsService } from "./modules/predictions/predictions.service.js";
import { MatchSimulator } from "./modules/simulator/simulator.js";
import { createRealtimeBus } from "./modules/ws/realtimeBus.js";
import { WsHub } from "./modules/ws/ws.hub.js";

export interface AppDependencies {
  pool: Pool;
  config: Pick<AppConfig, "webOrigins" | "jwtSecret" | "jwtExpiresIn"> &
    Partial<
      Pick<AppConfig, "llmProvider" | "llmApiKey" | "llmModel" | "llmTimeoutMs" | "redisUrl">
    >;
  simulator?: MatchSimulator;
  wsHub?: WsHub;
  llm?: LlmClient;
}

export interface CreatedApp {
  app: Express;
  simulator: MatchSimulator;
  wsHub: WsHub;
}

export function createApp({ pool, config, simulator, wsHub, llm }: AppDependencies): CreatedApp {
  const app = express();

  const allowedOrigins = new Set(config.webOrigins);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.has(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization"],
    })
  );

  app.use(express.json({ limit: "256kb" }));

  app.get("/api/health", async (_req, res) => {
    const dbOk = await checkDbHealth(pool);
    if (!dbOk) {
      res.status(503).json({ status: "error" });
      return;
    }
    res.status(200).json({ status: "ok" });
  });

  const activeWsHub =
    wsHub ??
    new WsHub(pool, {
      allowedOrigins: config.webOrigins,
      bus: createRealtimeBus(config.redisUrl),
    });

  const activeLlm =
    llm ??
    createLlmClient({
      provider: config.llmProvider ?? "gemini",
      apiKey: config.llmApiKey ?? "",
      model: config.llmModel,
      timeoutMs: config.llmTimeoutMs,
    });

  const commentaryService = new CommentaryService(pool, activeLlm, activeWsHub);
  const askService = new AskService(pool, activeLlm);
  const summaryService = new SummaryService(pool, activeLlm);
  const drsService = new DrsService(pool);
  const chatService = new ChatService(pool, activeLlm, activeWsHub);
  const predictionsService = new PredictionsService(pool);

  const activeSimulator = simulator ?? new MatchSimulator(pool);
  activeSimulator.onBallCommitted(async (delivery) => {
    activeWsHub.broadcastBall(delivery.ball);
    commentaryService.scheduleForBall(delivery.ball);
    await predictionsService.settleAfterDelivery(delivery);
  });

  const authService = new AuthService(pool, config.jwtSecret, config.jwtExpiresIn);
  const authMiddleware = createAuthMiddleware(authService);

  app.use("/api/auth", createAuthRouter(authService, authMiddleware));
  app.use("/api/matches", createMatchesRouter(pool, authMiddleware, activeSimulator));
  app.use("/api/matches", createPredictionsRouter(predictionsService, authMiddleware));
  app.use("/api/matches", createChatRouter(chatService, authMiddleware));
  app.use("/api/matches", createAskRouter(askService));
  app.use("/api/matches", createSummaryRouter(summaryService));
  app.use("/api/matches", createDrsRouter(drsService, authMiddleware));

  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  app.use(errorHandler);

  return {
    app,
    simulator: activeSimulator,
    wsHub: activeWsHub,
  };
}
