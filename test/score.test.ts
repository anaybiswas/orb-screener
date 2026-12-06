import { describe, expect, it } from "vitest";
import { SCORE_PROFILES } from "../src/config.js";
import { scoreBreakout } from "../src/strategy/score.js";

const base = {
  side: "call" as const,
  breakoutPct: 0.6,
  rvol: 2.5,
  atrPct: 2.2,
  gapPct: 0.8,
  turnoverCr: 120,
};

const ctx = {
  weights: SCORE_PROFILES.balanced,
  atrBand: [1.2, 5.0] as [number, number],
  minTurnoverCr: 5,
  indexBias: 0.8,
};

describe("scoreBreakout", () => {
  it("scores a strong aligned breakout highly", () => {
    const { score } = scoreBreakout(base, ctx);
    expect(score).toBeGreaterThan(60);
    expect(score).toBeLessThanOrEqual(100);
  });

  it("scores a weak, misaligned breakout poorly", () => {
    const { score } = scoreBreakout(
      { ...base, breakoutPct: 0.05, rvol: 0.8, atrPct: 12, gapPct: -1.5, turnoverCr: 5 },
      { ...ctx, indexBias: -0.9 },
    );
    expect(score).toBeLessThan(25);
  });

  it("stays within 0..100 for extreme inputs", () => {
    const { score } = scoreBreakout({ ...base, breakoutPct: 50, rvol: 99, turnoverCr: 100000 }, ctx);
    expect(score).toBeLessThanOrEqual(100);
    expect(score).toBeGreaterThanOrEqual(0);
  });

  it("moments profile rewards high RVOL more than reliability does", () => {
    const input = { ...base, rvol: 4, gapPct: 0.05, breakoutPct: 0.2 };
    const momentum = scoreBreakout(input, { ...ctx, weights: SCORE_PROFILES.momentum }).score;
    const reliability = scoreBreakout(input, { ...ctx, weights: SCORE_PROFILES.reliability }).score;
    expect(momentum).toBeGreaterThan(reliability);
  });

  it("treats missing history as neutral rather than zero", () => {
    const withNulls = scoreBreakout({ ...base, rvol: null, atrPct: null }, ctx).score;
    expect(withNulls).toBeGreaterThan(0);
    expect(Number.isFinite(withNulls)).toBe(true);
  });

  it("explains itself", () => {
    const { reasons } = scoreBreakout(base, ctx);
    expect(reasons.join(" ")).toContain("RVOL 2.5x");
    expect(reasons.join(" ")).toContain("index aligned");
  });
});
