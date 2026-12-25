"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import AuthModal from "@/components/AuthModal";
import { computeReconnectDelayMs, mergeBallsWithGapCheck } from "@/lib/ballStream";
import {
  formatLastUpdated,
  loadScorecardSnapshot,
  saveScorecardSnapshot,
} from "@/lib/offlineCache";
import type {
  AskResponse,
  BallRecord,
  BallWsMessage,
  ChatMessageRecord,
  ChatWsMessage,
  CommentaryWsMessage,
  DrsVerdictResponse,
  LeaderboardEntry,
  MatchInfo,
  MatchScoreSummary,
  MatchSummaryResponse,
  PredictionRecord,
  PublicUser,
} from "@/lib/types";

const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000").replace(/\/+$/, "");
const WS_URL = (process.env.NEXT_PUBLIC_WS_URL ?? "ws://localhost:4000/ws").replace(/\/+$/, "");
const MATCH_ID = "demo";
const TOKEN_KEY = "krikbuzz_token";

type ConnState = "connecting" | "live" | "reconnecting" | "error";
type TabId = "feed" | "summary" | "predict" | "chat" | "ask" | "leaderboard";

const TABS: Array<{ id: TabId; label: string }> = [
  { id: "feed", label: "Feed" },
  { id: "summary", label: "Summary" },
  { id: "predict", label: "Predict" },
  { id: "chat", label: "Chat" },
  { id: "ask", label: "Ask" },
  { id: "leaderboard", label: "Ranks" },
];

const QUICK_QUESTIONS = [
  "What is the current score?",
  "Who is the top scorer?",
  "What is the run rate?",
  "Summarize the last over",
  "Who will win this match?",
];

const BUCKET_META: Record<"0-5" | "6-10" | "11+", string> = {
  "0-5": "Tight Over",
  "6-10": "Steady Over",
  "11+": "Big Over",
};

function getBatterAvatar(team: string | undefined): string {
  return team === "AUS" ? "/images/player-aus-bat.jpg" : "/images/player-ind-bat.jpg";
}

function getBowlerAvatar(team: string | undefined): string {
  return team === "AUS" ? "/images/player-aus-bowl.jpg" : "/images/player-ind-bowl.jpg";
}

