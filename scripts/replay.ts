/**
 * Runs the screener against a scripted mock session and prints the table.
 * Useful outside market hours to see what the engine produces.
 *
 *   npm run replay
 *
 * This is a simulation, not real market data - it exists to demonstrate and
 * sanity-check the signal path.
 */
import { DEFAULT_CONFIG, mergeConfig } from "../src/config.js";
import { ScreenerEngine, type UniverseView } from "../src/engine.js";
import type { ToolCaller } from "../src/mcp/client.js";
import type { IstNow } from "../src/util/time.js";

type Row = [open: number, high: number, low: number, ltp: number, prevClose: number, volume: number, turnoverCr: number];

const RANGE: Record<string, Row> = {
  ADANIENT: [2624, 2636.1, 2610, 2620, 2618, 400_000, 120],
  RELIANCE: [1362, 1368, 1355, 1360, 1369.1, 900_000, 300],
  HDFCBANK: [868, 872, 858, 865, 868.05, 1_200_000, 400],
  TCS: [2588, 2595.8, 2550, 2570, 2625.1, 300_000, 150],
  SBIN: [840, 848, 832, 845, 838, 1_500_000, 200],
  AXISBANK: [1408, 1415, 1395, 1400, 1408.8, 800_000, 140],
  ITC: [303, 306, 300, 305, 303.5, 2_000_000, 120],
  LT: [4110, 4160, 4090, 4150, 4110, 200_000, 90],
};

const BREAKOUT: Record<string, Row> = {
  ADANIENT: [2624, 2652, 2610, 2648, 2618, 1_100_000, 300], // above
  RELIANCE: [1362, 1368, 1355, 1341, 1369.1, 2_600_000, 900], // below
  HDFCBANK: [868, 872, 858, 874, 868.05, 3_400_000, 1200], // above
  TCS: [2588, 2595.8, 2540, 2542, 2625.1, 900_000, 400], // below
  SBIN: [840, 848, 832, 846, 838, 4_200_000, 560], // inside
  AXISBANK: [1408, 1415, 1395, 1412, 1408.8, 2_200_000, 400], // inside
  ITC: [303, 306, 300, 307.5, 303.5, 5_000_000, 300], // above
  LT: [4110, 4160, 4090, 4080, 4110, 600_000, 260], // below
};

class ScriptedFeed implements ToolCaller {
  constructor(public quotes: Record<string, Row>, public timestamp: string) {}

  async callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    if (name === "cm_get_equity_stocks" || name === "cm_get_stock_quote") {
      const entries = Object.entries(this.quotes).map(([symbol, q]) => ({
        symbol,
        series: "EQ",
        openPrice: q[0],
        highPrice: q[1],
        lowPrice: q[2],
        lastTradedPrice: q[3],
        preClosePrice: q[4],
        volume: q[5],
        value: q[6],
        latestTimestamp: this.timestamp,
      }));
      return (name === "cm_get_stock_quote" ? { stock: entries[0] } : { updatedAt: new Date().toISOString(), returned: entries.length, stocks: entries }) as T;
    }
    if (name === "cm_get_index_quote") {
      return { index: { indexName: args.indexName, last: 25800, open: 25700, high: 25900, low: 25650, previousClose: 25750, timeVal: this.timestamp } } as T;
    }
    if (name === "get_volume_analysis") return { avg_volume: 1_000_000 } as T;
    if (name === "get_volatility") return { daily_volatility_pct: 2.2, annualized_volatility_pct: 35 } as T;
    throw new Error(`unexpected tool ${name}`);
  }
}

const clockAt = (hhmm: string): IstNow => {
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
};

const universe: UniverseView = {
  symbolsFor: () => Object.keys(RANGE),
  indicesOf: (s) => (["HDFCBANK", "SBIN", "AXISBANK"].includes(s) ? ["NIFTY50", "BANKNIFTY"] : ["NIFTY50"]),
  lotOf: () => 250,
  isHoliday: () => false,
  generatedAt: "simulated",
  counts: { fnoStocks: 219, fnoIndexUnderlyings: 6, indices: {}, candidates: 8, inIndicesButNotFno: 0 },
};

const feed = new ScriptedFeed(RANGE, "2026-12-03 09:29:00");
const clock = { value: clockAt("09:29") };
const config = mergeConfig(DEFAULT_CONFIG, { universe: { indices: ["NIFTY50", "BANKNIFTY"] } });

const engine = new ScreenerEngine(config, universe, { market: feed, history: feed, clock: () => clock.value, historyCachePath: null, sessionLogDir: null });
await engine.init();
await engine.bootstrapHistory();
await engine.refreshNow(); // captures the 09:15-09:30 range

feed.quotes = BREAKOUT;
feed.timestamp = "2026-12-03 09:46:00";
clock.value = clockAt("09:46");
const snap = await engine.refreshNow();

const pad = (v: string | number, n: number) => String(v).padEnd(n);

console.log("\nSimulated session - opening range 09:15-09:30, evaluated 09:46\n");
for (const side of ["call", "put"] as const) {
  const rows = snap.signals.filter((s) => s.side === side);
  console.log(`${side.toUpperCase()} SIDE (${rows.length})`);
  console.log(
    pad("symbol", 11) + pad("ltp", 9) + pad("or high", 9) + pad("or low", 9) + pad("brk%", 8) +
      pad("rvol", 7) + pad("score", 7) + pad("suggested", 12) + pad("stop", 9) + "t1/t2",
  );
  for (const s of rows) {
    console.log(
      pad(s.symbol, 11) + pad(s.quote.ltp, 9) + pad(s.openingRange?.high ?? "-", 9) +
        pad(s.openingRange?.low ?? "-", 9) + pad(s.breakoutPct ?? "-", 8) +
        pad(`${s.rvol ?? "-"}x`, 7) + pad(s.score, 7) +
        pad(`${s.strike?.strike} ${s.strike?.optionType}`, 12) +
        pad(s.targets?.stop ?? "-", 9) + `${s.targets?.t1 ?? "-"} / ${s.targets?.t2 ?? "-"}`,
    );
  }
  console.log("");
}
console.log(`phases: ${snap.state.phase} · signals ${snap.signals.length} · failed ${snap.state.summary.failed}`);
console.log(`strikes and expiries are computed from price only - verify with your broker.\n`);
