import { describe, expect, it } from "vitest";
import {
  formatSignal,
  resolveAlerter,
  SignalAlerter,
  type SendResult,
} from "../src/notify/telegram.js";
import type { Signal, TelegramAlertConfig } from "../src/types.js";

function makeSignal(overrides: Partial<Signal> = {}): Signal {
  return {
    symbol: "RELIANCE",
    side: "put",
    indices: ["NIFTY50"],
    state: "put",
    score: 72.5,
    quote: {
      symbol: "RELIANCE",
      open: 1362,
      high: 1368,
      low: 1355,
      ltp: 1341,
      prevClose: 1369.1,
      volume: 2_600_000,
      turnoverCr: 900,
      fiftyTwoWeekHigh: 1600,
      fiftyTwoWeekLow: 1100,
      changePct: -2.05,
      gapPct: -0.52,
      feedTimestamp: "2026-12-03 09:46:00",
    },
    openingRange: { high: 1368, low: 1355, widthPct: 0.95, capturedAt: "2026-12-03 09:30:00", source: "opening" },
    breakoutPct: 0.96,
    rvol: 1.77,
    atrPct: 2.2,
    lot: 250,
    strike: { strike: 1350, optionType: "PE", expiry: "2026-12-31", interval: 50, note: "derived from price" },
    targets: { stop: 1368, t1: 1342, t2: 1329 },
    firstSeenAt: "2026-12-03 09:46:00",
    lastSeenAt: "2026-12-03 09:46:00",
    ...overrides,
  } as Signal;
}

const OPTIONS = { minScore: 0, maxPerDay: 40, cooldownSeconds: 300, onlyDuringSession: true };

function recorder() {
  const sent: string[] = [];
  const send = async (text: string): Promise<SendResult> => {
    sent.push(text);
    return { ok: true };
  };
  return { sent, send };
}

describe("formatSignal", () => {
  it("states the direction, levels and the data caveat", () => {
    const text = formatSignal(makeSignal(), "09:46:12");
    expect(text).toContain("RELIANCE");
    expect(text).toContain("PUT");
    expect(text).toContain("1350");
    expect(text).toContain("PE");
    expect(text).toContain("72.5");
    expect(text).toContain("250");
    expect(text).toContain("no option chain");
    expect(text).toContain("Not investment advice");
  });

  it("escapes HTML so a symbol can never break the message", () => {
    const text = formatSignal(makeSignal({ symbol: "A<B>&C" }), "09:46:12");
    expect(text).toContain("A&lt;B&gt;&amp;C");
    expect(text).not.toContain("A<B>&C");
  });

  it("marks a call setup with the green icon and CE", () => {
    const text = formatSignal(
      makeSignal({ side: "call", strike: { strike: 1400, optionType: "CE", expiry: "2026-12-31", interval: 50, note: "derived from price" } }),
      "10:05:00",
    );
    expect(text).toContain("🟢");
    expect(text).toContain("CALL");
    expect(text).toContain("1400");
  });
});

