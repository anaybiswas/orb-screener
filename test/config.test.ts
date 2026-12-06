import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfig, validateConfig } from "../src/config.js";
import { computePhase, sessionFraction } from "../src/engine.js";
import { istNow } from "../src/util/time.js";

describe("mergeConfig", () => {
  it("deep-merges a partial patch without dropping siblings", () => {
    const merged = mergeConfig(DEFAULT_CONFIG, { session: { rangeMinutes: 30 } });
    expect(merged.session.rangeMinutes).toBe(30);
    expect(merged.session.pollSeconds).toBe(DEFAULT_CONFIG.session.pollSeconds);
    expect(merged.filters.breakoutBufferPct).toBe(DEFAULT_CONFIG.filters.breakoutBufferPct);
  });
});

describe("validateConfig", () => {
  it("rejects an inverted session", () => {
    const bad = mergeConfig(DEFAULT_CONFIG, { session: { open: "15:30", close: "09:15" } });
    expect(() => validateConfig(bad)).toThrow(/close must be after/);
  });

  it("rejects a cutoff outside the session", () => {
    const bad = mergeConfig(DEFAULT_CONFIG, { session: { entryCutoff: "16:00" } });
    expect(() => validateConfig(bad)).toThrow(/entryCutoff/);
  });

  it("clamps poll seconds into a sane range", () => {
    const ok = validateConfig(mergeConfig(DEFAULT_CONFIG, { session: { pollSeconds: 1 } }));
    expect(ok.session.pollSeconds).toBe(5);
  });

  it("rejects an unknown score profile", () => {
    const bad = mergeConfig(DEFAULT_CONFIG, { score: { profile: "yolo" as never } });
    expect(() => validateConfig(bad)).toThrow(/score.profile/);
  });

  it("rejects a range wider than the session", () => {
    // A short custom session where the range window would swallow the whole day.
    const bad = mergeConfig(DEFAULT_CONFIG, {
      session: { open: "09:15", close: "10:00", entryCutoff: "09:45", rangeMinutes: 60 },
    });
    expect(() => validateConfig(bad)).toThrow(/rangeMinutes/);
  });
});

describe("computePhase", () => {
  const at = (clock: string, weekday = 3) => {
    const [h, m] = clock.split(":").map(Number);
    return { ...istNow(), hour: h ?? 0, minute: m ?? 0, minutes: (h ?? 0) * 60 + (m ?? 0), weekday };
  };

  it("walks the trading day in order", () => {
    expect(computePhase(DEFAULT_CONFIG, at("09:00"), false)).toBe("pre-open");
    expect(computePhase(DEFAULT_CONFIG, at("09:20"), false)).toBe("capturing-range");
    expect(computePhase(DEFAULT_CONFIG, at("09:30"), false)).toBe("live");
    expect(computePhase(DEFAULT_CONFIG, at("14:45"), false)).toBe("after-cutoff");
    expect(computePhase(DEFAULT_CONFIG, at("15:45"), false)).toBe("closed");
  });

  it("honours the configured range window", () => {
    const wide = mergeConfig(DEFAULT_CONFIG, { session: { rangeMinutes: 30 } });
    expect(computePhase(wide, at("09:35"), false)).toBe("capturing-range");
    expect(computePhase(wide, at("09:46"), false)).toBe("live");
  });

  it("closes on weekends and holidays", () => {
    expect(computePhase(DEFAULT_CONFIG, at("10:00", 6), false)).toBe("closed");
    expect(computePhase(DEFAULT_CONFIG, at("10:00"), true)).toBe("holiday");
  });
});

describe("sessionFraction", () => {
  const open = 555; // 09:15
  const close = 930; // 15:30

  it("is 1 outside the session so a completed day is not inflated", () => {
    // 08:11 is before the open: the feed holds the previous full session.
    expect(sessionFraction(491, open, close)).toBe(1);
    expect(sessionFraction(1000, open, close)).toBe(1);
  });

  it("tracks elapsed session time during the day", () => {
    expect(sessionFraction(open + 188, open, close)).toBeCloseTo(0.5, 2);
  });

  it("floors very early polls so RVOL does not explode", () => {
    expect(sessionFraction(open + 1, open, close)).toBe(0.05);
  });
});
