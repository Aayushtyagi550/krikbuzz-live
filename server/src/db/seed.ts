import bcrypt from "bcrypt";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { loadConfig } from "../config/env.js";
import { createPool } from "./pool.js";

export interface SeedOptions {
  adminEmail: string;
  adminPassword: string;
  adminName: string;
}

export async function seedDatabase(pool: Pool, opts: SeedOptions): Promise<void> {
  const email = opts.adminEmail.trim().toLowerCase();
  const name = opts.adminName.trim();
  const password = opts.adminPassword;

  if (!email) {
    throw new Error("ADMIN_EMAIL is required for seeding");
  }
  if (!password || password.length < 6) {
    throw new Error("ADMIN_PASSWORD must be at least 6 characters");
  }
  if (!name) {
    throw new Error("ADMIN_NAME is required for seeding");
  }

  const passwordHash = await bcrypt.hash(password, 10);

  await pool.query(
    `INSERT INTO users (email, password_hash, name, role)
     VALUES ($1, $2, $3, 'admin')
     ON CONFLICT (email) DO UPDATE
       SET password_hash = EXCLUDED.password_hash,
           name = EXCLUDED.name,
           role = 'admin'`,
    [email, passwordHash, name]
  );

  await pool.query(
    `INSERT INTO matches (id, status, cycle, next_seq, title, team_a, team_b)
     VALUES ('demo', 'live', 1, 1, 'IND vs AUS · T20 Demo', 'IND', 'AUS')
     ON CONFLICT (id) DO NOTHING`
  );
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl, config.databaseSsl);
  seedDatabase(pool, {
    adminEmail: config.adminEmail,
    adminPassword: config.adminPassword,
    adminName: config.adminName,
  })
    .then(() => {
      console.log(`Seeded admin (${config.adminEmail}) and demo match ('demo')`);
    })
    .catch((err) => {
      console.error("Seed failed:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
