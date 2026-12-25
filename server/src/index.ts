import http from "node:http";
import { createApp } from "./app.js";
import { loadConfig } from "./config/env.js";
import { runMigrations } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { seedDatabase } from "./db/seed.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, config.databaseSsl);

  await runMigrations(pool);
  if (config.adminPassword.length >= 6) {
    await seedDatabase(pool, {
      adminEmail: config.adminEmail,
      adminPassword: config.adminPassword,
      adminName: config.adminName,
    });
  } else {
    // Always ensure the 'demo' match exists even if ADMIN_PASSWORD is managed separately.
    await pool.query(
      `INSERT INTO matches (id, status, cycle, next_seq, title, team_a, team_b)
       VALUES ('demo', 'live', 1, 1, 'IND vs AUS · T20 Demo', 'IND', 'AUS')
       ON CONFLICT (id) DO NOTHING`
    );
  }

  const { app, simulator, wsHub } = createApp({ pool, config });
  const server = http.createServer(app);
  wsHub.attach(server);

  server.listen(config.port, () => {
    console.log(`Krikbuzz server listening on port ${config.port}`);
    simulator.start();
    console.log("Match simulator started (2500ms interval)");
  });

  const shutdown = async () => {
    simulator.stop();
    await wsHub.close();
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
