/**
 * Signal Tracker - Tracks every ORB breakout signal and records performance
 * at 15min, 30min, 45min intervals. Generates a 2-hour summary for Telegram.
 *
 * Data structure per signal:
 * {
 *   symbol: string,
 *   side: "call" | "put",
 *   entryPrice: number,
 *   entryTime: string (HH:mm:ss),
 *   entryDate: string (YYYY-MM-DD),
 *   scores: { 15m: {price, changePct} | null, 30m: {...}, 45m: {...} },
 *   maxFavourable: number,   // best price movement in favour
 *   maxAdverse: number,      // worst price movement against
 *   outcome: "bullseye" | "fakeout" | "pending" | "closed"
 * }
 */

import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ROOT } from "../paths.js";

interface SignalPricePoint {
  price: number;
  changePct: number;
}

interface TrackedSignal {
  symbol: string;
  side: "call" | "put";
  entryPrice: number;
  entryTime: string;      // HH:mm:ss
  entryDate: string;      // YYYY-MM-DD
  score15m: SignalPricePoint | null;
  score30m: SignalPricePoint | null;
  score45m: SignalPricePoint | null;
  maxFavourable: number;  // best % movement in trade direction
  maxAdverse: number;     // worst % movement against trade
  outcome: "bullseye" | "fakeout" | "pending" | "closed";
}

interface TradeResult {
  symbol: string;
  side: string;
  entryPrice: number;
  entryTime: string;
  scores: {
    "15m": { price: number; changePct: number } | null;
    "30m": { price: number; changePct: number } | null;
    "45m": { price: number; changePct: number } | null;
  };
  maxFavourable: number;
  maxAdverse: number;
  outcome: string;
}

export class SignalTracker {
  private activeSignals: Map<string, TrackedSignal> = new Map();
  private completedSignals: TrackedSignal[] = [];
  private readonly logFile: string;

  constructor(logFile = join(ROOT, "data", "signal-tracker.csv")) {
    this.logFile = logFile;
    this.ensureLogFile();
  }

  private async ensureLogFile(): Promise<void> {
    try {
      await appendFile(this.logFile, "");
    } catch {
      await mkdir(dirname(this.logFile), { recursive: true });
      await appendFile(this.logFile, "timestamp,symbol,side,entryPrice,entryTime,score15m_pct,score30m_pct,score45m_pct,maxFavourable,maxAdverse,outcome\n");
    }
  }

  /**
   * Register a new breakout signal that just fired.
   */
  async trackSignal(signal: {
    symbol: string;
    side: "call" | "put";
    ltp: number;
    firstSeenAt: string;
  }): Promise<void> {
    const now = new Date();
    const entryTime = now.toTimeString().slice(0, 8); // HH:mm:ss
    const entryDate = now.toISOString().slice(0, 10); // YYYY-MM-DD

    const tracked: TrackedSignal = {
      symbol: signal.symbol,
      side: signal.side,
      entryPrice: signal.ltp,
      entryTime,
      entryDate,
      score15m: null,
      score30m: null,
      score45m: null,
      maxFavourable: 0,
      maxAdverse: 0,
      outcome: "pending",
    };

    this.activeSignals.set(signal.symbol, tracked);
    console.log(`[orb] Tracked signal: ${signal.symbol} ${signal.side} @ ₹${signal.ltp} at ${entryTime}`);
  }

  /**
   * Call this every poll cycle (every 60s) to update active signals
   * with current prices and check for 15m/30m/45m milestones.
   */
  async updatePrices(symbols: Map<string, { ltp: number }>): Promise<void> {
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();

    for (const [symbol, signal] of this.activeSignals) {
      const currentQuote = symbols.get(symbol);
      if (!currentQuote) continue;

      const currentPrice = currentQuote.ltp;
      const entryPrice = signal.entryPrice;
      const side = signal.side;

      // Calculate current P&L percentage
      const pctChange = side === "call"
        ? ((currentPrice - entryPrice) / entryPrice) * 100
        : ((entryPrice - currentPrice) / entryPrice) * 100;

      // Update max favourable / adverse
      if (pctChange > signal.maxFavourable) signal.maxFavourable = pctChange;
      if (pctChange < signal.maxAdverse) signal.maxAdverse = pctChange;

      // Parse entry time to check milestones
      const parts = signal.entryTime.split(":");
      const entryH = Number(parts[0]);
      const entryM = Number(parts[1]);
      const entryMinutes = entryH * 60 + entryM;
      const minutesElapsed = nowMinutes - entryMinutes;

      // Record 15m snapshot
      if (minutesElapsed >= 15 && !signal.score15m) {
        signal.score15m = { price: currentPrice, changePct: pctChange };
      }

      // Record 30m snapshot
      if (minutesElapsed >= 30 && !signal.score30m) {
        signal.score30m = { price: currentPrice, changePct: pctChange };
      }

      // Record 45m snapshot
      if (minutesElapsed >= 45 && !signal.score45m) {
        signal.score45m = { price: currentPrice, changePct: pctChange };
      }

      // Mark as closed after 45 minutes
      if (minutesElapsed >= 45 && signal.outcome === "pending") {
        signal.outcome = this.determineOutcome(signal);
        this.completedSignals.push(signal);
        this.activeSignals.delete(symbol);
        await this.logSignalToCSV(signal);
      }
    }
  }

