import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { atmStrike, intervalForPrice, suggestStrike } from "../src/strategy/strikes.js";
import { lastWeekdayOfMonth, nextMonthlyExpiry, parseHHMM } from "../src/util/time.js";

const bands = DEFAULT_CONFIG.strikes.bands;

describe("intervalForPrice", () => {
  it("picks the interval for each price band", () => {
    expect(intervalForPrice(30, bands)).toBe(2.5);
    expect(intervalForPrice(180, bands)).toBe(5);
    expect(intervalForPrice(400, bands)).toBe(10);
    expect(intervalForPrice(900, bands)).toBe(20);
    expect(intervalForPrice(1800, bands)).toBe(50);
    expect(intervalForPrice(3200, bands)).toBe(100);
    expect(intervalForPrice(9000, bands)).toBe(250);
  });
});

describe("atmStrike", () => {
  it("rounds to the nearest listed strike", () => {
    expect(atmStrike(2610, 50)).toBe(2600);
    expect(atmStrike(2626, 50)).toBe(2650);
    expect(atmStrike(148.7, 5)).toBe(150);
  });

  it("is safe with a zero interval", () => {
    expect(atmStrike(100, 0)).toBe(100);
  });
});

describe("suggestStrike", () => {
  it("suggests a CE for the call side and a PE for the put side", () => {
    const call = suggestStrike("call", 2610, "2026-12-03", DEFAULT_CONFIG.strikes);
    const put = suggestStrike("put", 2610, "2026-12-03", DEFAULT_CONFIG.strikes);
    expect(call.optionType).toBe("CE");
    expect(put.optionType).toBe("PE");
    expect(call.strike).toBe(2600);
    expect(call.expiry).toBe(nextMonthlyExpiry("2026-12-03"));
  });

  it("always labels the strike as unverified", () => {
    const s = suggestStrike("call", 500, "2026-12-03", DEFAULT_CONFIG.strikes);
    expect(s.note.toLowerCase()).toContain("approximation");
  });
});

describe("expiry dates", () => {
  it("finds the last Thursday of the month", () => {
    // Dec 2026: Thursdays fall on 3, 10, 17, 24, 31.
    expect(lastWeekdayOfMonth(2026, 12, 4)).toBe("2026-12-31");
    expect(lastWeekdayOfMonth(2027, 1, 4)).toBe("2027-01-28");
  });

  it("rolls to next month once the expiry has passed", () => {
    expect(nextMonthlyExpiry("2026-12-03", 4)).toBe("2026-12-31");
    expect(nextMonthlyExpiry("2026-12-31", 4)).toBe("2026-12-31");
    expect(nextMonthlyExpiry("2027-01-01", 4)).toBe("2027-01-28");
  });
});

describe("parseHHMM", () => {
  it("parses market times", () => {
    expect(parseHHMM("09:15")).toBe(555);
    expect(parseHHMM("15:30")).toBe(930);
  });

  it("rejects nonsense", () => {
    expect(() => parseHHMM("25:00")).toThrow();
    expect(() => parseHHMM("nope")).toThrow();
  });
});
