import type { Side, StrikeSuggestion } from "../types.js";
import { nextMonthlyExpiry } from "../util/time.js";

export interface StrikeBands {
  bands: { upTo: number | null; interval: number }[];
  expiryRule: "last-thursday";
}

/** NSE-style strike interval for a stock's price band. */
export function intervalForPrice(price: number, bands: StrikeBands["bands"]): number {
  for (const band of bands) {
    if (band.upTo === null || price <= band.upTo) return band.interval;
  }
  return bands[bands.length - 1]?.interval ?? 5;
}

/** Nearest listed strike to the given price. */
export function atmStrike(price: number, interval: number): number {
  if (!(interval > 0)) return price;
  return Math.round(price / interval) * interval;
}

const NOTE =
  "Computed from price only - no option chain is available from the MCP servers. Strike/expiry are approximations; confirm premium, IV and OI with your broker before trading.";

export function suggestStrike(side: Side, price: number, istDate: string, config: StrikeBands): StrikeSuggestion {
  const interval = intervalForPrice(price, config.bands);
  const strike = atmStrike(price, interval);
  return {
    strike: Math.round(strike * 100) / 100,
    optionType: side === "call" ? "CE" : "PE",
    expiry: nextMonthlyExpiry(istDate, 4),
    interval,
    note: NOTE,
  };
}
