# Krikbuzz Live

Mobile-first real-time cricket match centre: live scoreboard, ball-by-ball feed, over predictions, leaderboard, moderated fan chat, template-backed **Ask the Match**, and **DRS** claim verification.

## Architecture

```
web/    Next.js (App Router) + TypeScript   (Vercel target)
server/ Node + Express + ws + TypeScript    (Single always-on instance)
tests/  Vitest unit, contract, e2e, and 50-client WS load tests
```

Server modules (`server/src/modules/`):
- `auth` — bcrypt password hashing, JWT Bearer auth, hardcoded `'fan'` role on signup, seeded `admin`
- `matches` — `GET /api/matches`, `GET /api/matches/:id`, `GET /api/matches/:id/balls?since=<seq>`, admin-only `POST /api/matches/:id/simulate`
- `scoring` — pure T20 rules (`overs` and `runRate` from legal balls only; wides/no-balls add runs without incrementing legal balls)
- `simulator` — DB-backed 2.5 s infinite T20 loop, resumes from Postgres on restart, increments `cycle` on each new match while `seq` never resets, saves before broadcasting
- `ws` — `WS /ws?matchId=<id>&since=<seq>` replay hub with heartbeat ping/pong, origin enforcement, and optional **Redis pub/sub** bus (`G1`, enabled automatically when `REDIS_URL` is set)
- `predictions` — `0-5`, `6-10`, `11+` picks, lock on first delivery of over, score (`10` exact / `3` neighbouring / `0`), void unstarted overs on innings end, public leaderboard
- `chat` — 5 messages / 10 s per user rate limit, word filter first with LLM moderation fallback (`422` abusive, `429` rate limited)
- `ai` — single `ai/llm.ts` wrapper (Gemini `gemini-flash-lite-latest` or Groq with `AbortController` timeout), async commentary (`{"type":"commentary","seq":n,"text":"..."}`), template-backed Ask the Match, and fact-grounded **Innings Summary** (`G2`, `GET /api/matches/:id/summary`)
- `drs` — verifiable claims + user reviews (2 per innings, retained when overturned) + admin-only demo wrong claim mode

## Required Setup Answers

### 1. How does a reconnecting fan get missed balls?
1. On WebSocket connect (`WS /ws?matchId=<id>&since=<seq>`), the server immediately registers the socket in **buffering mode** for that match so any live balls committed during replay are queued in order.
2. The server queries Postgres for all balls with `seq > since` ordered ascending and sends them in order while updating `lastSentSeq`.
3. Synchronously on the event loop, the server flushes the buffered live messages, skipping any ball with `seq <= lastSentSeq`, and switches the socket into live streaming mode.
4. On the client (`web/src/lib/ballStream.ts`), the app tracks `lastContiguousSeq`, deduplicates repeated `seq` values, refetches `GET /api/matches/:id/balls?since=<lastContiguousSeq>` whenever a gap is detected, and reconnects with capped exponential backoff plus random jitter.

### 2. How is the AI stopped from inventing stats?
- **All numbers are computed in TypeScript** directly from Postgres `balls` rows scoped to the current `cycle` (`evaluateClaimFromBalls` in `server/src/modules/ai/ask.ts`).
- **All numeric sentences are built from fixed code templates** (`score`, `top_scorer`, `batter_stats`, `bowler_figures`, `wickets`, `run_rate`, `recent_over`).
- **The LLM only classifies the question** into that fixed enum and extracts a candidate player name (and falls back cleanly to deterministic keyword/player matching if AI is off, times out, or hits quota limits).
- Unsupported questions (predictions, opinions, off-field data, or missing player data) receive a clear refusal without fabricating numbers.
- Commentary is generated asynchronously from a single delivery's JSON only and falls back to template commentary on error or timeout; the live ball path never awaits the LLM.

### 3. What breaks first at 100,000 fans?
- **Chat fan-out breaks first**: if 1% of 100,000 fans send 1 message every 10 seconds, that is ~100 msg/s × 100,000 sockets = **~10 million WebSocket deliveries/sec** on a single Node process, saturating CPU, JSON serialization, and egress bandwidth.
- Next bottlenecks: **single-server concurrent TCP/WS connection limits** (file descriptors & memory) and **reconnect storms** triggering bursts of Postgres replay queries (`seq > since`).
- **Mitigations** (to validate via load testing):
  - Run multiple stateless WS edge instances behind a load balancer with **Redis pub/sub** fan-out.
  - Batch, throttle, or sample live fan chat per room instead of 1:1 broadcast of every message.
  - Serve replays from a **recent-ball in-memory/Redis cache** instead of hitting Postgres on every reconnect.
  - Use **jittered exponential backoff** (already implemented client-side) to smooth reconnect spikes.

