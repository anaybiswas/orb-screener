import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SCORE_PROFILES } from "./config.js";
import { HistoryStore } from "./data/history.js";
import { fetchIndexQuotes, fetchQuotesDual, type DualQuoteResult, type IndexQuote } from "./data/market.js";

import { McpClient, type ToolCaller } from "./mcp/client.js";
import { resolveAlerter, type SignalAlerter } from "./notify/telegram.js";
import { CsvSignalLogger } from "./notify/csv-logger.js";
import { GoogleSheetsLogger } from "./notify/sheets.js";
import { SignalTracker } from "./notify/signal-tracker.js";
import { DATA_DIR } from "./paths.js";
import { buildTargets, captureOpeningRange, evaluateBreakout, rangePct, round2, sideOf } from "./strategy/orb.js";
import { scoreBreakout } from "./strategy/score.js";
import { suggestStrike } from "./strategy/strikes.js";
import type {
  AppConfig,
  BreakoutState,
  Candidate,
  EngineSnapshot,
  EngineState,
  MarketPhase,
  OpeningRange,
  PreBreakout,
  Quote,
  Side,
  Signal,
  StrikeSuggestion,
  Targets,
  UniverseFile,
} from "./types.js";
import { istNow, minutesToHHMM, parseHHMM, timestampMinutes, type IstNow } from "./util/time.js";

const INDEX_SYMBOLS = ["NIFTY 50", "NIFTY BANK"];
const STALE_AFTER_MINUTES = 15;

/**
 * Fraction of the session elapsed, used to put today's cumulative volume on the
 * same footing as a full-day average. Outside the session the feed holds a
 * completed day, so the fraction is 1 - not a tiny number that would inflate
 * relative volume enormously.
 */
export function sessionFraction(nowMinutes: number, open: number, close: number): number {
  const raw = (nowMinutes - open) / Math.max(1, close - open);
  if (raw <= 0 || raw >= 1) return 1;
  return Math.max(0.05, raw);
}

export function computePhase(config: AppConfig, now: ReturnType<typeof istNow>, isHoliday: boolean): MarketPhase {
  if (isHoliday) return "holiday";
  if (now.weekday === 0 || now.weekday === 6) return "closed";
  const open = parseHHMM(config.session.open);
  const close = parseHHMM(config.session.close);
  const cutoff = parseHHMM(config.session.entryCutoff);
  const m = now.minutes;
  if (m < open) return "pre-open";
  if (m < open + config.session.rangeMinutes) return "capturing-range";
  if (m > close) return "closed";
  if (m > cutoff) return "after-cutoff";
  return "live";
}

export interface UniverseView {
  symbolsFor(indices: string[]): string[];
  indicesOf(symbol: string): string[];
  lotOf(symbol: string): number | null;
  isHoliday(date: string): boolean;
  readonly generatedAt: string;
  readonly counts: UniverseFile["counts"];
}

export interface EngineDeps {
  market?: ToolCaller;
  history?: ToolCaller;
  /** Injectable clock so sessions can be simulated deterministically. */
  clock?: () => IstNow;
  /** Override the history cache file; null keeps history in memory only. */
  historyCachePath?: string | null;
  /** Override the signal CSV directory; null disables logging. */
  sessionLogDir?: string | null;
  /** Override the alerter; null disables alerts. */
  alerts?: SignalAlerter | null;
  /** CSV signal logger; null disables CSV logging. */
  csvLogger?: CsvSignalLogger | null;
  /** Google Sheets signal logger; null disables sheet logging. */
  sheetsLogger?: GoogleSheetsLogger | null;
  /** Signal tracker for performance reporting; null disables signal tracking. */
  signalTracker?: SignalTracker | null;
}

export class ScreenerEngine extends EventEmitter {
  private readonly market: ToolCaller;
  private readonly historyClient: ToolCaller;
  private readonly history: HistoryStore;
  private readonly now: () => IstNow;
  private readonly sessionLogDir: string | null;
  private readonly alerter: SignalAlerter | null;
  private readonly alertsEnabled: boolean;
  private readonly alertsReason: string | null;
  private readonly csvLogger: CsvSignalLogger | null;
  private readonly sheetsLogger: GoogleSheetsLogger | null;
  private readonly signalTracker: SignalTracker;

  private ranges = new Map<string, OpeningRange>();
  private prevStates = new Map<string, BreakoutState>();
  private signals = new Map<string, Signal>();
  private candidates: Candidate[] = [];
  private indexQuotes = new Map<string, IndexQuote>();
  private failedThisSession = new Set<string>();

  private phase: MarketPhase = "closed";
  private lastPollAt: string | null = null;
  private feedTimestamp: string | null = null;
  private feedSource: "market" | "history" | null = null;
  private quotesBySource = { market: 0, history: 0 };
  private rangeCapturedAt: string | null = null;
  private rangeSource: "opening" | "approximate" | null = null;
  private staleReason: string | null = null;

  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private disposed = false;

