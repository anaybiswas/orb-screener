import type { ScoreWeights, Side } from "../types.js";

export interface ScoreContext {
  weights: ScoreWeights;
  atrBand: [number, number];
  minTurnoverCr: number;
  /** -1 (indices clearly breaking down) .. +1 (indices clearly breaking up), null when unknown. */
  indexBias: number | null;
}

export interface Scored {
  score: number;
  reasons: string[];
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Breakout distance, normalised so 1% beyond the edge scores full marks. */
function breakoutComponent(breakoutPct: number): number {
  return clamp01(breakoutPct / 1.0);
}

/** Relative volume: 1x = 0, 3x = full marks. */
function rvolComponent(rvol: number | null): number {
  if (rvol === null || !Number.isFinite(rvol)) return 0.5; // neutral until history loads
  return clamp01((rvol - 1) / 2);
}

/** Full marks inside the preferred ATR band, tapering to zero one band-width outside. */
function atrComponent(atrPct: number | null, band: [number, number]): number {
  if (atrPct === null || !Number.isFinite(atrPct) || atrPct <= 0) return 0.5;
  const [lo, hi] = band;
  if (atrPct >= lo && atrPct <= hi) return 1;
  const width = Math.max(hi - lo, 0.5);
  if (atrPct < lo) return clamp01(1 - (lo - atrPct) / width);
  return clamp01(1 - (atrPct - hi) / width);
}

/** Gap aligned with the trade direction; 2% gap scores full marks. */
function gapComponent(gapPct: number, side: Side): number {
  const aligned = side === "call" ? gapPct > 0 : gapPct < 0;
  if (!aligned) return 0;
  return clamp01(Math.abs(gapPct) / 2);
}

/** Index alignment: does Nifty 50 / Bank Nifty lean the same way? */
function indexComponent(bias: number | null, side: Side): number {
  if (bias === null) return 0.5;
  const aligned = side === "call" ? bias : -bias;
  return clamp01(aligned);
}

/** Liquidity: 1x the floor scores 0, 20x scores full marks (log scale). */
function liquidityComponent(turnoverCr: number, minTurnoverCr: number): number {
  if (turnoverCr <= 0) return 0;
  const floor = Math.max(minTurnoverCr, 0.5);
  const ratio = turnoverCr / floor;
  return clamp01(Math.log10(ratio) / Math.log10(20));
}

export function scoreBreakout(input: {
  side: Side;
  breakoutPct: number;
  rvol: number | null;
  atrPct: number | null;
  gapPct: number;
  turnoverCr: number;
}, ctx: ScoreContext): Scored {
  const w = ctx.weights;
  const total = Object.values(w).reduce((a, b) => a + b, 0) || 1;

  const components = {
    breakout: breakoutComponent(input.breakoutPct),
    rvol: rvolComponent(input.rvol),
    atr: atrComponent(input.atrPct, ctx.atrBand),
    gap: gapComponent(input.gapPct, input.side),
    index: indexComponent(ctx.indexBias, input.side),
    liquidity: liquidityComponent(input.turnoverCr, ctx.minTurnoverCr),
  };

  const raw =
    components.breakout * w.breakout +
    components.rvol * w.rvol +
    components.atr * w.atr +
    components.gap * w.gap +
    components.index * w.index +
    components.liquidity * w.liquidity;

  const score = Math.round((raw / total) * 1000) / 10;

  const reasons: string[] = [];
  reasons.push(`breakout ${input.breakoutPct >= 0 ? "+" : ""}${input.breakoutPct.toFixed(2)}%`);
  if (input.rvol !== null && Number.isFinite(input.rvol)) reasons.push(`RVOL ${input.rvol.toFixed(1)}x`);
  if (input.atrPct !== null && Number.isFinite(input.atrPct)) reasons.push(`ATR ${input.atrPct.toFixed(1)}%`);
  if (components.gap > 0) reasons.push(`gap ${input.gapPct > 0 ? "+" : ""}${input.gapPct.toFixed(2)}% aligned`);
  if (ctx.indexBias !== null && components.index > 0) {
    reasons.push(`index aligned (${ctx.indexBias > 0 ? "up" : "down"} ${Math.abs(ctx.indexBias * 100).toFixed(0)}%)`);
  }
  reasons.push(`turnover ₹${input.turnoverCr.toFixed(0)}cr`);

  return { score, reasons };
}
