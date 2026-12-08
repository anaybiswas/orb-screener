import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfig } from "../src/config.js";
import { ScreenerEngine, type UniverseView } from "../src/engine.js";
import type { ToolCaller } from "../src/mcp/client.js";
import type { IstNow } from "../src/util/time.js";
import { SignalAlerter } from "../src/notify/telegram.js";

/** Minimal universe for the simulation. */
function makeUniverse(symbols: string[]): UniverseView {
  return {
    symbolsFor: () => [...symbols],
    indicesOf: (s: string) => (s.startsWith("B") ? ["BANKNIFTY"] : ["NIFTY50"]),
    lotOf: () => 500,
    isHoliday: () => false,
    generatedAt: "2026-12-03T00:00:00.000Z",
    counts: { fnoStocks: 219, fnoIndexUnderlyings: 6, indices: {}, candidates: symbols.length, inIndicesButNotFno: 0 },
  };
}

interface Session {
  /** symbol -> [open, high, low, ltp, prevClose, volume, turnoverCr] */
  quotes: Record<string, [number, number, number, number, number, number, number]>;
  timestamp: string;
}

class FakeFeed implements ToolCaller {
  session: Session;
  constructor(public sessions: Session[]) {
    this.session = sessions[0] as Session;
  }

  async callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    switch (name) {
      case "cm_get_equity_stocks": {
        const stocks = Object.entries(this.session.quotes).map(([symbol, q]) => ({
          symbol,
          series: "EQ",
          openPrice: q[0],
          highPrice: q[1],
          lowPrice: q[2],
          lastTradedPrice: q[3],
          preClosePrice: q[4],
          volume: q[5],
          value: q[6],
          fiftyTwoWeekHigh: q[3] * 1.4,
          fiftyTwoWeekLow: q[3] * 0.6,
          perChange30d: 2,
          latestTimestamp: this.session.timestamp,
        }));
        return { updatedAt: new Date().toISOString(), returned: stocks.length, stocks } as T;
      }
      case "cm_get_stock_quote": {
        const symbol = String(args.symbol);
        const q = this.session.quotes[symbol];
        if (!q) throw new Error(`unknown symbol ${symbol}`);
        return {
          updatedAt: new Date().toISOString(),
          stock: { symbol, series: "EQ", openPrice: q[0], highPrice: q[1], lowPrice: q[2], lastTradedPrice: q[3], preClosePrice: q[4], volume: q[5], value: q[6] },
        } as T;
      }
      case "cm_get_index_quote": {
        const name = String(args.indexName);
        const up = name === "NIFTY 50";
        return { index: { indexName: name, last: 25800, open: 25700, high: 25900, low: 25650, previousClose: 25750, timeVal: this.session.timestamp } } as T;
      }
      case "get_volume_analysis":
        return { symbol: args.symbol, avg_volume: 1_000_000, days_analysed: 20 } as T;
      case "get_volatility":
        return { symbol: args.symbol, daily_volatility_pct: 2.0, annualized_volatility_pct: 31.7 } as T;
      default:
        throw new Error(`unexpected tool ${name}`);
    }
  }
}

/** IST clock helper for a given HH:mm on a Wednesday. */
function clockAt(hhmm: string): IstNow {
  const [hour, minute] = hhmm.split(":").map(Number);
  return {
    year: 2026,
    month: 12,
    day: 3,
    hour: hour ?? 0,
    minute: minute ?? 0,
    second: 0,
    date: "2026-12-03",
    minutes: (hour ?? 0) * 60 + (minute ?? 0),
    weekday: 3,
    clock: `${hhmm}:00`,
  };
}

const SESSION_1: Session = {
  timestamp: "2026-12-03 09:29:00",
  quotes: {
    //            open  high  low   ltp   prev  volume   turnover
    AAA: [101, 102, 100, 101, 100.5, 500_000, 5.0],
    BBB: [203, 206, 200, 203, 204, 500_000, 10.0],
    CCC: [301, 303, 300, 302, 301, 500_000, 15.0],
    DDD: [402, 405, 400, 403, 402, 500_000, 20.0],
    EEE: [55.5, 56, 55, 55.5, 55.2, 500_000, 2.7],
  },
};

const SESSION_2: Session = {
  timestamp: "2026-12-03 09:45:00",
  quotes: {
    AAA: [101, 104, 100, 105, 100.5, 900_000, 9.4], // breakout up
    BBB: [203, 206, 190, 189, 210, 900_000, 17.1], // breakout down
    CCC: [301, 303, 300, 302, 301, 500_000, 15.0], // still inside
    DDD: [402, 407, 400, 407.5, 402, 900_000, 36.5], // breakout up ...
    EEE: [55.5, 56, 54.4, 54.0, 55.2, 900_000, 4.9], // breakout down
  },
};