  /** Daily operational notices: armed, stale feed, session summary. */
  private noticeDay: string | null = null;
  private readonly noticesSent = new Set<string>();
  private dayTally = { call: 0, put: 0 };

  /** Pre-breakout watch list - stocks approaching OR edge. */
  private preBreakouts: PreBreakout[] = [];

  /** Symbols already alerted as pre-breakout (to avoid repeat alerts). */
  private readonly preBreakoutAlerted = new Set<string>();

  /** Last time a 2-hour performance report was sent (minutes since midnight). */
  private lastPerformanceReport: number | null = null;

  constructor(
    private config: AppConfig,
    private readonly universe: UniverseView,
    deps: EngineDeps = {},
  ) {
    super();
    this.market = deps.market ?? new McpClient(config.mcp.market.url, config.mcp.market.timeoutMs);
    this.historyClient = deps.history ?? new McpClient(config.mcp.history.url, config.mcp.history.timeoutMs);
    this.now = deps.clock ?? (() => istNow());
    this.sessionLogDir = deps.sessionLogDir === undefined ? join(DATA_DIR, "sessions") : deps.sessionLogDir;

    if (deps.alerts === undefined) {
      const resolved = resolveAlerter(config.alerts.telegram, process.env);
      this.alerter = resolved.alerter;
      this.alertsEnabled = resolved.enabled;
      this.alertsReason = resolved.reason;
    } else {
      this.alerter = deps.alerts;
      this.alertsEnabled = deps.alerts !== null;
      this.alertsReason = deps.alerts === null ? "disabled" : null;
    }
    const cachePath = deps.historyCachePath === undefined ? undefined : deps.historyCachePath;
    this.history = cachePath === undefined
      ? new HistoryStore(this.historyClient, config.history.refreshHours)
      : new HistoryStore(this.historyClient, config.history.refreshHours, cachePath);

    this.csvLogger = deps.csvLogger ?? new CsvSignalLogger(join(DATA_DIR, "signals-log.csv"));
    this.sheetsLogger = deps.sheetsLogger ?? new GoogleSheetsLogger(
      config.alerts.googleSheets.serviceAccountPath,
      config.alerts.googleSheets.sheetId,
    );
    this.signalTracker = deps.signalTracker ?? new SignalTracker(join(DATA_DIR, "signal-tracker.csv"));
  }

  get universeSize(): number {
    return this.universe.symbolsFor(this.config.universe.indices).length;
  }

  get historyLoaded(): number {
    return this.history.size;
  }

  get configRef(): AppConfig {
    return this.config;
  }

  async init(): Promise<void> {
    await this.history.load();
  }

  /** Kicks off the (slow) per-symbol history bootstrap without blocking startup. */
  startHistoryBootstrap(): void {
    void this.bootstrapHistory()
      .then(() => {
        // Re-poll so RVOL/ATR light up as soon as the history lands, instead of
        // waiting for the next scheduled poll.
        if (!this.disposed && !this.polling) return this.refreshNow();
        return undefined;
      })
      .catch((err: unknown) => this.pushError(`history bootstrap: ${(err as Error).message}`));
  }

  async bootstrapHistory(): Promise<void> {
    if (!this.config.history.enabled) return;
    const symbols = this.universe.symbolsFor(this.config.universe.indices);
    await this.history.bootstrap(symbols, this.config.history.days, this.config.history.bootstrapConcurrency);
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
  }

