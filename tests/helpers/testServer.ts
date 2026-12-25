import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Pool } from "pg";
import { createApp } from "../../server/src/app.js";
import { runMigrations } from "../../server/src/db/migrate.js";
import { createPool } from "../../server/src/db/pool.js";
import { seedDatabase } from "../../server/src/db/seed.js";

export interface TestContext {
  baseUrl: string;
  pool: Pool;
  adminEmail: string;
  adminPassword: string;
  close: () => Promise<void>;
}

export async function startTestServer(): Promise<TestContext> {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("TEST_DATABASE_URL is not configured");
  }

  const pool = createPool(databaseUrl, false);
  await runMigrations(pool);
  await pool.query(
    "TRUNCATE TABLE reviews, claims, chat_messages, predictions, balls, matches, users RESTART IDENTITY CASCADE"
  );

  const adminEmail = "admin@krikbuzz.live";
  const adminPassword = "admin-test-password";
  await seedDatabase(pool, {
    adminEmail,
    adminPassword,
    adminName: "Match Admin",
  });

  const app = createApp({
    pool,
    config: {
      webOrigins: ["http://localhost:3000"],
      jwtSecret: "test-jwt-secret-value-for-suite",
      jwtExpiresIn: "1d",
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    pool,
    adminEmail,
    adminPassword,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await pool.end();
    },
  };
}