## API Contract

| Endpoint | Auth | Behaviour |
|---|---|---|
| `GET /api/health` | Public | `{ "status": "ok" }` |
| `POST /api/auth/signup` | Public | `{email,password,name}` → `201 { token, user }` (role always `'fan'`) |
| `POST /api/auth/login` | Public | `{email,password}` → `200 { token, user }` |
| `GET /api/matches` | Public | `{ matches: [...] }` with computed live scores |
| `GET /api/matches/:id` | Public | `{ match, score, updatedAt }` |
| `GET /api/matches/:id/balls?since=<seq>` | Public | `{ balls: [...] }` with `seq > since` ascending |
| `WS /ws?matchId=<id>&since=<seq>` | Public | JSON frames: `"type":"ball"` (increasing `seq`), `"type":"commentary"`, `"type":"chat"` |
| `POST /api/matches/:id/predictions` | Bearer | `{innings,over,bucket}` (`0-5`, `6-10`, `11+`); `409` if locked/duplicate |
| `GET /api/matches/:id/leaderboard` | Public | `{ leaderboard: [...] }` ranked fans |
| `POST /api/matches/:id/chat` | Bearer | `{text}`; `422` abusive, `429` rate limited (>5 per 10s) |
| `POST /api/matches/:id/ask` | Public | `{question}` → `{ answer, claimId, type, subject, ball_seqs }` |
| `GET /api/matches/:id/summary` | Public | Full batting/bowling scorecard & fact-grounded innings summary (`G2`) |
| `POST /api/matches/:id/simulate` | Admin | Bowls 1 delivery immediately (`403` for fans) |
| `POST /api/matches/:id/drs` | Bearer | `{claimId}` → recomputes from stored balls up to claim's latest seq (`upheld` / `overturned`) |
| `POST /api/matches/:id/drs/demo-wrong` | Admin | Creates a clearly labelled wrong claim for demonstrating overturned verdicts |

## Local Setup

1. Copy `.env.example` to `.env` and fill in `DATABASE_URL`, `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, and optional `LLM_API_KEY`.
2. Install dependencies:
   ```bash
   npm --prefix server install
   npm --prefix web install
   npm --prefix tests install
   ```
3. Migrate and seed Postgres:
   ```bash
   npm run migrate
   npm run seed
   ```
4. Run dev servers:
   ```bash
   npm run dev:server
   npm run dev:web
   ```
   Open `http://localhost:3000`.

## Deployment

- **Live Web App (Vercel)**: https://krikbuzz-live-six-coral.vercel.app
- **Live API & WebSocket (Render)**: https://krikbuzz-server-mkso.onrender.com (`wss://krikbuzz-server-mkso.onrender.com/ws`)
- **Health Check**: https://krikbuzz-server-mkso.onrender.com/api/health
- **Repository**: https://github.com/Aayushtyagi550/krikbuzz-live
- **`server/`**: Deployed via [render.yaml](render.yaml) (using [server/Dockerfile](server/Dockerfile) + Render managed Postgres + optional `REDIS_URL` for `G1` multi-instance WS scaling).
- **`web/`**: Deployed on Vercel with Root Directory set to `web`, `NEXT_PUBLIC_API_URL`, and `NEXT_PUBLIC_WS_URL` pointing at the live Render server. Set `WEB_ORIGIN` on Render to `https://krikbuzz-live-six-coral.vercel.app`.

## Tests & Checks

```bash
npm run typecheck
npm --prefix server run build
npm --prefix web run build
npm test
```

`npm test` runs Vitest against PostgreSQL (auto-spinning up an isolated local Postgres cluster when `TEST_DATABASE_URL` is unset), covering unit rules, auth/security, simulator recovery & cycle rollover, 50-client WS load + reconnect storm + heartbeat, predictions & leaderboard, chat rate limit/moderation, Ask + AI-off fallback, E2E flow, and DRS.

## Assumptions
- "3 for the next one" means a neighbouring bucket (`0-5` ↔ `6-10` → `3`; `6-10` ↔ `11+` → `3`; `0-5` ↔ `11+` → `0`).
- `POST /api/matches/:id/simulate` bowls one delivery immediately and broadcasts it.
- Matches, balls, leaderboard, chat history, Ask, and WebSocket streams are readable without login.