  stop(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  setConfig(next: AppConfig): void {
    const indexChanged = JSON.stringify(next.universe.indices) !== JSON.stringify(this.config.universe.indices);
    this.config = next;
    if (indexChanged) {
      this.ranges.clear();
      this.prevStates.clear();
      this.signals.clear();
      this.startHistoryBootstrap();
    }
  }

  private pushError(message: string): void {
    const stamped = `${new Date().toISOString()} ${message}`;
    this.lastErrors = [stamped, ...this.lastErrors].slice(0, 5);
    this.emit("snapshot", this.getSnapshot());
  }

  private lastErrors: string[] = [];

  async refreshNow(): Promise<EngineSnapshot> {
    await this.tick(true);
    return this.getSnapshot();
  }

  private async tick(force = false): Promise<void> {
    if (this.disposed || this.polling) return;
    this.polling = true;
    try {
      await this.pollOnce();
    } catch (err) {
      this.pushError((err as Error).message);
    } finally {
      this.polling = false;
      if (!force) this.schedule();
    }
  }

  private schedule(): void {
    if (this.disposed) return;
    const base = this.config.session.pollSeconds * 1000;
    const interval = this.phase === "closed" || this.phase === "holiday" || this.phase === "pre-open" ? Math.max(120_000, base * 5) : base;
    this.timer = setTimeout(() => void this.tick(), interval);
  }

  private async pollOnce(): Promise<void> {
    const now = this.now();
    if (this.noticeDay !== now.date) {
      this.noticeDay = now.date;
      this.noticesSent.clear();
      this.preBreakoutAlerted.clear();
      this.dayTally = { call: 0, put: 0 };
    }
    // Transient Telegram send errors should not persist across polls.
    this.alerter?.clearError();
    this.phase = computePhase(this.config, now, this.universe.isHoliday(now.date));
    const symbols = this.universe.symbolsFor(this.config.universe.indices);

    const dual = await fetchQuotesDual(this.market, this.historyClient, symbols, now.date);
    const quotes = dual.quotes;
    this.lastPollAt = new Date().toISOString();
    this.feedSource = dual.feedSource;
    this.quotesBySource = dual.bySource;

    // Only market-sourced quotes carry a real feed timestamp; history quotes are
    // last-known prices with a synthetic timestamp, so they don't anchor staleness.
    const marketQuotes = [...quotes.values()].filter((q) => q.source === "market");
    const feedEntry = marketQuotes[0] ?? quotes.values().next().value;
    this.feedTimestamp = feedEntry?.timestamp ?? null;

    const evaluating = this.phase === "live" || this.phase === "after-cutoff";
    const capturing = this.phase === "capturing-range";

    if (capturing) {
      this.ranges = captureOpeningRange(quotes.values(), now.clock);
      this.rangeCapturedAt = now.clock;
      this.rangeSource = "opening";
    } else if (evaluating) {
      if (!this.ranges.size) {
        // Started mid-session: a true opening range cannot be recovered, so use
        // the day's range so far and label it as approximate.
        this.ranges = captureOpeningRange(quotes.values(), now.clock);
        this.rangeCapturedAt = now.clock;
        this.rangeSource = "approximate";
      }
      this.indexQuotes = await fetchIndexQuotes(this.market, INDEX_SYMBOLS);
    }

    this.staleReason = this.computeStaleReason(now, evaluating || capturing);

    const open = parseHHMM(this.config.session.open);
    const close = parseHHMM(this.config.session.close);
    const frac = sessionFraction(now.minutes, open, close);
    const bias = this.indexBias();

    const built: Candidate[] = [];
    for (const quote of quotes.values()) {
      built.push(this.buildCandidate(quote, evaluating, frac, bias, now.date, now.minutes));
    }
    built.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
    this.candidates = built;

    // Track signal prices for performance reporting
    const quoteMap = new Map<string, { ltp: number }>();
    for (const q of quotes.values()) {
      quoteMap.set(q.symbol, { ltp: q.ltp });
    }
    await this.signalTracker.updatePrices(quoteMap);

    // Build pre-breakout watch list - stocks approaching OR edge but not yet broken out
    this.preBreakouts = built
      .filter((c) => c.preBreakout && c.preBreakoutDistancePct !== null)
      .map((c): PreBreakout => {
        const range = c.openingRange!;
        const side: "call" | "put" = c.quote.ltp < range.high ? "call" : "put";
        return {
          symbol: c.symbol,
          side,
          ltp: c.quote.ltp,
          orEdge: side === "call" ? range.high : range.low,
          distancePct: c.preBreakoutDistancePct!,
          rvol: c.rvol,
          momentumScore: c.momentumScore,
          firstSeenAt: now.clock,
        };
      })
      .sort((a, b) => b.momentumScore - a.momentumScore);

    // Send pre-breakout alerts for newly approaching symbols
    if (evaluating && this.config.filters.enablePreBreakoutAlerts && this.alerter) {
      for (const pb of this.preBreakouts) {
        if (this.preBreakoutAlerted.has(pb.symbol)) continue;
        const msg =
          `🎯 <b>PRE-BREAKOUT</b> · ${pb.symbol} · ${pb.side.toUpperCase()}\n` +
          `LTP: ₹${pb.ltp.toFixed(2)} · OR Edge: ₹${pb.orEdge.toFixed(2)}\n` +
          `Distance: ${pb.distancePct.toFixed(2)}% · RVOL: ${pb.rvol?.toFixed(1) ?? "–"}x\n` +
          `Momentum Score: ${pb.momentumScore}/100\n` +
          `Time: ${pb.firstSeenAt} IST\n` +
          `<i>Watch for breakout confirmation — not a signal yet.</i>`;
        void this.alerter
          .sendNotice(msg, `prebreakout:${pb.symbol}`, 300_000)
          .then((result) => {
            if (result.sent) {
              this.preBreakoutAlerted.add(pb.symbol);
              console.log(`[orb] pre-breakout alert sent: ${pb.symbol} ${pb.side}`);
            } else {
              console.log(`[orb] pre-breakout alert skipped: ${pb.symbol} (${result.reason})`);
            }
          })
          .catch((err: unknown) => console.error(`[orb] pre-breakout alert failed: ${(err as Error).message}`));
      }
    }

    if (evaluating && !this.staleReason) {
      this.updateSignals(built, now.clock);
    }

    this.maybeSendNotices(now);

    // 2-hour performance report
    const nowMinutes = now.hour * 60 + now.minute;
    if (this.lastPerformanceReport === null || nowMinutes - this.lastPerformanceReport >= 120) {
      if (this.phase === "live" || this.phase === "after-cutoff" || this.phase === "capturing-range") {
        const report = await this.signalTracker.generatePerformanceReport();
        if (this.alerter) {
          void this.alerter.sendNotice(report, `performance-report:${now.date}`, 0);
        }
        this.lastPerformanceReport = nowMinutes;
      }
    }

    this.emit("snapshot", this.getSnapshot());
  }

  /**
   * Operational Telegram notices so a silent day is distinguishable from a
   * dead screener: one "armed" message at the open, one warning if the feed
   * goes stale, and one summary at the close.
   */
  private maybeSendNotices(now: IstNow): void {
    if (!this.alerter || !this.config.alerts.telegram.heartbeat) return;

    const open = parseHHMM(this.config.session.open);
    const close = parseHHMM(this.config.session.close);
    const total = this.universe.symbolsFor(this.config.universe.indices).length;

    if (now.minutes >= open && now.minutes < close && !this.noticesSent.has("armed")) {
      this.noticesSent.add("armed");
      const seen = this.candidates.length;
      const rangeEnd = minutesToHHMM(open + this.config.session.rangeMinutes);
      const lines = [
        `<b>ORB Screener armed</b> · ${now.date}`,
        "",
        seen === 0
          ? `⚠️ The feed returned <b>0 of ${total}</b> symbols. No signals until it recovers.`
          : `${seen}/${total} symbols · history ${this.history.size}/${total} · feed ${this.feedTimestamp ?? "n/a"}`,
        this.rangeSource === "approximate"
          ? "Started mid-session, so the opening range is <b>approximate</b> (day range so far)."
          : `Range ${this.config.session.open}–${rangeEnd}, signals after that.`,
        "",
        "<i>Not investment advice.</i>",
      ];
      this.sendNotice(lines.join("\n"), `armed:${now.date}`);
    }

    const livePhase =
      this.phase === "capturing-range" || this.phase === "live" || this.phase === "after-cutoff";
    if (livePhase && this.staleReason && !this.noticesSent.has("stale")) {
      this.noticesSent.add("stale");
      this.sendNotice(
        `<b>Feed problem</b> · ${now.date}\n${this.staleReason}\nSignals are suppressed until data is current.`,
        `stale:${now.date}`,
      );
    }

    if (
      now.minutes >= close &&
      !this.noticesSent.has("summary") &&
      // Don't spam an empty summary if the app started after close with no activity.
      (this.dayTally.call + this.dayTally.put > 0 || this.failedThisSession.size > 0 || this.signals.size > 0)
    ) {
      this.noticesSent.add("summary");
      const top = [...this.signals.values()].sort((a, b) => b.score - a.score).slice(0, 3);
      const lines = [
        `<b>Session summary</b> · ${now.date}`,
        "",
        `Signals fired: <b>${this.dayTally.call} call</b> · <b>${this.dayTally.put} put</b>`,
        `Failed breakouts: ${this.failedThisSession.size}`,
      ];
      if (top.length) {
        lines.push("", "Still beyond the range at close:");
        for (const s of top) lines.push(`• ${s.symbol} ${s.side.toUpperCase()} · score ${s.score.toFixed(1)}`);
      }
      lines.push("", "<i>Not investment advice.</i>");
      this.sendNotice(lines.join("\n"), `summary:${now.date}`);
    }
  }

  private sendNotice(text: string, key: string): void {
    const alerter = this.alerter;
    if (!alerter) return;
    void alerter
      .sendNotice(text, key)
      .then((result) => {
        if (result.sent) console.log(`[orb] notice sent: ${key}`);
        else if (result.reason) console.log(`[orb] notice skipped: ${key} (${result.reason})`);
      })
      .catch((err: unknown) => console.error(`[orb] notice failed: ${(err as Error).message}`));
  }

  private computeStaleReason(now: ReturnType<typeof istNow>, livePhase: boolean): string | null {
    if (!livePhase) return null;
    if (!this.feedTimestamp) return "no feed timestamp yet";
    const minutes = timestampMinutes(this.feedTimestamp);
    if (minutes === null) return null;
    const diff = now.minutes - minutes;
    if (diff > STALE_AFTER_MINUTES) {
      return `feed is ${diff} min behind (last tick ${this.feedTimestamp}) - signals suppressed`;
    }
    if (diff < -5) {
      return `feed timestamp ${this.feedTimestamp} is in the future relative to IST clock`;
    }
    return null;
  }

  /** -1..+1: how strongly the tracked indices are leaning, measured against their open. */
  private indexBias(): number | null {
    if (!this.indexQuotes.size) return null;
    const moves: number[] = [];
    for (const idx of this.indexQuotes.values()) {
      if (idx.open > 0) moves.push(((idx.last - idx.open) / idx.open) * 100);
    }
    if (!moves.length) return null;
    const avg = moves.reduce((a, b) => a + b, 0) / moves.length;
    return Math.max(-1, Math.min(1, avg / 0.5));
  }

  private buildCandidate(quote: Quote, evaluating: boolean, frac: number, bias: number | null, date: string, nowMinutes: number): Candidate {
    const range = this.ranges.get(quote.symbol) ?? null;
    const gapPct = quote.prevClose > 0 && quote.open > 0 ? ((quote.open - quote.prevClose) / quote.prevClose) * 100 : 0;
    const stats = this.history.get(quote.symbol);
    const rvol =
      stats?.avgVolume20d && stats.avgVolume20d > 0 && quote.volume > 0
        ? quote.volume / stats.avgVolume20d / frac
        : null;
    const atrPct = stats?.dailyVolPct ?? null;

    // VWAP = turnover (rupees) / volume (shares). turnoverCr is in crores (1 crore = 10^7).
    const vwap = quote.volume > 0 ? (quote.turnoverCr * 1e7) / quote.volume : null;

    // Candle body ratio: |close - open| / (high - low). Shows conviction.
    const candleBodyRange = Math.max(quote.high - quote.low, 0.001);
    const bodyRatio = Math.abs(quote.ltp - quote.open) / candleBodyRange;

    let state: BreakoutState = "inside";
    let breakoutPct: number | null = null;
    if (evaluating && range) {
      const result = evaluateBreakout(
        quote,
        range,
        { bufferPct: this.config.filters.breakoutBufferPct, minRangePct: this.config.filters.minRangePct },
        this.prevStates.get(quote.symbol),
      );
      state = result.state;
      breakoutPct = result.breakoutPct;
      this.prevStates.set(quote.symbol, state);
    }

    const side = sideOf(state);
    const indices = this.universe.indicesOf(quote.symbol);

    // --- Pre-breakout detection ---
    let preBreakout = false;
    let preBreakoutDistancePct: number | null = null;
    let preBreakoutSide: "call" | "put" | null = null;
    let orEdge: number | null = null;

    if (range && !side) {
      // Not broken out yet, but check if approaching the edge
      const bufferPct = this.config.filters.preBreakoutBufferPct;
      const upperEdge = range.high * (1 + bufferPct / 100);
      const lowerEdge = range.low * (1 - bufferPct / 100);

      // Distance from OR edge as percent (negative = inside, positive = beyond)
      const distFromHigh = ((quote.ltp - range.high) / range.high) * 100;
      const distFromLow = ((range.low - quote.ltp) / range.low) * 100;

      // Call setup: price approaching OR high from below
      if (quote.ltp <= range.high && distFromHigh >= -bufferPct && distFromHigh < 0) {
        preBreakout = true;
        preBreakoutSide = "call";
        orEdge = range.high;
        preBreakoutDistancePct = distFromHigh;
      }
      // Put setup: price approaching OR low from above
      else if (quote.ltp >= range.low && distFromLow >= -bufferPct && distFromLow < 0) {
        preBreakout = true;
        preBreakoutSide = "put";
        orEdge = range.low;
        preBreakoutDistancePct = distFromLow;
      }
    }

    // Momentum score 0-100 based on price velocity + volume + alignment
    let momentumScore = 0;
    if (side && range) {
      // Breakout momentum: higher RVOL + higher breakout distance + gap alignment
      const rvolScore = rvol ? Math.min(rvol / 3, 1) * 40 : 0; // up to 40 points
      const breakoutScore = Math.min(Math.abs(breakoutPct || 0) / 2, 1) * 30; // up to 30 points
      const gapScore = Math.min(Math.abs(gapPct) / 2, 1) * 20; // up to 20 points
      const biasScore = bias ? (bias > 0 && side === "call" || bias < 0 && side === "put") ? 10 : 0 : 0; // up to 10 points
      momentumScore = Math.round(rvolScore + breakoutScore + gapScore + biasScore);
    } else if (preBreakout && preBreakoutSide && range) {
      const bufferPct = this.config.filters.preBreakoutBufferPct;
      const proximityScore = Math.min(Math.abs(preBreakoutDistancePct || 0) / bufferPct, 1) * 40;
      const rvolScore = rvol ? Math.min(rvol / 2, 1) * 30 : 0;
      const priceScore = gapPct ? Math.min(Math.abs(gapPct) / 2, 1) * 20 : 0;
      const biasScore = bias ? (bias > 0 && preBreakoutSide === "call" || bias < 0 && preBreakoutSide === "put") ? 10 : 0 : 0;
      momentumScore = Math.round(proximityScore + rvolScore + priceScore + biasScore);
      if (momentumScore < this.config.filters.preBreakoutMinScore) {
        preBreakout = false;
        preBreakoutSide = null;
        preBreakoutDistancePct = null;
        orEdge = null;
      }
    }

    // --- Condition tracking for fakeout reduction ---
    let conditionsPassed = 0;
    let totalConditions = 0;

    // Condition 1: Breakout above/below opening range (always required)
    if (side && range) {
      conditionsPassed += 1;
      totalConditions += 1;

      // Condition 2: Close above VWAP (call) / below VWAP (put)
      if (this.config.filters.requireCloseAboveVWAP && vwap !== null) {
        totalConditions += 1;
        const vwapOk = side === "call" ? quote.ltp > vwap : quote.ltp < vwap;
        if (vwapOk) conditionsPassed += 1;
      }

      // Condition 3: Volume strength (RVOL >= minRvol, default 1.5)
      totalConditions += 1;
      if (rvol !== null && rvol >= this.config.filters.minRvol) conditionsPassed += 1;

      // Condition 4: High above previous close (call) / low below previous close (put)
      if (this.config.filters.requireHighAbovePrevClose && quote.prevClose > 0) {
        totalConditions += 1;
        const prevHighOk = side === "call" ? quote.high > quote.prevClose : quote.low < quote.prevClose;
        if (prevHighOk) conditionsPassed += 1;
      }

      // Condition 5: Strong candle body (> 50% of range)
      if (this.config.filters.requireStrongCandle) {
        totalConditions += 1;
        if (bodyRatio >= 0.5) conditionsPassed += 1;
      }

      // Condition 6: Breakout distance beyond edge >= minBreakoutDistancePct
      totalConditions += 1;
      if (breakoutPct !== null && Math.abs(breakoutPct) >= this.config.filters.minBreakoutDistancePct) conditionsPassed += 1;
    } else {
      totalConditions = 0;
    }

    let score = 0;
    let reasons: string[] = [];
    let strike: StrikeSuggestion | null = null;
    let targets: Targets | null = null;

    if (side && range) {
      const scored = scoreBreakout(
        { side, breakoutPct: breakoutPct ?? 0, rvol, atrPct, gapPct, turnoverCr: quote.turnoverCr },
        {
          weights: SCORE_PROFILES[this.config.score.profile],
          atrBand: this.config.filters.atrPctBand,
          minTurnoverCr: this.config.filters.minTurnoverCr,
          indexBias: bias,
        },
      );
      score = scored.score;
      reasons = scored.reasons;
      strike = suggestStrike(side, quote.ltp, date, this.config.strikes);
      targets = buildTargets(range, side);
    }

    return {
      symbol: quote.symbol,
      quote,
      side,
      state,
      openingRange: range,
      breakoutPct: breakoutPct === null ? null : round2(breakoutPct),
      rvol: rvol === null ? null : round2(rvol),
      atrPct: atrPct === null ? null : round2(atrPct),
      gapPct: round2(gapPct),
      turnoverCr: round2(quote.turnoverCr),
      score,
      reasons,
      strike,
      targets,
      indices,
      lot: this.universe.lotOf(quote.symbol),
      conditionsPassed,
      totalConditions,
      preBreakout,
      preBreakoutDistancePct: preBreakoutDistancePct === null ? null : round2(preBreakoutDistancePct),
      momentumScore,
    };
  }

  private passesGates(c: Candidate, frac: number, nowMinutes: number, bias: number | null): boolean {
    const f = this.config.filters;
    if (c.quote.ltp < f.minPrice || c.quote.ltp > f.maxPrice) return false;
    if (c.turnoverCr < f.minTurnoverCr * Math.max(frac, 0.15)) return false;
    if (!c.openingRange) return false;
    if (rangePct(c.openingRange) < f.minRangePct) return false;
    if (c.rvol !== null && c.rvol < f.minRvol) return false;

    // VWAP filter: close must be above VWAP (call) / below VWAP (put)
    if (f.requireCloseAboveVWAP && c.quote.volume > 0) {
      const vwap = (c.turnoverCr * 1e7) / c.quote.volume;
      if (c.side === "call" && c.quote.ltp <= vwap) return false;
      if (c.side === "put" && c.quote.ltp >= vwap) return false;
    }

    // Previous high filter: high above prev close (call) / low below prev close (put)
    if (f.requireHighAbovePrevClose && c.quote.prevClose > 0) {
      if (c.side === "call" && c.quote.high <= c.quote.prevClose) return false;
      if (c.side === "put" && c.quote.low >= c.quote.prevClose) return false;
    }

    // Strong candle body: body must be > 50% of candle range (momentum, not doji)
    if (f.requireStrongCandle && c.quote.high > c.quote.low) {
      const bodyRatio = Math.abs(c.quote.ltp - c.quote.open) / (c.quote.high - c.quote.low);
      if (bodyRatio < 0.5) return false;
    }

    // Breakout distance: must break beyond edge by at least minBreakoutDistancePct
    if (f.minBreakoutDistancePct > 0 && c.openingRange) {
      const range = c.openingRange;
      const breakoutDistPct = c.side === "call"
        ? ((c.quote.ltp - range.high) / range.high) * 100
        : ((range.low - c.quote.ltp) / range.low) * 100;
      if (breakoutDistPct < f.minBreakoutDistancePct) return false;
    }

    // Time filter: breakouts after this time only (avoid opening chaos)
    if (f.requireTimeAfter > 0 && nowMinutes < f.requireTimeAfter) return false;

    // Index alignment: index bias must align with breakout direction
    if (f.requireIndexAlignment && bias !== null) {
      if (c.side === "call" && bias <= 0) return false; // call needs bullish bias
      if (c.side === "put" && bias >= 0) return false;   // put needs bearish bias
    }

    // Minimum conditions passed
    if (c.conditionsPassed < f.minConditionsPassed) return false;

    return true;
  }

  private updateSignals(candidates: Candidate[], clock: string): void {
    const open = parseHHMM(this.config.session.open);
    const close = parseHHMM(this.config.session.close);
    const nowMinutes = parseHHMM(clock.slice(0, 5));
    const frac = sessionFraction(nowMinutes, open, close);

    const qualified = candidates.filter((c) => c.side && this.passesGates(c, frac, nowMinutes, this.indexBias()));
    const keep = new Set<string>();

    for (const side of ["call", "put"] as Side[]) {
      const top = qualified
        .filter((c) => c.side === side)
        .slice(0, this.config.score.maxSignalsPerSide);
      for (const candidate of top) {
        keep.add(candidate.symbol);
        const existing = this.signals.get(candidate.symbol);
        if (existing) {
          existing.lastSeenAt = clock;
          existing.quote = candidate.quote;
          existing.score = candidate.score;
          existing.breakoutPct = candidate.breakoutPct;
          existing.rvol = candidate.rvol;
          existing.reasons = candidate.reasons;
        } else {
          const signal: Signal = {
            ...candidate,
            side,
            firstSeenAt: clock,
            lastSeenAt: clock,
          };
          this.signals.set(candidate.symbol, signal);
          if (side === 'call') this.dayTally.call += 1;
          else this.dayTally.put += 1;
          void this.logSignal(signal);
          this.fireAlert(signal, clock);
          void this.signalTracker.trackSignal({
            symbol: candidate.symbol,
            side,
            ltp: candidate.quote.ltp,
            firstSeenAt: clock,
          });
        }
      }
    }

    for (const [symbol] of [...this.signals]) {
      if (keep.has(symbol)) continue;
      const current = candidates.find((c) => c.symbol === symbol);
      if (current && (current.state === "failed-call" || current.state === "failed-put")) {
        this.failedThisSession.add(symbol);
      }
      this.signals.delete(symbol);
    }
  }

  private fireAlert(signal: Signal, clock: string): void {
    if (!this.alerter) return;
    const inSession = this.phase === "live" || this.phase === "after-cutoff" || this.phase === "capturing-range";
    void this.alerter
      .notify(signal, { date: this.now().date, clock, isSession: inSession })
      .then((result) => {
        if (!result.sent && result.reason) console.log(`[orb] alert skipped for ${signal.symbol}: ${result.reason}`);
        else if (result.sent) console.log(`[orb] alert sent: ${signal.symbol} ${signal.side}`);
        this.emit("snapshot", this.getSnapshot());
      })
      .catch((err: unknown) => console.error(`[orb] alert failed: ${(err as Error).message}`));

    // Also log to CSV and Google Sheets for fakeout tracking
    void this.logSignalToSheets(signal, clock);
  }

  private async logSignalToSheets(signal: Signal, clock: string): Promise<void> {
    const row = {
      symbol: signal.symbol,
      side: signal.side,
      state: signal.state,
      ltp: signal.quote.ltp,
      breakoutPct: signal.breakoutPct,
      rvol: signal.rvol,
      score: signal.score,
      conditionsPassed: signal.conditionsPassed,
      totalConditions: signal.totalConditions,
      strike: signal.strike,
      targets: signal.targets,
      lot: signal.lot,
      firstSeenAt: signal.firstSeenAt,
    };

    // Log to CSV (always on)
    if (this.csvLogger) {
      try {
        await this.csvLogger.log(row);
      } catch (err) {
        console.error(`[orb] CSV log failed: ${(err as Error).message}`);
      }
    }

    // Log to Google Sheets (if configured)
    if (this.sheetsLogger) {
      try {
        await this.sheetsLogger.log({
          timestamp: signal.firstSeenAt,
          symbol: signal.symbol,
          side: signal.side,
          state: signal.state,
          ltp: signal.quote.ltp,
          breakoutPct: signal.breakoutPct,
          rvol: signal.rvol,
          score: signal.score,
          conditionsPassed: signal.conditionsPassed,
          totalConditions: signal.totalConditions,
          strike: signal.strike?.strike == null ? null : String(signal.strike.strike),
          stop: signal.targets?.stop ?? null,
          t1: signal.targets?.t1 ?? null,
          t2: signal.targets?.t2 ?? null,
          lot: signal.lot ?? null,
          firstSeenAt: signal.firstSeenAt,
        });
      } catch (err) {
        console.error(`[orb] Google Sheets log failed: ${(err as Error).message}`);
      }
    }
  }

  /** Sends a one-off Telegram message to confirm the credentials work. */
  async testAlert(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.alerter) return { ok: false, reason: this.alertsReason ?? "alerts disabled" };
    const result = await this.alerter.sendTest(this.now().clock);
    return result.sent ? { ok: true } : { ok: false, reason: result.reason };
  }