const SESSION_3: Session = {
  timestamp: "2026-12-03 09:52:00",
  quotes: {
    ...SESSION_2.quotes,
    DDD: [402, 407, 400, 403, 402, 900_000, 70], // ... then back inside -> failed
  },
};

async function makeEngine(feed: FakeFeed, clock: { value: IstNow }) {
  const config = mergeConfig(DEFAULT_CONFIG, {
    history: { enabled: true },
    filters: {
      minPrice: 50,
      minTurnoverCr: 0.1,
      minRangePct: 0.1,
      breakoutBufferPct: 0.05,
      minRvol: 1.0,
      atrPctBand: [0, 100],
      requireCloseAboveVWAP: false,
      requireHighAbovePrevClose: false,
      requireStrongCandle: false,
      minBreakoutDistancePct: 0,
      requireTimeAfter: 0,
      requireIndexAlignment: false,
      minConditionsPassed: 1,
    },
    score: { profile: "balanced", maxSignalsPerSide: 10 },
    universe: { indices: ["NIFTY50", "BANKNIFTY"] },
  });
  const engine = new ScreenerEngine(config, makeUniverse(Object.keys(SESSION_1.quotes)), {
    market: feed,
    history: feed,
    clock: () => clock.value,
    historyCachePath: null,
    sessionLogDir: null,
  });
  await engine.init();
  await engine.bootstrapHistory();
  return engine;
}

describe("ScreenerEngine end-to-end", () => {
  it("captures the opening range, then emits call and put signals", async () => {
    const feed = new FakeFeed([SESSION_1]);
    const clock = { value: clockAt("09:29") };
    const engine = await makeEngine(feed, clock);

    // 09:29 - inside the range window: capture only, no signals.
    let snap = await engine.refreshNow();
    expect(snap.state.phase).toBe("capturing-range");
    expect(snap.state.rangeSource).toBe("opening");
    expect(snap.signals).toHaveLength(0);
    expect(snap.candidates.every((c) => c.openingRange !== null)).toBe(true);

    // 09:46 - live: prices have broken out in both directions.
    feed.session = SESSION_2;
    clock.value = clockAt("09:46");
    snap = await engine.refreshNow();

    expect(snap.state.phase).toBe("live");
    expect(snap.state.stale).toBe(false);

    const bySymbol = new Map(snap.signals.map((s) => [s.symbol, s]));
    expect(bySymbol.get("AAA")?.side).toBe("call");
    expect(bySymbol.get("BBB")?.side).toBe("put");
    expect(bySymbol.get("DDD")?.side).toBe("call");
    expect(bySymbol.get("EEE")?.side).toBe("put");
    // CCC never left the range.
    expect(bySymbol.has("CCC")).toBe(false);

    const aaa = bySymbol.get("AAA");
    expect(aaa?.score).toBeGreaterThan(0);
    expect(aaa?.rvol).toBeGreaterThan(1);
    expect(aaa?.strike?.optionType).toBe("CE");
    expect(aaa?.strike?.strike).toBe(105); // 103.5 rounds to the 5-point strike grid
    expect(aaa?.targets).toEqual({ stop: 100, t1: 104, t2: 106 });
    expect(aaa?.lot).toBe(500);

    const bbb = bySymbol.get("BBB");
    expect(bbb?.strike?.optionType).toBe("PE");
    expect(bbb?.targets).toEqual({ stop: 206, t1: 194, t2: 188 });

    expect(snap.state.summary.call).toBeGreaterThanOrEqual(2);
    expect(snap.state.summary.put).toBeGreaterThanOrEqual(2);
  });

  it("drops a signal and flags failure when price falls back inside the range", async () => {
    const feed = new FakeFeed([SESSION_1, SESSION_2, SESSION_3]);
    const clock = { value: clockAt("09:29") };
    const engine = await makeEngine(feed, clock);
    await engine.refreshNow();

    feed.session = SESSION_2;
    clock.value = clockAt("09:46");
    let snap = await engine.refreshNow();
    expect(snap.signals.some((s) => s.symbol === "DDD")).toBe(true);

    feed.session = SESSION_3;
    clock.value = clockAt("09:52");
    snap = await engine.refreshNow();

    expect(snap.signals.some((s) => s.symbol === "DDD")).toBe(false);
    expect(snap.candidates.find((c) => c.symbol === "DDD")?.state).toBe("failed-call");
    expect(snap.state.summary.failed).toBeGreaterThanOrEqual(1);
  });

  it("suppresses signals when the feed is stale", async () => {
    const feed = new FakeFeed([SESSION_1]);
    const clock = { value: clockAt("09:29") };
    const engine = await makeEngine(feed, clock);
    await engine.refreshNow();

    // 10:20 clock, but the feed still claims 09:45 - 35 minutes behind.
    feed.session = SESSION_2;
    clock.value = clockAt("10:20");
    const snap = await engine.refreshNow();

    expect(snap.state.stale).toBe(true);
    expect(snap.state.staleReason).toContain("behind");
    expect(snap.signals).toHaveLength(0);
  });

  it("applies the price and range filters", async () => {
    const feed = new FakeFeed([SESSION_1]);
    const clock = { value: clockAt("09:29") };
    const config = mergeConfig(DEFAULT_CONFIG, {
      filters: {
        minPrice: 150,
        minTurnoverCr: 0.1,
        minRangePct: 0.1,
        breakoutBufferPct: 0.05,
        minRvol: 1.0,
        atrPctBand: [0, 100],
        requireCloseAboveVWAP: false,
        requireHighAbovePrevClose: false,
        requireStrongCandle: false,
        minBreakoutDistancePct: 0,
        requireTimeAfter: 0,
        requireIndexAlignment: false,
        minConditionsPassed: 1,
      },
      universe: { indices: ["NIFTY50", "BANKNIFTY"] },
    });
    const engine = new ScreenerEngine(config, makeUniverse(Object.keys(SESSION_1.quotes)), {
      market: feed,
      history: feed,
      clock: () => clock.value,
      historyCachePath: null,
      sessionLogDir: null,
    });
    await engine.init();
    await engine.refreshNow();

    feed.session = SESSION_2;
    clock.value = clockAt("09:46");
    const snap = await engine.refreshNow();

    // AAA (~103) and EEE (~54) are below the 150 floor, so they cannot signal.
    expect(snap.signals.some((s) => s.symbol === "AAA")).toBe(false);
    expect(snap.signals.some((s) => s.symbol === "EEE")).toBe(false);
    expect(snap.signals.some((s) => s.symbol === "BBB")).toBe(true);
  });
});

