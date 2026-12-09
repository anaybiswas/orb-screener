export type Side = "call" | "put";

export type BreakoutState = "inside" | "call" | "put" | "failed-call" | "failed-put";

export interface Quote {
  symbol: string;
  series: string;
  open: number;
  high: number;
  low: number;
  ltp: number;
  prevClose: number;
  volume: number;
  /** Day turnover in crore rupees, as reported by the feed. */
  turnoverCr: number;
  yearHigh: number;
  yearLow: number;
  changePct30d: number;
  /** Feed timestamp, IST, format "YYYY-MM-DD HH:mm:ss". History-sourced quotes carry a synthetic timestamp. */
  timestamp: string;
  /** ISO timestamp of when the feed produced this snapshot. */
  feedUpdatedAt: string;
  /** Which MCP server provided this quote. "market" = live cmmkt feed; "history" = last-known price from bhavcopy. */
  source: "market" | "history";
}

export interface HistoryStats {
  symbol: string;
  avgVolume20d: number | null;
  annualVolPct: number | null;
  dailyVolPct: number | null;
  fetchedAt: string;
}

export interface OpeningRange {
  high: number;
  low: number;
  capturedAt: string;
}

export interface StrikeSuggestion {
  strike: number;
  optionType: "CE" | "PE";
  expiry: string;
  interval: number;
  note: string;
}

export interface Targets {
  stop: number;
  t1: number;
  t2: number;
}

export interface Candidate {
  symbol: string;
  quote: Quote;
  side: Side | null;
  state: BreakoutState;
  openingRange: OpeningRange | null;
  /** Distance beyond the range edge, in percent of the edge price. */
  breakoutPct: number | null;
  /** Today's volume pace vs the 20-day average, 1.0 = average. */
  rvol: number | null;
  atrPct: number | null;
  gapPct: number;
  turnoverCr: number;
  score: number;
  reasons: string[];
  strike: StrikeSuggestion | null;
  targets: Targets | null;
  indices: string[];
  lot: number | null;
  /** How many of the enabled ORB quality conditions passed. */
  conditionsPassed: number;
  /** Total number of enabled conditions. */
  totalConditions: number;
  /** Is this a pre-breakout setup (approaching OR edge)? */
  preBreakout: boolean;
  /** Distance from OR edge as percent (negative = inside range, positive = beyond edge). */
  preBreakoutDistancePct: number | null;
  /** Momentum score 0-100 based on price velocity + volume acceleration. */
  momentumScore: number;
}

export interface Signal extends Candidate {
  side: Side;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface UniverseFile {
  generatedAt: string;
  sources: Record<string, unknown>;
  counts: {
    fnoStocks: number;
    fnoIndexUnderlyings: number;
    indices: Record<string, number>;
    candidates: number;
    inIndicesButNotFno: number;
  };
  inIndicesButNotFno: string[];
  fno: Record<string, { lot: number; underlying: string }>;
  fnoIndices: Record<string, { lot: number; underlying: string }>;
  indices: Record<string, string[]>;
  screened: string[];
}

export interface TelegramAlertConfig {
  enabled: boolean;
  /** Env var (or .env key) holding the bot token. Never stored in config.json. */
  botTokenEnv: string;
  /** Env var (or .env key) holding the target chat id. */
  chatIdEnv: string;
  /** Only alert for signals at or above this score. */
  minScore: number;
  maxPerDay: number;
  /** Minimum seconds between two alerts for the same symbol+side. */
  cooldownSeconds: number;
  onlyDuringSession: boolean;
  /** Send an "armed", "stale feed" and daily-summary notice in addition to signals. */
  heartbeat: boolean;
}

export interface GoogleSheetsAlertConfig {
  enabled: boolean;
  /** Path to the service account JSON key file. */
  serviceAccountPath: string | null;
  /** Google Sheet ID (the long ID in the sheet URL). */
  sheetId: string | null;
}

export interface AlertStatus {
  enabled: boolean;
  reason: string | null;
  sentToday: number;
  lastError: string | null;
}

export interface ScoreWeights {
  breakout: number;
  rvol: number;
  atr: number;
  gap: number;
  index: number;
  liquidity: number;
}

export interface AppConfig {
  server: { port: number };
  mcp: {
    market: { url: string; timeoutMs: number };
    history: { url: string; timeoutMs: number };
  };
  session: {
    timezone: string;
    open: string;
    close: string;
    rangeMinutes: number;
    entryCutoff: string;
    pollSeconds: number;
  };
  filters: {
    minPrice: number;
    maxPrice: number;
    minTurnoverCr: number;
    minRangePct: number;
    breakoutBufferPct: number;
    minRvol: number;
    atrPctBand: [number, number];
    requireCloseAboveVWAP: boolean;
    requireHighAbovePrevClose: boolean;
    requireStrongCandle: boolean;
    minBreakoutDistancePct: number;
    requireTimeAfter: number;
    requireIndexAlignment: boolean;
    minConditionsPassed: number;
    /** Distance from OR edge to flag as pre-breakout (percent). */
    preBreakoutBufferPct: number;
    /** Minimum RVOL for pre-breakout watch list. */
    preBreakoutMinRvol: number;
    /** Minimum momentum score for pre-breakout alert. */
    preBreakoutMinScore: number;
    /** Send Telegram alerts for pre-breakout setups. */
    enablePreBreakoutAlerts: boolean;
  };
  score: { profile: "balanced" | "momentum" | "reliability"; maxSignalsPerSide: number };
  alerts: { telegram: TelegramAlertConfig; googleSheets: GoogleSheetsAlertConfig };
  strikes: {
    bands: { upTo: number | null; interval: number }[];
    expiryRule: "last-thursday";
  };
  history: {
    enabled: boolean;
    days: number;
    bootstrapConcurrency: number;
    refreshHours: number;
  };
  universe: { indices: string[]; refreshHours: number };
}

export type MarketPhase =
  | "pre-open"
  | "capturing-range"
  | "live"
  | "after-cutoff"
  | "closed"
  | "holiday";

export interface EngineState {
  phase: MarketPhase;
  istTime: string;
  marketDate: string;
  rangeCapturedAt: string | null;
  /** "opening" = captured at the end of the window; "approximate" = app started mid-session. */
  rangeSource: "opening" | "approximate" | null;
  lastPollAt: string | null;
  feedTimestamp: string | null;
  stale: boolean;
  staleReason: string | null;
  universeSize: number;
  quotesSeen: number;
  historyLoaded: number;
  /** How many quotes came from each MCP server this poll. */
  quotesBySource: { market: number; history: number };
  /** Which server supplied the authoritative feed timestamp. */
  feedSource: "market" | "history" | null;
  errors: string[];
  config: AppConfig;
  universe: { generatedAt: string; counts: UniverseFile["counts"] };
  alerts: AlertStatus;
  summary: { call: number; put: number; inside: number; failed: number };
  /** Pre-breakout watch list - stocks approaching OR edge. */
  preBreakouts: PreBreakout[];
}

export interface PreBreakout {
  symbol: string;
  side: "call" | "put";
  ltp: number;
  orEdge: number; // OR high for call, OR low for put
  distancePct: number; // distance from edge as percent
  rvol: number | null;
  momentumScore: number;
  firstSeenAt: string;
}

export interface EngineSnapshot {
  state: EngineState;
  candidates: Candidate[];
  signals: Signal[];
  preBreakouts: PreBreakout[];
}
