import { Pool } from "pg";

function shouldUseSsl(databaseUrl: string, forceSsl: boolean): boolean {
  if (databaseUrl.includes("sslmode=disable")) {
    return false;
  }
  if (forceSsl) {
    return true;
  }
  return (
    databaseUrl.includes("sslmode=require") ||
    databaseUrl.includes(".neon.tech") ||
    databaseUrl.includes(".supabase.co") ||
    databaseUrl.includes(".supabase.com")
  );
}

export function createPool(databaseUrl: string, forceSsl = false): Pool {
  const useSsl = shouldUseSsl(databaseUrl, forceSsl);
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  pool.on("error", (err) => {
    console.error("Unexpected PostgreSQL pool error:", err.message);
  });

  return pool;
}

export async function checkDbHealth(pool: Pool): Promise<boolean> {
  try {
    await pool.query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}
