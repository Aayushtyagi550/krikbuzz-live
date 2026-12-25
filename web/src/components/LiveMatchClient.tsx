"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { BallRecord, BallWsMessage, MatchInfo, MatchScoreSummary } from "@/lib/types";

const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000").replace(/\/+$/, "");
const WS_URL = (process.env.NEXT_PUBLIC_WS_URL ?? "ws://localhost:4000/ws").replace(/\/+$/, "");
const MATCH_ID = "demo";

type ConnState = "connecting" | "live" | "reconnecting" | "error";

function formatBallBadge(ball: BallRecord): { label: string; tone: string } {
  if (ball.wicket) return { label: "W", tone: "badge-wicket" };
  if (ball.extra_type === "wide") return { label: "WD", tone: "badge-extra" };
  if (ball.extra_type === "noball") return { label: "NB", tone: "badge-extra" };
  if (ball.extra_type === "legbye") return { label: "LB", tone: "badge-extra" };
  if (ball.extra_type === "bye") return { label: "B", tone: "badge-extra" };
  if (ball.runs_bat === 6) return { label: "6", tone: "badge-six" };
  if (ball.runs_bat === 4) return { label: "4", tone: "badge-four" };
  if (ball.runs_bat === 0) return { label: "•", tone: "badge-dot" };
  return { label: String(ball.runs_bat), tone: "badge-run" };
}

function formatOverLabel(ball: BallRecord): string {
  return `${ball.over - 1}.${ball.ball_no}`;
}

