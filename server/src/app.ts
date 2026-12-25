import cors from "cors";
import express, { type Express } from "express";
import type { Pool } from "pg";
import type { AppConfig } from "./config/env.js";
import { checkDbHealth } from "./db/pool.js";
import { createAuthMiddleware } from "./middleware/auth.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { createAuthRouter } from "./modules/auth/auth.routes.js";
import { AuthService } from "./modules/auth/auth.service.js";
import { createMatchesRouter } from "./modules/matches/matches.routes.js";

export interface AppDependencies {
  pool: Pool;
  config: Pick<AppConfig, "webOrigins" | "jwtSecret" | "jwtExpiresIn">;
}

export function createApp({ pool, config }: AppDependencies): Express {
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

  const authService = new AuthService(pool, config.jwtSecret, config.jwtExpiresIn);
  const authMiddleware = createAuthMiddleware(authService);

  app.use("/api/auth", createAuthRouter(authService, authMiddleware));
  app.use("/api/matches", createMatchesRouter(pool, authMiddleware));

  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  app.use(errorHandler);

  return app;
}
