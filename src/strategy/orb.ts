import type { BreakoutState, OpeningRange, Quote, Targets, Side } from "../types.js";

export interface OrbRules {
  bufferPct: number;
  minRangePct: number;
}

export interface Breakout {
  state: BreakoutState;
  /** Positive distance beyond the relevant range edge, in percent. 0 when inside. */
  breakoutPct: number;
}

/** Range height as a percentage of the range low. */
export function rangePct(range: OpeningRange): number {
  if (range.low <= 0) return 0;
  return ((range.high - range.low) / range.low) * 100;
}

/**
 * The opening range is the day's high/low as of (session open + rangeMinutes).
 * The live feed only exposes cumulative day high/low, so a snapshot taken at
 * the end of the window *is* the opening range - no tick data required.
 */
export function captureOpeningRange(quotes: Iterable<Quote>, capturedAt: string): Map<string, OpeningRange> {
  const ranges = new Map<string, OpeningRange>();
  for (const q of quotes) {
    if (!(q.high > 0) || !(q.low > 0) || q.high < q.low) continue;
    ranges.set(q.symbol, { high: q.high, low: q.low, capturedAt });
  }
  return ranges;
}

export function evaluateBreakout(
  quote: Quote,
  range: OpeningRange,
  rules: OrbRules,
  previous: BreakoutState | undefined,
): Breakout {
  const buffer = (range.high * rules.bufferPct) / 100;
  const upper = range.high + buffer;
  const lower = range.low - buffer;

  if (quote.ltp > upper) {
    return { state: "call", breakoutPct: ((quote.ltp - range.high) / range.high) * 100 };
  }
  if (quote.ltp < lower) {
    return { state: "put", breakoutPct: ((range.low - quote.ltp) / range.low) * 100 };
  }
  // Re-entered the range after breaking out: a failed breakout, worth flagging.
  if (previous === "call") return { state: "failed-call", breakoutPct: 0 };
  if (previous === "put") return { state: "failed-put", breakoutPct: 0 };
  return { state: "inside", breakoutPct: 0 };
}

export function sideOf(state: BreakoutState): Side | null {
  if (state === "call") return "call";
  if (state === "put") return "put";
  return null;
}

/**
 * 1R = the opening range height, measured from the breakout edge.
 * Stop sits at the opposite edge of the range.
 */
export function buildTargets(range: OpeningRange, side: Side): Targets {
  const height = range.high - range.low;
  if (side === "call") {
    return { stop: round2(range.low), t1: round2(range.high + height), t2: round2(range.high + 2 * height) };
  }
  return { stop: round2(range.high), t1: round2(range.low - height), t2: round2(range.low - 2 * height) };
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