function getFeedItemClass(ball: BallRecord): string {
  if (ball.wicket) return "feed-item feed-wicket";
  if (ball.runs_bat === 6) return "feed-item feed-six";
  if (ball.runs_bat === 4) return "feed-item feed-four";
  return "feed-item";
}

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
  const [activeTab, setActiveTab] = useState<TabId>("feed");
  const [match, setMatch] = useState<MatchInfo | null>(null);
  const [score, setScore] = useState<MatchScoreSummary | null>(null);
  const [balls, setBalls] = useState<BallRecord[]>([]);
  const [connState, setConnState] = useState<ConnState>("connecting");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [isOffline, setIsOffline] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);

  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<PublicUser | null>(null);
  const [showAuth, setShowAuth] = useState(false);

  // Predict state
  const [predInnings, setPredInnings] = useState<1 | 2>(1);
  const [predOver, setPredOver] = useState<number>(2);
  const [predBucket, setPredBucket] = useState<"0-5" | "6-10" | "11+">("6-10");
  const [myPredictions, setMyPredictions] = useState<PredictionRecord[]>([]);
  const [predLoading, setPredLoading] = useState(false);
  const [predStatus, setPredStatus] = useState<string | null>(null);
  const [predError, setPredError] = useState<string | null>(null);

  // Chat state
  const [chatMessages, setChatMessages] = useState<ChatMessageRecord[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatLoading, setChatLoading] = useState(false);
  const [chatSending, setChatSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);

  // Ask & DRS state
  const [askInput, setAskInput] = useState("");
  const [askLoading, setAskLoading] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [askHistory, setAskHistory] = useState<Array<{ question: string; response: AskResponse }>>([]);
  const [drsResults, setDrsResults] = useState<Record<string, DrsVerdictResponse>>({});
  const [drsRemaining, setDrsRemaining] = useState<number | null>(null);
  const [drsLoadingId, setDrsLoadingId] = useState<string | null>(null);
  const [drsError, setDrsError] = useState<string | null>(null);

  // Leaderboard state
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [lbLoading, setLbLoading] = useState(false);
  const [lbError, setLbError] = useState<string | null>(null);

  // Innings Summary state (G2)
  const [summaryData, setSummaryData] = useState<MatchSummaryResponse | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  // Admin simulate state
  const [simulating, setSimulating] = useState(false);
  const [simStatus, setSimStatus] = useState<string | null>(null);

  const lastSeqRef = useRef<number>(0);
  const refillingRef = useRef<boolean>(false);
  const reconnectAttemptRef = useRef<number>(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const unmountedRef = useRef<boolean>(false);
  const tabRefs = useRef<Record<TabId, HTMLButtonElement | null>>({
    feed: null,
    summary: null,
    predict: null,
    chat: null,
    ask: null,
    leaderboard: null,
  });

  const refreshScore = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`Match fetch failed (${res.status})`);
      const data = (await res.json()) as {
        match: MatchInfo;
        score: MatchScoreSummary;
        updatedAt?: string;
      };
      if (!unmountedRef.current) {
        setMatch(data.match);
        setScore(data.score);
        setLastUpdated(data.updatedAt ?? new Date().toISOString());
        setErrorText(null);
      }
    } catch (err) {
      if (!unmountedRef.current) {
        setErrorText(err instanceof Error ? err.message : "Failed to load match");
      }
    }
  }, []);

  const loadSummary = useCallback(async () => {
    setSummaryLoading(true);
    setSummaryError(null);
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/summary`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`Failed to load summary (${res.status})`);
      const data = (await res.json()) as MatchSummaryResponse;
      if (!unmountedRef.current) setSummaryData(data);
    } catch (err) {
      if (!unmountedRef.current) {
        setSummaryError(err instanceof Error ? err.message : "Could not load summary");
      }
    } finally {
      if (!unmountedRef.current) setSummaryLoading(false);
    }
  }, []);

  const loadLeaderboard = useCallback(async () => {
    setLbLoading(true);
    setLbError(null);
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/leaderboard`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`Failed to load leaderboard (${res.status})`);
      const data = (await res.json()) as { leaderboard: LeaderboardEntry[] };
      if (!unmountedRef.current) setLeaderboard(data.leaderboard);
    } catch (err) {
      if (!unmountedRef.current) {
        setLbError(err instanceof Error ? err.message : "Could not load leaderboard");
      }
    } finally {
      if (!unmountedRef.current) setLbLoading(false);
    }
  }, []);

  const loadChat = useCallback(async () => {
    setChatLoading(true);
    setChatError(null);
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/chat`, { cache: "no-store" });
      if (!res.ok) throw new Error(`Failed to load chat (${res.status})`);
      const data = (await res.json()) as { messages: ChatMessageRecord[] };
      if (!unmountedRef.current) setChatMessages(data.messages);
    } catch (err) {
      if (!unmountedRef.current) {
        setChatError(err instanceof Error ? err.message : "Could not load chat");
      }
    } finally {
      if (!unmountedRef.current) setChatLoading(false);
    }
  }, []);

  const loadMyPredictions = useCallback(async (authToken: string) => {
    setPredLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/predictions/me`, {
        headers: { Authorization: `Bearer ${authToken}` },
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = (await res.json()) as { predictions: PredictionRecord[] };
      if (!unmountedRef.current) setMyPredictions(data.predictions);
    } finally {
      if (!unmountedRef.current) setPredLoading(false);
    }
  }, []);

  const loadDrsStatus = useCallback(async (authToken: string) => {
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/drs/status`, {
        headers: { Authorization: `Bearer ${authToken}` },
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = (await res.json()) as { reviewsRemaining: number };
      if (!unmountedRef.current) setDrsRemaining(data.reviewsRemaining);
    } catch {
      // Ignore transient status fetch failure.
    }
  }, []);

  const mergeBalls = useCallback((incoming: BallRecord[]) => {
    if (incoming.length === 0) return;
    setBalls((prev) => {
      const merged = mergeBallsWithGapCheck(prev, incoming, 60);
      if (merged.lastContiguousSeq > lastSeqRef.current) {
        lastSeqRef.current = merged.lastContiguousSeq;
      }
      return merged.balls;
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

  // Hydrate offline snapshot and register PWA service worker.
  useEffect(() => {
    setIsOffline(!window.navigator.onLine);
    const snapshot = loadScorecardSnapshot(window.localStorage);
    if (snapshot) {
      setMatch(snapshot.match);
      setScore(snapshot.score);
      setBalls(snapshot.balls);
      setLastUpdated(snapshot.updatedAt);
      const maxCachedSeq = snapshot.balls[0]?.seq ?? 0;
      if (maxCachedSeq > lastSeqRef.current) {
        lastSeqRef.current = maxCachedSeq;
      }
      setLoading(false);
    }

    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    if ("serviceWorker" in window.navigator) {
      window.navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    }

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  // Persist latest scorecard snapshot for offline viewing.
  useEffect(() => {
    if (!match || !score || !lastUpdated) return;
    saveScorecardSnapshot(window.localStorage, {
      match,
      score,
      balls: balls.slice(0, 30),
      updatedAt: lastUpdated,
    });
  }, [balls, lastUpdated, match, score]);

  // Restore saved session if present.
  useEffect(() => {
    const saved = window.localStorage.getItem(TOKEN_KEY);
    if (!saved) return;
    fetch(`${API_URL}/api/auth/me`, {
      headers: { Authorization: `Bearer ${saved}` },
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) {
          window.localStorage.removeItem(TOKEN_KEY);
          return;
        }
        const data = (await res.json()) as { user: PublicUser };
        setToken(saved);
        setUser(data.user);
        void loadMyPredictions(saved);
        void loadDrsStatus(saved);
      })
      .catch(() => undefined);
  }, [loadDrsStatus, loadMyPredictions]);

  // Default prediction target to next open over.
  useEffect(() => {
    if (!score) return;
    setPredInnings(score.currentInnings);
    if (score.nextOverToPredict !== null) {
      setPredOver(score.nextOverToPredict);
    }
  }, [score?.currentInnings, score?.nextOverToPredict]);

  // Live WS connection + replay.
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
          const msg = JSON.parse(String(event.data)) as
            | BallWsMessage
            | CommentaryWsMessage
            | ChatWsMessage;

          if (msg.type === "ball" && typeof msg.seq === "number") {
            if (msg.seq <= lastSeqRef.current) return;
            if (lastSeqRef.current > 0 && msg.seq > lastSeqRef.current + 1) {
              void refetchGap();
            }
            mergeBalls([msg]);
            void refreshScore();
          } else if (msg.type === "commentary" && typeof msg.seq === "number") {
            setBalls((prev) =>
              prev.map((ball) => (ball.seq === msg.seq ? { ...ball, commentary: msg.text } : ball))
            );
          } else if (msg.type === "chat" && msg.id) {
            setChatMessages((prev) => {
              if (prev.some((m) => m.id === msg.id)) return prev;
              return [...prev, msg].slice(-60);
            });
          }
        } catch {
          // Ignore malformed WS frames.
        }
      };

      ws.onerror = () => {
        if (!unmountedRef.current) setConnState("reconnecting");
      };

      ws.onclose = () => {
        if (unmountedRef.current) return;
        setConnState("reconnecting");
        const attempt = reconnectAttemptRef.current;
        reconnectAttemptRef.current = Math.min(attempt + 1, 6);
        reconnectTimerRef.current = setTimeout(connect, computeReconnectDelayMs(attempt));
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
    void loadChat();
    void loadLeaderboard();

    return () => {
      unmountedRef.current = true;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (socketRef.current) socketRef.current.close();
    };
  }, [loadChat, loadLeaderboard, mergeBalls, refetchGap, refreshScore]);

  useEffect(() => {
    if (activeTab === "summary") void loadSummary();
    if (activeTab === "leaderboard") void loadLeaderboard();
    if (activeTab === "chat") void loadChat();
    if (activeTab === "predict" && token) void loadMyPredictions(token);
    if (activeTab === "ask" && token) void loadDrsStatus(token);
  }, [activeTab, loadChat, loadDrsStatus, loadLeaderboard, loadMyPredictions, loadSummary, token]);

  const handleAuthenticated = (nextToken: string, nextUser: PublicUser) => {
    window.localStorage.setItem(TOKEN_KEY, nextToken);
    setToken(nextToken);
    setUser(nextUser);
    void loadMyPredictions(nextToken);
    void loadDrsStatus(nextToken);
  };

  const handleLogout = () => {
    window.localStorage.removeItem(TOKEN_KEY);
    setToken(null);
    setUser(null);
    setMyPredictions([]);
    setDrsRemaining(null);
  };

  const handleTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex = -1;
    if (e.key === "ArrowRight") nextIndex = (currentIndex + 1) % TABS.length;
    else if (e.key === "ArrowLeft") nextIndex = (currentIndex - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") nextIndex = 0;
    else if (e.key === "End") nextIndex = TABS.length - 1;
    if (nextIndex === -1) return;
    e.preventDefault();
    const nextTab = TABS[nextIndex].id;
    setActiveTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  };

  const handlePredictSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) {
      setShowAuth(true);
      return;
    }
    setPredError(null);
    setPredStatus(null);
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/predictions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          innings: predInnings,
          over: predOver,
          bucket: predBucket,
        }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? `Prediction rejected (${res.status})`);
      }
      setPredStatus(`Locked pick: Innings ${predInnings}, Over ${predOver} → ${predBucket}`);
      await loadMyPredictions(token);
    } catch (err) {
      setPredError(err instanceof Error ? err.message : "Could not submit prediction");
    }
  };

  const handleChatSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!token) {
      setShowAuth(true);
      return;
    }
    const text = chatInput.trim();
    if (!text) return;
    setChatSending(true);
    setChatError(null);
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/chat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ text }),
      });
      const data = (await res.json()) as { message?: ChatMessageRecord; error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? `Chat rejected (${res.status})`);
      }
      if (data.message) {
        setChatMessages((prev) =>
          prev.some((m) => m.id === data.message!.id) ? prev : [...prev, data.message!].slice(-60)
        );
      }
      setChatInput("");
    } catch (err) {
      setChatError(err instanceof Error ? err.message : "Failed to send message");
    } finally {
      setChatSending(false);
    }
  };

  const submitQuestion = async (question: string) => {
    const trimmed = question.trim();
    if (!trimmed) return;
    setAskLoading(true);
    setAskError(null);
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: trimmed }),
      });
      const data = (await res.json()) as AskResponse & { error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? `Ask request failed (${res.status})`);
      }
      setAskHistory((prev) => [{ question: trimmed, response: data }, ...prev].slice(0, 12));
      setAskInput("");
    } catch (err) {
      setAskError(err instanceof Error ? err.message : "Failed to ask the match");
    } finally {
      setAskLoading(false);
    }
  };

  const handleChallengeClaim = async (claimId: string) => {
    if (!token) {
      setShowAuth(true);
      return;
    }
    setDrsLoadingId(claimId);
    setDrsError(null);
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/drs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ claimId }),
      });
      const data = (await res.json()) as DrsVerdictResponse & { error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? `DRS review failed (${res.status})`);
      }
      setDrsResults((prev) => ({ ...prev, [claimId]: data }));
      setDrsRemaining(data.reviewsRemaining);
    } catch (err) {
      setDrsError(err instanceof Error ? err.message : "DRS review failed");
    } finally {
      setDrsLoadingId(null);
    }
  };

  const handleCreateDemoWrongClaim = async () => {
    if (!token || user?.role !== "admin") return;
    setDrsError(null);
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/drs/demo-wrong`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await res.json()) as AskResponse & { error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? "Failed to create demo wrong claim");
      }
      setAskHistory((prev) =>
        [{ question: "[Admin Test Mode] Wrong score claim", response: data }, ...prev].slice(0, 12)
      );
    } catch (err) {
      setDrsError(err instanceof Error ? err.message : "Failed to create demo wrong claim");
    }
  };

  const handleSimulateBall = async () => {
    if (!token || user?.role !== "admin") return;
    setSimulating(true);
    setSimStatus(null);
    try {
      const res = await fetch(`${API_URL}/api/matches/${MATCH_ID}/simulate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await res.json()) as { ball?: BallRecord; error?: string };
      if (!res.ok) throw new Error(data.error ?? "Simulate failed");
      if (data.ball) {
        mergeBalls([data.ball]);
        void refreshScore();
        setSimStatus(`Bowled seq #${data.ball.seq}`);
      }
    } catch (err) {
      setSimStatus(err instanceof Error ? err.message : "Simulate failed");
    } finally {
      setSimulating(false);
    }
  };

  const current = score?.current;
  const recentBalls = balls.slice(0, 12).reverse();
  const latestBall = balls[0] ?? null;

  const activeBatterName = latestBall?.batter ?? current?.batters.find((b) => !b.out)?.name ?? null;
  const activeBatter = current?.batters.find((b) => b.name === activeBatterName) ?? null;

  const activeBowlerName = latestBall?.bowler ?? current?.bowlers[current.bowlers.length - 1]?.name ?? null;
  const activeBowler = current?.bowlers.find((b) => b.name === activeBowlerName) ?? null;

  return (
    <>
      <a href="#main-panel" className="skip-link">
        Skip to match content
      </a>

      <header className="brand-header">
        <div className="brand-header-inner">
          <div className="brand-lockup">
            <img src="/icon.svg" alt="" className="brand-logo" width={36} height={36} />
            <div>
              <h1 className="brand-title">Krikbuzz Live</h1>
              <p className="brand-subtitle">{match?.title ?? "IND vs AUS · T20 Live Match Centre"}</p>
            </div>
          </div>

          <div className="top-actions">
            <span className={`conn-pill conn-${connState}`} role="status">
              <span className="conn-dot" aria-hidden="true" />
              {connState === "live"
                ? "Live"
                : connState === "connecting"
                  ? "Connecting"
                  : connState === "reconnecting"
                    ? "Syncing"
                    : "Offline"}
            </span>

            {user ? (
              <button type="button" className="header-btn header-btn-outline" onClick={handleLogout}>
                {user.name} · Sign out
              </button>
            ) : (
              <button type="button" className="header-btn" onClick={() => setShowAuth(true)}>
                Sign in
              </button>
            )}
          </div>
        </div>
      </header>

      <div className="page-shell">
        {(isOffline || (connState !== "live" && lastUpdated)) && (
          <div className="offline-banner" role="status">
            {isOffline
              ? "Offline — showing cached scorecard."
              : "Live connection interrupted — showing last synced scorecard."}{" "}
            Last updated: {formatLastUpdated(lastUpdated)}
          </div>
        )}

        <section className="scorecard" aria-live="polite" aria-label="Live scoreboard">
          <div className="score-hero">
            <div className="match-strip">
              <div className="versus-row">
                <span className="team-badge team-ind">{match?.team_a ?? "IND"}</span>
                <span className="vs-text">VS</span>
                <span className="team-badge team-aus">{match?.team_b ?? "AUS"}</span>
              </div>
              <span className="format-pill">
                T20 Demo · Innings {current?.innings ?? 1}
              </span>
            </div>

            {loading ? (
              <p style={{ margin: 0, opacity: 0.9 }}>Loading live scoreboard…</p>
            ) : errorText && !current ? (
              <p style={{ margin: 0, color: "#fef2f2", fontWeight: 600 }}>{errorText}</p>
            ) : current ? (
              <>
                <div className="score-main-row">
                  <div>
                    <div className="team-tag">{current.battingTeam} Batting</div>
                    <div className="score-figure">
                      {current.runs}/{current.wickets}
                      <span className="overs-figure">({current.overs} ov)</span>
                    </div>
                  </div>
                  <div className="score-meta">
                    <span className="rr-chip">CRR {current.runRate.toFixed(2)}</span>
                    <div className="cycle-tag">
                      Cycle {score?.cycle ?? 1} · Seq #{score?.lastSeq ?? 0}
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
              </>
            ) : (
              <p style={{ margin: 0, opacity: 0.9 }}>Waiting for first delivery…</p>
            )}
          </div>

          {current && (
            <div className="score-body">
              <div className="crease-grid">
                <div className="player-spotlight">
                  <img
                    src={getBatterAvatar(current.battingTeam)}
                    alt={`${activeBatter?.name ?? "Batter"} portrait`}
                    className="player-avatar"
                    width={52}
                    height={52}
                  />
                  <div className="player-meta">
                    <div className="player-role">On Strike · {current.battingTeam}</div>
                    <p className="player-name">{activeBatter?.name ?? "Waiting…"}</p>
                    <p className="player-stat">
                      {activeBatter ? (
                        <>
                          <strong>{activeBatter.runs}</strong> ({activeBatter.balls}) ·{" "}
                          {activeBatter.fours}×4 {activeBatter.sixes}×6 · SR{" "}
                          {activeBatter.strikeRate.toFixed(1)}
                        </>
                      ) : (
                        "0 (0) · Ready at crease"
                      )}
                    </p>
                  </div>
                </div>

                <div className="player-spotlight bowler-card">
                  <img
                    src={getBowlerAvatar(current.bowlingTeam)}
                    alt={`${activeBowler?.name ?? "Bowler"} portrait`}
                    className="player-avatar"
                    width={52}
                    height={52}
                  />
                  <div className="player-meta">
                    <div className="player-role">Bowling · {current.bowlingTeam}</div>
                    <p className="player-name">{activeBowler?.name ?? "Waiting…"}</p>
                    <p className="player-stat">
                      {activeBowler ? (
                        <>
                          <strong>
                            {activeBowler.wickets}/{activeBowler.runsConceded}
                          </strong>{" "}
                          ({activeBowler.overs} ov) · Econ {activeBowler.economy.toFixed(2)}
                        </>
                      ) : (
                        "0/0 (0.0 ov) · Marking run-up"
                      )}
                    </p>
                  </div>
                </div>
              </div>

              <div className="over-ticker-wrap">
                <div className="over-ticker-left">
                  <span className="ticker-label">Recent</span>
                  {recentBalls.length > 0 ? (
                    <div className="strip-row" aria-label="Recent deliveries">
                      {recentBalls.map((ball) => {
                        const badge = formatBallBadge(ball);
                        return (
                          <span
                            key={ball.seq}
                            className={`ball-chip ${badge.tone}`}
                            title={`Seq #${ball.seq}`}
                          >
                            {badge.label}
                          </span>
                        );
                      })}
                    </div>
                  ) : (
                    <span className="muted-text">No balls yet</span>
                  )}
                </div>

                {lastUpdated && (
                  <span className="sync-stamp">Updated {formatLastUpdated(lastUpdated)}</span>
                )}
              </div>

              {user?.role === "admin" && (
                <div className="admin-bar">
                  <button
                    type="button"
                    className="ghost-btn drs-btn"
                    onClick={handleSimulateBall}
                    disabled={simulating}
                  >
                    {simulating ? "Bowling…" : "Admin: Bowl 1 Ball"}
                  </button>
                  {simStatus && <span className="muted-text">{simStatus}</span>}
                </div>
              )}
            </div>
          )}
        </section>

        <nav className="tab-bar" role="tablist" aria-label="Match centre views">
          {TABS.map((tab, index) => (
            <button
              key={tab.id}
              ref={(el) => {
                tabRefs.current[tab.id] = el;
              }}
              id={`tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              aria-controls={`panel-${tab.id}`}
              tabIndex={activeTab === tab.id ? 0 : -1}
              className={`tab-btn ${activeTab === tab.id ? "active" : ""}`}
              onClick={() => setActiveTab(tab.id)}
              onKeyDown={(e) => handleTabKeyDown(e, index)}
            >
              {tab.label}
            </button>
          ))}
        </nav>

        <main id="main-panel">
          {activeTab === "feed" && (
            <section
              id="panel-feed"
              role="tabpanel"
              aria-labelledby="tab-feed"
              className="panel-card"
            >
              <h2 className="section-heading">
                <span className="heading-accent" aria-hidden="true" />
                Ball-by-Ball Commentary
              </h2>
              <p className="helper-text">
                Real-time deliveries with live replay protection and async commentary.
              </p>

              {balls.length === 0 ? (
                <p className="muted-text">
                  {loading
                    ? "Fetching deliveries…"
                    : "No deliveries bowled yet. Waiting for live stream…"}
                </p>
              ) : (
                <ul className="feed-list">
                  {balls.map((ball) => {
                    const badge = formatBallBadge(ball);
                    const battingTeam =
                      ball.innings === 1 ? match?.team_a ?? "IND" : match?.team_b ?? "AUS";
                    return (
                      <li key={ball.seq} className={getFeedItemClass(ball)}>
                        <div className="feed-left">
                          <span className="over-stamp">{formatOverLabel(ball)}</span>
                          <span className={`ball-chip ${badge.tone}`}>{badge.label}</span>
                        </div>
                        <div className="feed-body">
                          <p className="feed-matchup">
                            <span className="matchup-with-avatar">
                              <img
                                src={getBatterAvatar(battingTeam)}
                                alt=""
                                className="mini-avatar"
                                width={24}
                                height={24}
                              />
                              <span>
                                {ball.bowler} to {ball.batter}
                              </span>
                            </span>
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
          )}

          {activeTab === "summary" && (
            <section
              id="panel-summary"
              role="tabpanel"
              aria-labelledby="tab-summary"
              className="panel-card"
            >
              <div className="section-row">
                <h2 className="section-heading" style={{ margin: 0 }}>
                  <span className="heading-accent" aria-hidden="true" />
                  Innings Summary &amp; Scorecard
                </h2>
                <button type="button" className="ghost-btn" onClick={() => void loadSummary()}>
                  Refresh
                </button>
              </div>

              {summaryLoading && !summaryData ? (
                <p className="muted-text">Generating innings summary…</p>
              ) : summaryError ? (
                <p className="error-text" role="alert">
                  {summaryError}
                </p>
              ) : summaryData ? (
                <>
                  <div className="summary-highlight">
                    <span className="summary-tag">
                      {summaryData.generatedBy === "llm" ? "AI-Polished · Fact-Grounded" : "Verified Match Facts"}
                    </span>
                    <p className="summary-copy">{summaryData.summaryText}</p>
                    <ul className="facts-list">
                      {summaryData.headlineFacts.map((fact, idx) => (
                        <li key={idx}>{fact}</li>
                      ))}
                    </ul>
                  </div>

                  {[summaryData.innings1, summaryData.innings2]
                    .filter((inn): inn is NonNullable<typeof inn> => inn !== null)
                    .map((inn) => (
                      <div key={inn.innings} className="scorecard-block">
                        <div className="section-row" style={{ marginBottom: "0.45rem" }}>
                          <h3 className="sub-heading" style={{ margin: 0 }}>
                            Innings {inn.innings}: {inn.battingTeam}
                          </h3>
                          <strong className="num-strong">
                            {inn.runs}/{inn.wickets} ({inn.overs} ov)
                          </strong>
                        </div>

                        {inn.batters.length === 0 ? (
                          <p className="muted-text">No batting stats yet.</p>
                        ) : (
                          <div className="table-wrap">
                            <table className="lb-table">
                              <thead>
                                <tr>
                                  <th scope="col">Batter</th>
                                  <th scope="col">R</th>
                                  <th scope="col">B</th>
                                  <th scope="col">4s</th>
                                  <th scope="col">6s</th>
                                  <th scope="col">SR</th>
                                </tr>
                              </thead>
                              <tbody>
                                {inn.batters.map((b) => (
                                  <tr key={b.name}>
                                    <td>
                                      <strong>{b.name}</strong>{" "}
                                      <span className="muted-text">{b.out ? "out" : "not out"}</span>
                                    </td>
                                    <td className="num-strong">{b.runs}</td>
                                    <td>{b.balls}</td>
                                    <td>{b.fours}</td>
                                    <td>{b.sixes}</td>
                                    <td>{b.strikeRate.toFixed(1)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}

                        {inn.bowlers.length > 0 && (
                          <div className="table-wrap" style={{ marginTop: "0.65rem" }}>
                            <table className="lb-table">
                              <thead>
                                <tr>
                                  <th scope="col">Bowler</th>
                                  <th scope="col">O</th>
                                  <th scope="col">R</th>
                                  <th scope="col">W</th>
                                  <th scope="col">Econ</th>
                                </tr>
                              </thead>
                              <tbody>
                                {inn.bowlers.map((bw) => (
                                  <tr key={bw.name}>
                                    <td>
                                      <strong>{bw.name}</strong>
                                    </td>
                                    <td>{bw.overs}</td>
                                    <td>{bw.runsConceded}</td>
                                    <td className="num-strong">{bw.wickets}</td>
                                    <td>{bw.economy.toFixed(2)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    ))}
                </>
              ) : (
                <p className="muted-text">No summary available yet.</p>
              )}
            </section>
          )}

          {activeTab === "predict" && (
            <section
              id="panel-predict"
              role="tabpanel"
              aria-labelledby="tab-predict"
              className="panel-card"
            >
              <h2 className="section-heading">
                <span className="heading-accent" aria-hidden="true" />
                Predict the Next Over
              </h2>
              <p className="helper-text">
                Exact bucket = 10 pts · Neighbouring bucket = 3 pts · Locks on the first delivery of the over.
              </p>

              <form onSubmit={handlePredictSubmit} className="stack-form">
                <div className="form-row">
                  <div className="field-group">
                    <label htmlFor="pred-innings">Innings</label>
                    <select
                      id="pred-innings"
                      value={predInnings}
                      onChange={(e) => setPredInnings(Number(e.target.value) as 1 | 2)}
                    >
                      <option value={1}>Innings 1 ({score?.innings1.battingTeam ?? "IND"})</option>
                      <option value={2}>Innings 2 ({score?.innings1.bowlingTeam ?? "AUS"})</option>
                    </select>
                  </div>

                  <div className="field-group">
                    <label htmlFor="pred-over">Over (1–20)</label>
                    <input
                      id="pred-over"
                      type="number"
                      min={1}
                      max={20}
                      required
                      value={predOver}
                      onChange={(e) => setPredOver(Number(e.target.value))}
                    />
                  </div>
                </div>

                <fieldset className="bucket-group">
                  <legend>Runs in Over {predOver}</legend>
                  <div className="bucket-grid">
                    {(["0-5", "6-10", "11+"] as const).map((bucket) => (
                      <button
                        key={bucket}
                        type="button"
                        className={`bucket-btn ${predBucket === bucket ? "active" : ""}`}
                        aria-pressed={predBucket === bucket}
                        onClick={() => setPredBucket(bucket)}
                      >
                        {bucket}
                        <span>{BUCKET_META[bucket]}</span>
                      </button>
                    ))}
                  </div>
                </fieldset>

                {predError && (
                  <p className="inline-error" role="alert">
                    {predError}
                  </p>
                )}
                {predStatus && (
                  <p className="inline-success" role="status">
                    {predStatus}
                  </p>
                )}

                <button type="submit" className="primary-btn">
                  {user ? "Lock Prediction" : "Sign in to Predict"}
                </button>
              </form>

              <div className="sub-section">
                <h3 className="sub-heading">Your Picks (Cycle {score?.cycle ?? 1})</h3>
                {!user ? (
                  <p className="muted-text">Sign in to track your predictions and points.</p>
                ) : predLoading ? (
                  <p className="muted-text">Loading picks…</p>
                ) : myPredictions.length === 0 ? (
                  <p className="muted-text">No predictions placed in this cycle yet.</p>
                ) : (
                  <ul className="simple-list">
                    {myPredictions.map((p) => (
                      <li key={p.id} className="simple-row">
                        <span>
                          Inn {p.innings} · Over {p.over} · <strong>{p.bucket}</strong>
                        </span>
                        <span className={`status-pill status-${p.status}`}>
                          {p.status === "scored"
                            ? `${p.points ?? 0} pts`
                            : p.status === "void"
                              ? "Void"
                              : "Pending"}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          )}

          {activeTab === "chat" && (
            <section
              id="panel-chat"
              role="tabpanel"
              aria-labelledby="tab-chat"
              className="panel-card"
            >
              <h2 className="section-heading">
                <span className="heading-accent" aria-hidden="true" />
                Live Fan Chat
              </h2>
              <p className="helper-text">
                Moderated in real time · Max 5 messages per 10 seconds per fan.
              </p>

              {chatLoading && chatMessages.length === 0 ? (
                <p className="muted-text">Loading messages…</p>
              ) : chatMessages.length === 0 ? (
                <p className="muted-text">No chat messages yet. Start the stadium banter!</p>
              ) : (
                <ul className="chat-list" aria-live="polite">
                  {chatMessages.map((msg) => (
                    <li key={msg.id} className="chat-item">
                      <span className="chat-initial" aria-hidden="true">
                        {msg.user_name.slice(0, 1).toUpperCase()}
                      </span>
                      <div>
                        <span className="chat-author">{msg.user_name}</span>
                        <span>{msg.text}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              <form onSubmit={handleChatSubmit} className="inline-form">
                <label htmlFor="chat-input" className="sr-only">
                  Chat message
                </label>
                <input
                  id="chat-input"
                  type="text"
                  maxLength={400}
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  placeholder={user ? "Share your reaction…" : "Sign in to chat…"}
                />
                <button type="submit" className="primary-btn compact-btn" disabled={chatSending}>
                  {chatSending ? "Sending…" : "Send"}
                </button>
              </form>

              {chatError && (
                <p className="inline-error" role="alert">
                  {chatError}
                </p>
              )}
            </section>
          )}

          {activeTab === "ask" && (
            <section
              id="panel-ask"
              role="tabpanel"
              aria-labelledby="tab-ask"
              className="panel-card"
            >
              <h2 className="section-heading">
                <span className="heading-accent" aria-hidden="true" />
                Ask the Match &amp; DRS
              </h2>
              <p className="helper-text">
                Every stat is computed directly from stored balls in the current cycle. Predictions and opinions are refused.
                {drsRemaining !== null ? ` DRS reviews remaining: ${drsRemaining}/2.` : ""}
              </p>

              {user?.role === "admin" && (
                <div style={{ marginBottom: "0.7rem" }}>
                  <button
                    type="button"
                    className="ghost-btn drs-btn"
                    onClick={() => void handleCreateDemoWrongClaim()}
                  >
                    Admin Test Mode: Create Wrong Claim (Demo)
                  </button>
                </div>
              )}

              <div className="chip-row">
                {QUICK_QUESTIONS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    className="prompt-chip"
                    disabled={askLoading}
                    onClick={() => void submitQuestion(q)}
                  >
                    {q}
                  </button>
                ))}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitQuestion(askInput);
                }}
                className="inline-form"
              >
                <label htmlFor="ask-input" className="sr-only">
                  Ask a match question
                </label>
                <input
                  id="ask-input"
                  type="text"
                  maxLength={300}
                  value={askInput}
                  onChange={(e) => setAskInput(e.target.value)}
                  placeholder="Ask about score, player stats, run rate, or last over…"
                />
                <button type="submit" className="primary-btn compact-btn" disabled={askLoading}>
                  {askLoading ? "Checking…" : "Ask"}
                </button>
              </form>

              {askError && (
                <p className="inline-error" role="alert">
                  {askError}
                </p>
              )}
              {drsError && (
                <p className="inline-error" role="alert">
                  {drsError}
                </p>
              )}

              {askHistory.length === 0 ? (
                <p className="muted-text" style={{ marginTop: "0.95rem" }}>
                  Ask a question above to get verified stats and challenge any claim via DRS.
                </p>
              ) : (
                <ul className="ask-list">
                  {askHistory.map((item, idx) => {
                    const claimId = item.response.claimId;
                    const verdict = claimId ? drsResults[claimId] : undefined;
                    return (
                      <li key={`${claimId ?? "refusal"}-${idx}`} className="ask-card">
                        <p className="ask-q">{item.question}</p>
                        <p className="ask-a">{item.response.answer}</p>
                        {claimId && (
                          <div className="ask-meta">
                            <span>
                              Claim <code>{claimId.slice(0, 8)}</code> · Balls:{" "}
                              {item.response.ball_seqs.length}
                            </span>
                            <button
                              type="button"
                              className="ghost-btn drs-btn"
                              disabled={drsLoadingId === claimId}
                              onClick={() => void handleChallengeClaim(claimId)}
                            >
                              {drsLoadingId === claimId ? "Reviewing…" : "Challenge (DRS)"}
                            </button>
                          </div>
                        )}
                        {verdict && (
                          <div className={`drs-box drs-${verdict.verdict}`} role="status">
                            <strong>
                              {verdict.verdict === "upheld"
                                ? "DRS UPHELD — Claim verified (review used)"
                                : "DRS OVERTURNED — Claim wrong (review retained!)"}
                            </strong>
                            <p className="drs-detail">
                              Claimed: <code>{verdict.originalValue}</code> · Recomputed:{" "}
                              <code>{verdict.recomputedValue}</code>
                            </p>
                            <p className="drs-detail">
                              Supporting balls ({verdict.supportingBalls.length}):{" "}
                              {verdict.supportingBalls
                                .map(
                                  (b) => `#${b.seq} (${b.runs_bat + b.extras}${b.wicket ? "W" : ""})`
                                )
                                .join(", ")}
                            </p>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          )}

          {activeTab === "leaderboard" && (
            <section
              id="panel-leaderboard"
              role="tabpanel"
              aria-labelledby="tab-leaderboard"
              className="panel-card"
            >
              <div className="section-row">
                <h2 className="section-heading" style={{ margin: 0 }}>
                  <span className="heading-accent" aria-hidden="true" />
                  Fan Leaderboard
                </h2>
                <button type="button" className="ghost-btn" onClick={() => void loadLeaderboard()}>
                  Refresh
                </button>
              </div>

              {lbLoading && leaderboard.length === 0 ? (
                <p className="muted-text">Loading rankings…</p>
              ) : lbError ? (
                <p className="error-text" role="alert">
                  {lbError}
                </p>
              ) : leaderboard.length === 0 ? (
                <p className="muted-text">
                  No ranked fans yet. Lock a prediction to get on the board!
                </p>
              ) : (
                <div className="table-wrap">
                  <table className="lb-table">
                    <thead>
                      <tr>
                        <th scope="col">Rank</th>
                        <th scope="col">Fan</th>
                        <th scope="col">Pts</th>
                        <th scope="col">Exact</th>
                        <th scope="col">Picks</th>
                      </tr>
                    </thead>
                    <tbody>
                      {leaderboard.map((row) => (
                        <tr key={row.user_id}>
                          <td>
                            <span
                              className={`rank-badge ${row.rank <= 3 ? `rank-${row.rank}` : ""}`}
                            >
                              {row.rank}
                            </span>
                          </td>
                          <td>
                            <strong>{row.name}</strong>
                          </td>
                          <td className="num-strong">{row.points}</td>
                          <td>{row.exact_hits}</td>
                          <td>{row.predictions_scored}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}
        </main>
      </div>

      {showAuth && (
        <AuthModal
          apiUrl={API_URL}
          onClose={() => setShowAuth(false)}
          onAuthenticated={handleAuthenticated}
        />
      )}
    </>
  );
}
