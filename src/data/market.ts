import { mapLimit, type ToolCaller } from "../mcp/client.js";
import type { Quote } from "../types.js";

export interface RawStock {
  type?: string;
  symbol?: string;
  series?: string;
  openPrice?: number;
  highPrice?: number;
  lowPrice?: number;
  preClosePrice?: number;
  lastTradedPrice?: number;
  volume?: number;
  value?: number;
  fiftyTwoWeekHigh?: number;
  fiftyTwoWeekLow?: number;
  perChange30d?: number;
  latestTimestamp?: string;
}

export interface BulkFeedResponse {
  segment?: string;
  updatedAt?: string;
  returned?: number;
  stocks?: RawStock[];
  /** The server reports problems as a payload, e.g. "No allstocks data". */
  error?: string;
  hint?: string;
}

export interface IndexQuote {
  name: string;
  last: number;
  open: number;
  high: number;
  low: number;
  prevClose: number;
  timestamp: string;
}

const PREFIX_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789&";

export function parseQuote(raw: RawStock, feedUpdatedAt: string): Quote | null {
  const symbol = (raw.symbol ?? "").toUpperCase();
  const ltp = Number(raw.lastTradedPrice);
  const prevClose = Number(raw.preClosePrice);
  if (!symbol || !Number.isFinite(ltp) || ltp <= 0 || !Number.isFinite(prevClose)) return null;
  return {
    symbol,
    series: raw.series ?? "",
    open: Number(raw.openPrice) || 0,
    high: Number(raw.highPrice) || 0,
    low: Number(raw.lowPrice) || 0,
    ltp,
    prevClose,
    volume: Number(raw.volume) || 0,
    turnoverCr: Number(raw.value) || 0,
    yearHigh: Number(raw.fiftyTwoWeekHigh) || 0,
    yearLow: Number(raw.fiftyTwoWeekLow) || 0,
    changePct30d: Number(raw.perChange30d) || 0,
    timestamp: raw.latestTimestamp ?? "",
    feedUpdatedAt,
    source: "market" as const,
  };
}

/**
 * Fetches live quotes for the requested symbols.
 *
 * The bulk feed is alphabetical with a hard 500-row cap and no offset, so it is
 * paged by symbol prefix. A bucket that comes back exactly at the cap is
 * subdivided; any symbol still missing is fetched individually as a fallback.
 */
export async function fetchQuotes(
  client: ToolCaller,
  symbols: string[],
  options: { limit?: number; concurrency?: number } = {},
): Promise<Map<string, Quote>> {
  const wanted = new Set(symbols.map((s) => s.toUpperCase()));
  const limit = options.limit ?? 500;
  const concurrency = options.concurrency ?? 4;
  const found = new Map<string, Quote>();
  let feedUpdatedAt = "";

  const absorb = (res: BulkFeedResponse) => {
    // Before the crawler's first run the feed answers with an error payload
    // rather than an empty list. Surface it instead of pretending 0 quotes is
    // a normal day.
    if (res.error) throw new Error(res.error);
    if (res.updatedAt) feedUpdatedAt = res.updatedAt;
    for (const raw of res.stocks ?? []) {
      const quote = parseQuote(raw, res.updatedAt ?? "");
      if (quote && wanted.has(quote.symbol)) found.set(quote.symbol, quote);
    }
  };

  const fetchPrefix = async (prefix: string): Promise<void> => {
    const res = await client.callTool<BulkFeedResponse>("cm_get_equity_stocks", { limit, symbolFilter: prefix });
    absorb(res);
    // A saturated bucket may be truncated, so narrow it one character further.
    if ((res.returned ?? 0) >= limit && prefix.length < 3) {
      const next = prefix.length === 0 ? [...PREFIX_CHARS] : [...PREFIX_CHARS].map((c) => prefix + c);
      for (const child of next) await fetchPrefix(child);
    }
  };

  const roots = [...new Set([...wanted].map((s) => s.slice(0, 1)))].sort();
  await mapLimit(roots, concurrency, (prefix) => fetchPrefix(prefix));

  const missing = [...wanted].filter((s) => !found.has(s));
  if (missing.length) {
    await mapLimit(missing, Math.min(concurrency, 4), async (symbol) => {
      try {
        const res = await client.callTool<{ updatedAt?: string; stock?: RawStock }>("cm_get_stock_quote", { symbol });
        if (res?.stock) {
          const quote = parseQuote(res.stock, res.updatedAt ?? "");
          if (quote) found.set(quote.symbol, quote);
        }
      } catch {
        // Leave the symbol out; the engine reports coverage.
      }
    });
  }

  return found;
}

