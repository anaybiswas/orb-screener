import { describe, expect, it } from "vitest";
import { fetchQuotes } from "../src/data/market.js";
import type { ToolCaller } from "../src/mcp/client.js";

function stub(handler: (name: string, args: Record<string, unknown>) => unknown): ToolCaller {
  return {
    async callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      return handler(name, args) as T;
    },
  };
}

describe("fetchQuotes", () => {
  it("parses the bulk payload into quotes", async () => {
    const client = stub(() => ({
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
    const quotes = await fetchQuotes(client, ["RELIANCE"]);
    expect(quotes.get("RELIANCE")?.ltp).toBe(1360);
  });

  it("surfaces the server's error payload instead of reporting zero quotes", async () => {
    const client = stub(() => ({
      segment: "EQUITY",
      hint: "Call cm_get_allstocks_status to check cache status.",
      error: "No allstocks data. Crawler may not have run yet.",
    }));
    await expect(fetchQuotes(client, ["RELIANCE"])).rejects.toThrow(/crawler may not have run/i);
  });

  it("falls back to per-symbol quotes for gaps in the bulk feed", async () => {
    const client = stub((name, args) => {
      if (name === "cm_get_equity_stocks") return { returned: 0, stocks: [] };
      if (name === "cm_get_stock_quote" && args.symbol === "TCS") {
        return {
          updatedAt: "2026-12-04T03:46:00.000Z",
          stock: {
            symbol: "TCS",
            series: "EQ",
            openPrice: 2588,
            highPrice: 2596,
            lowPrice: 2550,
            lastTradedPrice: 2570,
            preClosePrice: 2625,
            volume: 300000,
            value: 150,
          },
        };
      }
      throw new Error("unexpected");
    });

    const quotes = await fetchQuotes(client, ["TCS"]);
    expect(quotes.get("TCS")?.ltp).toBe(2570);
  });
});