describe("operational notices", () => {
  function noticeEngine() {
    const sent: string[] = [];
    const alerter = new SignalAlerter(
      async (text) => {
        sent.push(text);
        return { ok: true };
      },
      // Score floor above 100 keeps signal alerts out of `sent`, leaving only notices.
      { minScore: 101, maxPerDay: 40, cooldownSeconds: 0, onlyDuringSession: true },
      () => 0,
    );
    const config = mergeConfig(DEFAULT_CONFIG, {
      filters: {
        minPrice: 50,
        minTurnoverCr: 0.1,
        minRangePct: 0.1,
        breakoutBufferPct: 0.05,
        minRvol: 1.0,
        atrPctBand: [0, 100],
        requireCloseAboveVWAP: false,
        requireHighAbovePrevClose: false,
        requireStrongCandle: false,
        minBreakoutDistancePct: 0,
        requireTimeAfter: 0,
        requireIndexAlignment: false,
        minConditionsPassed: 1,
      },
      score: { profile: "balanced", maxSignalsPerSide: 10 },
      universe: { indices: ["NIFTY50", "BANKNIFTY"] },
    });
    const feed = new FakeFeed([{ ...SESSION_1, timestamp: "2026-12-03 09:16:00" }]);
    const clock = { value: clockAt("09:16") };
    const engine = new ScreenerEngine(config, makeUniverse(Object.keys(SESSION_1.quotes)), {
      market: feed,
      history: feed,
      clock: () => clock.value,
      historyCachePath: null,
      sessionLogDir: null,
      alerts: alerter,
    });
    return { engine, feed, clock, sent };
  }

  it("sends one 'armed' notice at the open and one summary at the close", async () => {
    const { engine, feed, clock, sent } = noticeEngine();

    await engine.refreshNow();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("armed");
    expect(sent[0]).toContain("2026-12-03");

    feed.session = SESSION_2;
    clock.value = clockAt("09:46");
    await engine.refreshNow();
    // Still just the armed notice - signals are not notices.
    expect(sent).toHaveLength(1);

    clock.value = clockAt("15:31");
    await engine.refreshNow();
    expect(sent.some((m) => m.includes("Session summary"))).toBe(true);
    const summary = sent.find((m) => m.includes("Session summary")) as string;
    expect(summary).toContain("call");
    expect(summary).toContain("put");

    // A later poll on the same date must not repeat either notice.
    clock.value = clockAt("15:36");
    await engine.refreshNow();
    expect(sent.filter((m) => m.includes("Session summary"))).toHaveLength(1);
  });

  it("warns once when the feed goes stale during the session", async () => {
    const { engine, feed, clock, sent } = noticeEngine();
    await engine.refreshNow(); // 09:16, armed

    feed.session = SESSION_2; // feed timestamp 09:45
    clock.value = clockAt("10:20");
    await engine.refreshNow();
    expect(sent.some((m) => m.includes("Feed problem"))).toBe(true);

    const before = sent.length;
    clock.value = clockAt("10:21");
    await engine.refreshNow();
    expect(sent).toHaveLength(before);
  });
});
