import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not acquire free port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

let startedPgDir: string | null = null;

export async function setup(): Promise<void> {
  if (process.env.TEST_DATABASE_URL) {
    return;
  }

  const port = await getFreePort();
  const pgDir = path.join(os.tmpdir(), `krikbuzz-test-pg-${process.pid}-${Date.now()}`);
  startedPgDir = pgDir;

  execFileSync("initdb", ["-D", pgDir, "-U", "postgres", "-A", "trust", "--no-locale", "-E", "UTF8"], {
    stdio: "ignore",
  });

  // Use stdio: "ignore" so the background postgres.exe daemon does not inherit stdout/stderr pipes and block execFileSync.
  execFileSync(
    "pg_ctl",
    ["-D", pgDir, "-l", path.join(pgDir, "postgres.log"), "-o", `-p ${port} -h 127.0.0.1`, "-w", "start"],
    { stdio: "ignore" }
  );

  const adminPool = new Pool({
    connectionString: `postgres://postgres@127.0.0.1:${port}/postgres`,
  });
  try {
    await adminPool.query("CREATE DATABASE krikbuzz_test");
  } finally {
    await adminPool.end();
  }

  process.env.TEST_DATABASE_URL = `postgres://postgres@127.0.0.1:${port}/krikbuzz_test`;
}

export async function teardown(): Promise<void> {
  if (!startedPgDir) {
    return;
  }
  const pgDir = startedPgDir;
  startedPgDir = null;

  try {
    execFileSync("pg_ctl", ["-D", pgDir, "-m", "immediate", "stop"], {
      stdio: "ignore",
    });
  } catch {
    // Best-effort shutdown in teardown.
  }

  await fs.rm(pgDir, { recursive: true, force: true });
}