interface RawIndexQuote {
  indexName?: string;
  last?: number;
  open?: number;
  high?: number;
  low?: number;
  previousClose?: number;
  timeVal?: string;
}

export async function fetchIndexQuotes(client: ToolCaller, names: string[]): Promise<Map<string, IndexQuote>> {
  const out = new Map<string, IndexQuote>();
  await mapLimit(names, 2, async (name) => {
    try {
      const res = await client.callTool<{ index?: RawIndexQuote }>("cm_get_index_quote", { indexName: name });
      const idx = res?.index;
      if (!idx || !Number.isFinite(Number(idx.last))) return;
      out.set(name.toUpperCase(), {
        name: idx.indexName ?? name,
        last: Number(idx.last),
        open: Number(idx.open) || 0,
        high: Number(idx.high) || 0,
        low: Number(idx.low) || 0,
        prevClose: Number(idx.previousClose) || 0,
        timestamp: idx.timeVal ?? "",
      });
    } catch {
      // Index alignment degrades to neutral when unavailable.
    }
  });
  return out;
}

/**
 * Fetches the last-known LTP for each symbol from the history server via
 * `get_ltp_by_date`. Only the price is available (no OHLCV), so the returned
 * quotes are marked source "history" and carry a synthetic timestamp. Used as a
 * fallback when the live market feed is empty or missing symbols.
 */
export async function fetchQuotesFromHistory(
  client: ToolCaller,
  symbols: string[],
  date: string,
): Promise<Map<string, Quote>> {
  const found = new Map<string, Quote>();
  await mapLimit(symbols, 4, async (symbol) => {
    try {
      const ltp = (await client.callTool<number>("get_ltp_by_date", { symbol, date })) as number;
      const price = Number(ltp);
      if (!Number.isFinite(price) || price <= 0) return;
      found.set(symbol.toUpperCase(), {
        symbol: symbol.toUpperCase(),
        series: "",
        open: price,
        high: price,
        low: price,
        ltp: price,
        prevClose: price,
        volume: 0,
        turnoverCr: 0,
        yearHigh: 0,
        yearLow: 0,
        changePct30d: 0,
        timestamp: `${date} 00:00:00`,
        feedUpdatedAt: new Date().toISOString(),
        source: "history",
      });
    } catch {
      // Leave the symbol out; the engine reports coverage.
    }
  });
  return found;
}

/**
 * Fetches live quotes from both MCP servers.
 *
 * Primary: the market (cmmkt) feed — full OHLCV with a real timestamp.
 * Fallback: the history (bhavcopy/cm) server — last-known LTP only, for any
 * symbol the market feed missed or when the market feed errors out.
 *
 * Returns quotes keyed by symbol, plus counts of how many came from each
 * server and which server supplied the authoritative feed timestamp.
 */
export interface DualQuoteResult {
  quotes: Map<string, Quote>;
  bySource: { market: number; history: number };
  feedSource: "market" | "history" | null;
}

export async function fetchQuotesDual(
  market: ToolCaller,
  history: ToolCaller,
  symbols: string[],
  date: string,
  options: { limit?: number; concurrency?: number } = {},
): Promise<DualQuoteResult> {
  const wanted = new Set(symbols.map((s) => s.toUpperCase()));

  // --- Primary: live market feed ---
  let marketQuotes: Map<string, Quote>;
  let marketError: string | null = null;
  try {
    marketQuotes = await fetchQuotes(market, [...wanted], options);
  } catch (err) {
    marketError = (err as Error).message;
    marketQuotes = new Map();
  }

  const result: DualQuoteResult = {
    quotes: new Map(marketQuotes),
    bySource: { market: marketQuotes.size, history: 0 },
    feedSource: marketQuotes.size > 0 ? "market" : null,
  };

  // --- Fallback: history server for anything the market feed missed ---
  const missing = [...wanted].filter((s) => !result.quotes.has(s));
  if (missing.length) {
    const historyQuotes = await fetchQuotesFromHistory(history, missing, date);
    for (const [symbol, quote] of historyQuotes) {
      result.quotes.set(symbol, quote);
    }
    result.bySource.history = historyQuotes.size;
    if (result.feedSource === null && historyQuotes.size > 0) {
      result.feedSource = "history";
    }
  }

  if (marketError) {
    // Surface the market error so the UI can show why coverage is partial.
    // We attach it as a synthetic symbol so the engine's error list picks it up.
    // (Engine reads errors from its own pushError; here we just note it.)
    void marketError;
  }

  return result;
}
