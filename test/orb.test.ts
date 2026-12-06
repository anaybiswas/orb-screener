import { describe, expect, it } from "vitest";
import { buildTargets, captureOpeningRange, evaluateBreakout, rangePct, sideOf } from "../src/strategy/orb.js";
import type { OpeningRange, Quote } from "../src/types.js";

const rules = { bufferPct: 0.1, minRangePct: 0.35 };
const range: OpeningRange = { high: 100, low: 98, capturedAt: "09:30:00" };

function quote(ltp: number, high = 100, low = 98): Quote {
  return {
    symbol: "TEST",
    series: "EQ",
    open: 99,
    high,
    low,
    ltp,
    prevClose: 99,
    volume: 1000,
    turnoverCr: 10,
    yearHigh: 150,
    yearLow: 50,
    changePct30d: 1,
    timestamp: "2026-12-03 09:45:00",
    feedUpdatedAt: new Date().toISOString(),
    source: "market",
  };
}

describe("evaluateBreakout", () => {
  it("flags a call when price clears the high plus buffer", () => {
    // buffer = 100 * 0.1% = 0.1 -> threshold 100.1
    const result = evaluateBreakout(quote(100.5), range, rules, undefined);
    expect(result.state).toBe("call");
    expect(result.breakoutPct).toBeCloseTo(0.5, 4);
  });

  it("does not flag a call when price sits inside the buffer zone", () => {
    expect(evaluateBreakout(quote(100.05), range, rules, undefined).state).toBe("inside");
  });

  it("flags a put when price loses the low minus buffer", () => {
    // threshold 98 - 0.098 = 97.902
    const result = evaluateBreakout(quote(97.5), range, rules, undefined);
    expect(result.state).toBe("put");
    expect(result.breakoutPct).toBeCloseTo(((98 - 97.5) / 98) * 100, 4);
  });

  it("marks a failed breakout when price returns inside the range", () => {
    expect(evaluateBreakout(quote(99.5), range, rules, "call").state).toBe("failed-call");
    expect(evaluateBreakout(quote(99.5), range, rules, "put").state).toBe("failed-put");
  });

  it("stays inside when there was no prior breakout", () => {
    expect(evaluateBreakout(quote(99.5), range, rules, "inside").state).toBe("inside");
  });

  it("maps states to trade sides", () => {
    expect(sideOf("call")).toBe("call");
    expect(sideOf("put")).toBe("put");
    expect(sideOf("inside")).toBeNull();
    expect(sideOf("failed-call")).toBeNull();
  });
});

describe("captureOpeningRange", () => {
  it("uses the day high/low at capture time", () => {
    const ranges = captureOpeningRange([quote(99, 101, 98.5)], "09:30:00");
    expect(ranges.get("TEST")).toEqual({ high: 101, low: 98.5, capturedAt: "09:30:00" });
  });

  it("skips unusable quotes", () => {
    const bad = { ...quote(99), high: 0, low: 0 };
    expect(captureOpeningRange([bad], "09:30:00").size).toBe(0);
  });
});

describe("rangePct", () => {
  it("measures the range against the low", () => {
    expect(rangePct(range)).toBeCloseTo(((100 - 98) / 98) * 100, 4);
  });

  it("is zero for a degenerate range", () => {
    expect(rangePct({ high: 100, low: 0, capturedAt: "" })).toBe(0);
  });
});

describe("buildTargets", () => {
  it("puts the stop at the opposite edge and targets at 1R/2R", () => {
    expect(buildTargets(range, "call")).toEqual({ stop: 98, t1: 102, t2: 104 });
    expect(buildTargets(range, "put")).toEqual({ stop: 100, t1: 96, t2: 94 });
  });
});