describe("SignalAlerter policy", () => {
  it("sends once per symbol+side and then enforces the cooldown", async () => {
    const { sent, send } = recorder();
    let now = 1_000_000;
    const alerter = new SignalAlerter(send, OPTIONS, () => now);
    const ctx = { date: "2026-12-03", clock: "09:46:00", isSession: true };

    expect((await alerter.notify(makeSignal(), ctx)).sent).toBe(true);
    now += 60_000;
    const second = await alerter.notify(makeSignal(), ctx);
    expect(second.sent).toBe(false);
    expect(second.reason).toBe("cooldown");

    now += 301_000;
    expect((await alerter.notify(makeSignal(), ctx)).sent).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it("keeps call and put for the same symbol independent", async () => {
    const { send } = recorder();
    const alerter = new SignalAlerter(send, OPTIONS, () => 0);
    const ctx = { date: "2026-12-03", clock: "09:46:00", isSession: true };
    expect((await alerter.notify(makeSignal({ side: "put" }), ctx)).sent).toBe(true);
    expect((await alerter.notify(makeSignal({ side: "call" }), ctx)).sent).toBe(true);
  });

  it("refuses to alert outside the session", async () => {
    const { sent, send } = recorder();
    const alerter = new SignalAlerter(send, OPTIONS, () => 0);
    const result = await alerter.notify(makeSignal(), { date: "2026-12-03", clock: "16:00:00", isSession: false });
    expect(result.sent).toBe(false);
    expect(result.reason).toBe("outside trading hours");
    expect(sent).toHaveLength(0);
  });

  it("ignores signals below the score floor", async () => {
    const { send } = recorder();
    const alerter = new SignalAlerter(send, { ...OPTIONS, minScore: 80 }, () => 0);
    const result = await alerter.notify(makeSignal({ score: 72.5 }), { date: "2026-12-03", clock: "09:46:00", isSession: true });
    expect(result.sent).toBe(false);
    expect(result.reason).toBe("score below 80");
  });

  it("stops at the daily cap and resets on a new date", async () => {
    const { sent, send } = recorder();
    const alerter = new SignalAlerter(send, { ...OPTIONS, maxPerDay: 2, cooldownSeconds: 0 }, () => 0);
    const ctx = { date: "2026-12-03", clock: "09:46:00", isSession: true };

    expect((await alerter.notify(makeSignal({ symbol: "AAA" }), ctx)).sent).toBe(true);
    expect((await alerter.notify(makeSignal({ symbol: "BBB" }), ctx)).sent).toBe(true);
    const capped = await alerter.notify(makeSignal({ symbol: "CCC" }), ctx);
    expect(capped.sent).toBe(false);
    expect(capped.reason).toBe("daily cap reached");
    expect(sent).toHaveLength(2);

    expect((await alerter.notify(makeSignal({ symbol: "DDD" }), { ...ctx, date: "2026-12-04" })).sent).toBe(true);
  });

  it("reports a send failure instead of pretending it worked", async () => {
    const alerter = new SignalAlerter(
      async () => ({ ok: false, error: "chat not found" }),
      { ...OPTIONS, cooldownSeconds: 0 },
      () => 0,
    );
    const result = await alerter.notify(makeSignal(), { date: "2026-12-03", clock: "09:46:00", isSession: true });
    expect(result.sent).toBe(false);
    expect(result.reason).toContain("chat not found");
    expect(alerter.status.lastError).toBe("chat not found");
  });
});

describe("resolveAlerter", () => {
  const base: TelegramAlertConfig = {
    enabled: true,
    botTokenEnv: "TELEGRAM_BOT_TOKEN",
    chatIdEnv: "TELEGRAM_CHAT_ID",
    minScore: 0,
    maxPerDay: 40,
    cooldownSeconds: 300,
    onlyDuringSession: true,
    heartbeat: true,
  };

  it("explains a missing token or chat id", () => {
    expect(resolveAlerter(base, {}).enabled).toBe(false);
    expect(resolveAlerter(base, {}).reason).toBe("missing TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID");
    expect(resolveAlerter(base, { TELEGRAM_BOT_TOKEN: "x" }).reason).toBe("missing TELEGRAM_CHAT_ID");
    expect(resolveAlerter(base, { TELEGRAM_CHAT_ID: "y" }).reason).toBe("missing TELEGRAM_BOT_TOKEN");
  });

  it("builds an alerter when both are present", () => {
    const result = resolveAlerter(base, { TELEGRAM_BOT_TOKEN: "123:abc", TELEGRAM_CHAT_ID: "-100999" });
    expect(result.enabled).toBe(true);
    expect(result.alerter).not.toBeNull();
  });

  it("honours the config switch", () => {
    expect(resolveAlerter({ ...base, enabled: false }, { TELEGRAM_BOT_TOKEN: "x", TELEGRAM_CHAT_ID: "y" })).toEqual({
      alerter: null,
      enabled: false,
      reason: "disabled in config",
    });
  });
});