  private determineOutcome(signal: TrackedSignal): "bullseye" | "fakeout" | "closed" {
    // Bullseye: price moved favourably by at least 0.5% and stayed there
    // Fakeout: price moved against by more than 0.5% or broke back
    if (signal.maxFavourable >= 0.5) return "bullseye";
    if (signal.maxAdverse <= -0.5) return "fakeout";
    return "closed";
  }

  private async logSignalToCSV(signal: TrackedSignal): Promise<void> {
    const row = [
      new Date().toISOString(),
      signal.symbol,
      signal.side,
      signal.entryPrice,
      signal.entryTime,
      signal.score15m?.changePct?.toFixed(2) ?? "",
      signal.score30m?.changePct?.toFixed(2) ?? "",
      signal.score45m?.changePct?.toFixed(2) ?? "",
      signal.maxFavourable.toFixed(2),
      signal.maxAdverse.toFixed(2),
      signal.outcome,
    ].join(",");
    await appendFile(this.logFile, row + "\n");
  }

  /**
   * Generate the 2-hour performance summary message for Telegram.
   * Call this every 2 hours during market hours.
   */
  async generatePerformanceReport(): Promise<string> {
    const completed = [...this.completedSignals];
    this.completedSignals = []; // Reset after generating report

    if (completed.length === 0) {
      return "📊 <b>ORB Screener · 2-Hour Summary</b>\n\nNo signals fired in this period.";
    }

    const bullseyeCount = completed.filter(s => s.outcome === "bullseye").length;
    const fakeoutCount = completed.filter(s => s.outcome === "fakeout").length;
    const closedCount = completed.filter(s => s.outcome === "closed").length;
    const total = completed.length;
    const winRate = total > 0 ? ((bullseyeCount / total) * 100).toFixed(1) : "0";

    let message = `<b>📊 ORB Screener · 2-Hour Performance</b>\n`;
    message += `<b>${new Date().toISOString().slice(0, 10)} IST</b>\n`;
    message += `─────────────────────────\n`;
    message += `<b>Total:</b> ${total} | <b>✅ Bullseye:</b> ${bullseyeCount} | <b>❌ Fakeout:</b> ${fakeoutCount} | <b>➖ Closed:</b> ${closedCount}\n`;
    message += `<b>Win Rate:</b> ${winRate}%\n`;
    message += `─────────────────────────\n`;

    for (const s of completed) {
      const sideIcon = s.side === "call" ? "🟢" : "🔴";
      const outcomeIcon = s.outcome === "bullseye" ? "✅" : s.outcome === "fakeout" ? "❌" : "➖";

      message += `\n${sideIcon} <b>${s.symbol}</b> | ${s.side.toUpperCase()}\n`;
      message += `   Entry: ₹${s.entryPrice.toFixed(2)} @ ${s.entryTime}\n`;
      message += `   15m: ${s.score15m?.changePct?.toFixed(2) ?? "–"}% · 30m: ${s.score30m?.changePct?.toFixed(2) ?? "–"}% · 45m: ${s.score45m?.changePct?.toFixed(2) ?? "–"}%\n`;
      message += `   Max +:${s.maxFavourable.toFixed(2)}% · Max -:${s.maxAdverse.toFixed(2)}% · ${outcomeIcon} ${s.outcome}\n`;
    }

    message += `\n─────────────────────────\n`;
    message += `<i>Update .env or config to adjust sensitivity. Not investment advice.</i>`;

    return message;
  }

  /**
   * Get all completed signals for manual review.
   */
  getCompletedSignals(): TrackedSignal[] {
    return [...this.completedSignals];
  }

  /**
   * Get all currently active signals.
   */
  getActiveSignals(): TrackedSignal[] {
    return [...this.activeSignals.values()];
  }
}
