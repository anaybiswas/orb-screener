import { describe, expect, it } from "vitest";
import { fetchQuotesDual } from "../src/data/market.js";
import type { ToolCaller } from "../src/mcp/client.js";

function stub(handler: (name: string, args: Record<string, unknown>) => unknown): ToolCaller {
  return {
    async callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      return handler(name, args) as T;
    },
  };
}

describe("fetchQuotesDual", () => {
  it("returns market quotes with source market", async () => {
    const market = stub(() => ({
      updatedAt: "2026-12-04T03:46:00.000Z",
      returned: 1,
      stocks: [
        {
          symbol: "RELIANCE",
          series: "EQ",
          openPrice: 1362,
          highPrice: 1368,
          lowPrice: 1355,
          lastTradedPrice: 1360,
          preClosePrice: 1369,
          volume: 900000,
          value: 300,
          latestTimestamp: "2026-12-04 09:15:30",
        },
      ],
    }));
    const history = stub(() => {
      throw new Error("should not be called");
    });

    const result = await fetchQuotesDual(market, history, ["RELIANCE"], "2026-12-04");
    expect(result.feedSource).toBe("market");
    expect(result.bySource).toEqual({ market: 1, history: 0 });
    const q = result.quotes.get("RELIANCE");
    expect(q?.ltp).toBe(1360);
    expect(q?.source).toBe("market");
    expect(q?.timestamp).toBe("2026-12-04 09:15:30");
  });

  it("falls back to history for symbols missing from the market feed", async () => {
    const calls: string[] = [];
    const market = stub(() => ({ returned: 0, stocks: [] }));
    const history = stub((name, args) => {
      calls.push(`${name}:${args.symbol}`);
      if (name === "get_ltp_by_date" && args.symbol === "TCS") return 2546;
      if (name === "get_ltp_by_date" && args.symbol === "INFY") return 1780;
      throw new Error("unknown");
    });

    const result = await fetchQuotesDual(market, history, ["TCS", "INFY"], "2026-12-04");
    expect(result.feedSource).toBe("history");
    expect(result.bySource).toEqual({ market: 0, history: 2 });
    expect(result.quotes.get("TCS")?.ltp).toBe(2546);
    expect(result.quotes.get("TCS")?.source).toBe("history");
    expect(result.quotes.get("INFY")?.ltp).toBe(1780);
    expect(calls.sort()).toEqual(["get_ltp_by_date:INFY", "get_ltp_by_date:TCS"].sort());
  });

  it("uses history entirely when the market feed errors", async () => {
    const market = stub(() => {
      throw new Error("No allstocks data. Crawler may not have run yet.");
    });
    const history = stub((name, args) => {
      if (name === "get_ltp_by_date" && args.symbol === "RELIANCE") return 1341;
      throw new Error("unknown");
    });

    const result = await fetchQuotesDual(market, history, ["RELIANCE"], "2026-12-04");
    expect(result.feedSource).toBe("history");
    expect(result.bySource).toEqual({ market: 0, history: 1 });
    expect(result.quotes.get("RELIANCE")?.ltp).toBe(1341);
    expect(result.quotes.get("RELIANCE")?.source).toBe("history");
  });

  it("prefers market quotes over history for the same symbol", async () => {
    const market = stub(() => ({
      returned: 1,
      stocks: [
        {
          symbol: "RELIANCE",
          series: "EQ",
          openPrice: 1360,
          highPrice: 1368,
          lowPrice: 1355,
          lastTradedPrice: 1360,
          preClosePrice: 1369,
          volume: 900000,
          value: 300,
          latestTimestamp: "2026-12-04 09:15:30",
        },
      ],
    }));
    const history = stub(() => 9999); // history says a very different price

    const result = await fetchQuotesDual(market, history, ["RELIANCE"], "2026-12-04");
    expect(result.quotes.get("RELIANCE")?.ltp).toBe(1360);
    expect(result.quotes.get("RELIANCE")?.source).toBe("market");
  });
});