  private async logSignal(signal: Signal): Promise<void> {
    if (!this.sessionLogDir) return;
    const now = this.now();
    const dir = this.sessionLogDir;
    const file = join(dir, `signals-${now.date}.csv`);
    const header =
      "captured_at,symbol,side,ltp,or_high,or_low,breakout_pct,rvol,atr_pct,gap_pct,turnover_cr,score,strike,option_type,expiry,stop,t1,t2,indices,lot,reasons\n";
    const row = [
      new Date().toISOString(),
      signal.symbol,
      signal.side,
      signal.quote.ltp,
      signal.openingRange?.high ?? "",
      signal.openingRange?.low ?? "",
      signal.breakoutPct ?? "",
      signal.rvol ?? "",
      signal.atrPct ?? "",
      signal.gapPct,
      signal.turnoverCr,
      signal.score,
      signal.strike?.strike ?? "",
      signal.strike?.optionType ?? "",
      signal.strike?.expiry ?? "",
      signal.targets?.stop ?? "",
      signal.targets?.t1 ?? "",
      signal.targets?.t2 ?? "",
      signal.indices.join("|"),
      signal.lot ?? "",
      `"${signal.reasons.join("; ")}"`,
    ].join(",");
    try {
      await mkdir(dir, { recursive: true });
      const headerNeeded = !(await import("node:fs")).existsSync(file);
      await appendFile(file, (headerNeeded ? header : "") + row + "\n");
    } catch (err) {
      this.pushError(`csv log: ${(err as Error).message}`);
    }
  }