export default function LiveMatchClient() {
  const [match, setMatch] = useState<MatchInfo | null>(null);
  const [score, setScore] = useState<MatchScoreSummary | null>(null);
  const [balls, setBalls] = useState<BallRecord[]>([]);
  const [connState, setConnState] = useState<ConnState>("connecting");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const lastSeqRef = useRef<number>(0);
  const refillingRef = useRef<boolean>(false);
  const reconnectAttemptRef = useRef<number>(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const unmountedRef = useRef<boolean>(false);

  const refreshScore = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}`, { cache: "no-store" });
      if (!res.ok) {
        throw new Error(`Match fetch failed (${res.status})`);
      }
      const data = (await res.json()) as { match: MatchInfo; score: MatchScoreSummary };
      if (!unmountedRef.current) {
        setMatch(data.match);
        setScore(data.score);
        setErrorText(null);
      }
    } catch (err) {
      if (!unmountedRef.current) {
        setErrorText(err instanceof Error ? err.message : "Failed to load match");
      }
    }
  }, []);

  const mergeBalls = useCallback((incoming: BallRecord[]) => {
    if (incoming.length === 0) return;
    setBalls((prev) => {
      const bySeq = new Map<number, BallRecord>();
      for (const b of prev) bySeq.set(b.seq, b);
      for (const b of incoming) bySeq.set(b.seq, b);
      const merged = Array.from(bySeq.values()).sort((a, b) => b.seq - a.seq);
      const maxSeq = merged[0]?.seq ?? 0;
      if (maxSeq > lastSeqRef.current) {
        lastSeqRef.current = maxSeq;
      }
      return merged.slice(0, 60);
    });
  }, []);

  const refetchGap = useCallback(async () => {
    if (refillingRef.current) return;
    refillingRef.current = true;
    try {
      const since = lastSeqRef.current;
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/balls?since=${since}`, {
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = (await res.json()) as { balls: BallRecord[] };
      if (!unmountedRef.current && Array.isArray(data.balls)) {
        mergeBalls(data.balls);
        void refreshScore();
      }
    } finally {
      refillingRef.current = false;
    }
  }, [mergeBalls, refreshScore]);

  useEffect(() => {
    unmountedRef.current = false;

    const connect = () => {
      if (unmountedRef.current) return;
      setConnState((prev) => (prev === "connecting" ? "connecting" : "reconnecting"));

      const url = `${WS_URL}?matchId=${encodeURIComponent(MATCH_ID)}&since=${lastSeqRef.current}`;
      const ws = new WebSocket(url);
      socketRef.current = ws;

      ws.onopen = () => {
        if (unmountedRef.current) return;
        reconnectAttemptRef.current = 0;
        setConnState("live");
        setErrorText(null);
      };

      ws.onmessage = (event) => {
        if (unmountedRef.current) return;
        try {
          const msg = JSON.parse(String(event.data)) as Partial<BallWsMessage>;
          if (msg.type === "ball" && typeof msg.seq === "number") {
            const ball = msg as BallWsMessage;
            if (ball.seq <= lastSeqRef.current) {
              return;
            }
            if (lastSeqRef.current > 0 && ball.seq > lastSeqRef.current + 1) {
              void refetchGap();
            }
            mergeBalls([ball]);
            void refreshScore();
          }
        } catch {
          // Ignore malformed frame.
        }
      };

      ws.onerror = () => {
        if (!unmountedRef.current) {
          setConnState("reconnecting");
        }
      };

      ws.onclose = () => {
        if (unmountedRef.current) return;
        setConnState("reconnecting");
        const attempt = reconnectAttemptRef.current;
        reconnectAttemptRef.current = Math.min(attempt + 1, 6);
        const baseDelay = Math.min(1000 * 2 ** attempt, 15_000);
        const jitter = Math.floor(Math.random() * 500);
        reconnectTimerRef.current = setTimeout(connect, baseDelay + jitter);
      };
    };

    const init = async () => {
      try {
        await refreshScore();
        const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/balls?since=0`, {
          cache: "no-store",
        });
        if (res.ok) {
          const data = (await res.json()) as { balls: BallRecord[] };
          if (!unmountedRef.current && Array.isArray(data.balls)) {
            mergeBalls(data.balls);
          }
        }
      } catch {
        if (!unmountedRef.current) {
          setConnState("error");
          setErrorText("Unable to reach Krikbuzz server.");
        }
      } finally {
        if (!unmountedRef.current) {
          setLoading(false);
          connect();
        }
      }
    };

    void init();

    return () => {
      unmountedRef.current = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
      }
      if (socketRef.current) {
        socketRef.current.close();
      }
    };
  }, [mergeBalls, refetchGap, refreshScore]);

  const current = score?.current;
  const recentBalls = balls.slice(0, 12).reverse();

  return (
    <main className="page-shell">
      <header className="top-bar">
        <div>
          <h1 className="brand-title">Krikbuzz Live</h1>
          <p className="brand-subtitle">{match?.title ?? "IND vs AUS · T20 Demo"}</p>
        </div>
        <span className={`conn-pill conn-${connState}`} role="status">
          <span className="conn-dot" aria-hidden="true" />
          {connState === "live"
            ? "Live"
            : connState === "connecting"
              ? "Connecting"
              : connState === "reconnecting"
                ? "Reconnecting"
                : "Offline"}
        </span>
      </header>

      <section className="scorecard" aria-live="polite" aria-label="Live scoreboard">
        {loading ? (
          <p className="muted-text">Loading match scoreboard…</p>
        ) : errorText && !current ? (
          <p className="error-text">{errorText}</p>
        ) : current ? (
          <>
            <div className="score-main-row">
              <div>
                <div className="team-tag">
                  {current.battingTeam} · Innings {current.innings}
                </div>
                <div className="score-figure">
                  {current.runs}/{current.wickets}
                  <span className="overs-figure"> ({current.overs} ov)</span>
                </div>
              </div>
              <div className="score-meta">
                <div className="rr-value">RR {current.runRate.toFixed(2)}</div>
                <div className="cycle-tag">
                  Cycle {score?.cycle ?? 1} · Seq {score?.lastSeq ?? 0}
                </div>
              </div>
            </div>

            {current.target !== null && (
              <p className="target-line">
                Target {current.target} · Need {Math.max(0, current.target - current.runs)} off{" "}
                {Math.max(0, 120 - current.legalBalls)} balls
              </p>
            )}

            {score?.resultText && <p className="result-banner">{score.resultText}</p>}

            {recentBalls.length > 0 && (
              <div className="strip-row" aria-label="Recent deliveries">
                {recentBalls.map((ball) => {
                  const badge = formatBallBadge(ball);
                  return (
                    <span key={ball.seq} className={`ball-chip ${badge.tone}`} title={`Seq #${ball.seq}`}>
                      {badge.label}
                    </span>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <p className="muted-text">Waiting for first delivery…</p>
        )}
      </section>

      <section className="feed-card" aria-label="Ball-by-ball feed">
        <h2 className="section-heading">Ball-by-Ball Feed</h2>
        {balls.length === 0 ? (
          <p className="muted-text">
            {loading ? "Fetching deliveries…" : "No deliveries bowled yet. Waiting for live stream…"}
          </p>
        ) : (
          <ul className="feed-list">
            {balls.map((ball) => {
              const badge = formatBallBadge(ball);
              return (
                <li key={ball.seq} className="feed-item">
                  <div className="feed-left">
                    <span className="over-stamp">{formatOverLabel(ball)}</span>
                    <span className={`ball-chip ${badge.tone}`}>{badge.label}</span>
                  </div>
                  <div className="feed-body">
                    <p className="feed-matchup">
                      {ball.bowler} to {ball.batter}
                      <span className="seq-tag">#{ball.seq}</span>
                    </p>
                    <p className="feed-commentary">{ball.commentary}</p>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </main>
  );
}
