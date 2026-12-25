import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedDatabase } from "../server/src/db/seed.js";
import { startTestServer, type TestContext } from "./helpers/testServer.js";

describe("Phase 1: Setup, DB, Auth, Health & Simulate Guard", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await startTestServer();
  });

  afterAll(async () => {
    await ctx.close();
  });

  it("GET /api/health returns { status: 'ok' }", async () => {
    const res = await fetch(`${ctx.baseUrl}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("POST /api/auth/signup creates a fan with bcrypt hash and rejects role escalation", async () => {
    const signupRes = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "  Virat.Fan@Example.com ",
        password: "supersecret1",
        name: "Virat Fan",
        role: "admin",
      }),
    });

    expect(signupRes.status).toBe(201);
    const body = (await signupRes.json()) as {
      token: string;
      user: { id: string; email: string; name: string; role: string; password_hash?: string };
    };

    expect(typeof body.token).toBe("string");
    expect(body.token.length).toBeGreaterThan(20);
    expect(body.user).toEqual({
      id: expect.any(String),
      email: "virat.fan@example.com",
      name: "Virat Fan",
      role: "fan",
    });
    expect(body.user.password_hash).toBeUndefined();

    // Verify bcrypt hash stored in Postgres
    const { rows } = await ctx.pool.query<{ password_hash: string; role: string }>(
      "SELECT password_hash, role FROM users WHERE id = $1",
      [body.user.id]
    );
    expect(rows[0].role).toBe("fan");
    expect(rows[0].password_hash).toMatch(/^\$2[aby]\$/);
    expect(rows[0].password_hash).not.toBe("supersecret1");

    // Duplicate email returns 409
    const dupRes = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "virat.fan@example.com",
        password: "anotherpassword",
        name: "Duplicate",
      }),
    });
    expect(dupRes.status).toBe(409);
  });

  it("POST /api/auth/signup validates inputs", async () => {
    const badRes = await fetch(`${ctx.baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "not-an-email",
        password: "123",
        name: "   ",
      }),
    });
    expect(badRes.status).toBe(400);
  });

  it("POST /api/auth/login authenticates valid user and rejects wrong password", async () => {
    const okRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "virat.fan@example.com",
        password: "supersecret1",
      }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { token: string; user: { role: string } };
    expect(okBody.user.role).toBe("fan");
    expect(typeof okBody.token).toBe("string");

    const badRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "virat.fan@example.com",
        password: "wrong-password",
      }),
    });
    expect(badRes.status).toBe(401);
  });

  it("POST /api/matches/demo/simulate returns 401 unauthenticated, 403 for fan, 200 for seeded admin", async () => {
    // 1. Unauthenticated -> 401
    const unauthRes = await fetch(`${ctx.baseUrl}/api/matches/demo/simulate`, {
      method: "POST",
    });
    expect(unauthRes.status).toBe(401);

    // 2. Fan login -> 403
    const fanLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "virat.fan@example.com",
        password: "supersecret1",
      }),
    });
    const { token: fanToken } = (await fanLogin.json()) as { token: string };

    const fanSimRes = await fetch(`${ctx.baseUrl}/api/matches/demo/simulate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${fanToken}` },
    });
    expect(fanSimRes.status).toBe(403);

    // 3. Seeded admin login -> 200
    const adminLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: ctx.adminEmail,
        password: ctx.adminPassword,
      }),
    });
    expect(adminLogin.status).toBe(200);
    const { token: adminToken, user: adminUser } = (await adminLogin.json()) as {
      token: string;
      user: { role: string };
    };
    expect(adminUser.role).toBe("admin");

    const adminSimRes = await fetch(`${ctx.baseUrl}/api/matches/demo/simulate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminSimRes.status).toBe(200);

    // Unknown match -> 404
    const missingSimRes = await fetch(`${ctx.baseUrl}/api/matches/missing-match/simulate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(missingSimRes.status).toBe(404);
  });

  it("Seed script is idempotent", async () => {
    await expect(
      seedDatabase(ctx.pool, {
        adminEmail: ctx.adminEmail,
        adminPassword: ctx.adminPassword,
        adminName: "Match Admin",
      })
    ).resolves.toBeUndefined();

    const { rows } = await ctx.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM matches WHERE id = 'demo'"
    );
    expect(rows[0].count).toBe("1");
  });

  it("CORS restricts Access-Control-Allow-Origin to configured web origin", async () => {
    const allowedRes = await fetch(`${ctx.baseUrl}/api/health`, {
      headers: { Origin: "http://localhost:3000" },
    });
    expect(allowedRes.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");

    const blockedRes = await fetch(`${ctx.baseUrl}/api/health`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(blockedRes.headers.get("access-control-allow-origin")).toBeNull();
  });
});