  getSnapshot(): EngineSnapshot {
    const now = this.now();
    const counts = { call: 0, put: 0, inside: 0, failed: 0 };
    for (const c of this.candidates) {
      if (c.state === "call") counts.call += 1;
      else if (c.state === "put") counts.put += 1;
      else if (c.state === "inside") counts.inside += 1;
      else counts.failed += 1;
    }

    const state: EngineState = {
      phase: this.phase,
      istTime: now.clock,
      marketDate: now.date,
      rangeCapturedAt: this.rangeCapturedAt,
      rangeSource: this.rangeSource,
      lastPollAt: this.lastPollAt,
      feedTimestamp: this.feedTimestamp,
      feedSource: this.feedSource,
      quotesBySource: { ...this.quotesBySource },
      stale: this.staleReason !== null,
      staleReason: this.staleReason,
      universeSize: this.universeSize,
      quotesSeen: this.candidates.length,
      historyLoaded: this.history.size,
      errors: this.lastErrors,
      config: this.config,
      universe: { generatedAt: this.universe.generatedAt, counts: this.universe.counts },
      alerts: {
        enabled: this.alertsEnabled,
        reason: this.alertsReason,
        sentToday: this.alerter?.status.sentToday ?? 0,
        lastError: this.alerter?.status.lastError ?? null,
      },
      summary: { ...counts, failed: counts.failed + this.failedThisSession.size },
      preBreakouts: this.preBreakouts,
    };

    const signals = [...this.signals.values()].sort((a, b) => b.score - a.score);
    return { state, candidates: this.candidates, signals, preBreakouts: this.preBreakouts };
  }
}
