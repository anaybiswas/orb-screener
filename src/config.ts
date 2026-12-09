import { readFile, writeFile } from "node:fs/promises";
import { CONFIG_PATH } from "./paths.js";
import type { AppConfig, ScoreWeights } from "./types.js";
import { parseHHMM } from "./util/time.js";

export const SCORE_PROFILES: Record<AppConfig["score"]["profile"], ScoreWeights> = {
  balanced: { breakout: 25, rvol: 25, atr: 15, gap: 10, index: 15, liquidity: 10 },
  momentum: { breakout: 30, rvol: 35, atr: 15, gap: 5, index: 5, liquidity: 10 },
  reliability: { breakout: 15, rvol: 15, atr: 10, gap: 20, index: 25, liquidity: 15 },
};

export const DEFAULT_CONFIG: AppConfig = {
  server: { port: 4318 },
  mcp: {
    market: { url: "https://mcp.nseindia.in/cmmkt/mcp", timeoutMs: 20000 },
    history: { url: "https://mcp.nseindia.in/bhavcopy/cm/mcp", timeoutMs: 30000 },
  },
  session: {
    timezone: "Asia/Kolkata",
    open: "09:15",
    close: "15:30",
    rangeMinutes: 15,
    entryCutoff: "14:30",
    pollSeconds: 60,
  },
  filters: {
    minPrice: 50,
    maxPrice: 10000,
    minTurnoverCr: 5,
    minRangePct: 0.35,
    breakoutBufferPct: 0.1,
    minRvol: 1.5,
    atrPctBand: [1.2, 5.0],
    requireCloseAboveVWAP: true,
    requireHighAbovePrevClose: true,
    requireStrongCandle: true,
    minBreakoutDistancePct: 0.05,
    requireTimeAfter: 930,
    requireIndexAlignment: true,
    minConditionsPassed: 4,
    preBreakoutBufferPct: 0.3,
    preBreakoutMinRvol: 1.2,
    preBreakoutMinScore: 70,
    enablePreBreakoutAlerts: true,
  },
  score: { profile: "balanced", maxSignalsPerSide: 15 },
  alerts: {
    telegram: {
      enabled: true,
      botTokenEnv: "TELEGRAM_BOT_TOKEN",
      chatIdEnv: "TELEGRAM_CHAT_ID",
      minScore: 0,
      maxPerDay: 40,
      cooldownSeconds: 300,
      onlyDuringSession: true,
      heartbeat: true,
    },
    googleSheets: {
      enabled: false,
      serviceAccountPath: null,
      sheetId: null,
    },
  },
  strikes: {
    bands: [
      { upTo: 50, interval: 2.5 },
      { upTo: 250, interval: 5 },
      { upTo: 500, interval: 10 },
      { upTo: 1000, interval: 20 },
      { upTo: 2500, interval: 50 },
      { upTo: 5000, interval: 100 },
      { upTo: null, interval: 250 },
    ],
    expiryRule: "last-thursday",
  },
  history: { enabled: true, days: 20, bootstrapConcurrency: 4, refreshHours: 12 },
  universe: { indices: ["NIFTY50", "NIFTY100", "NIFTY200", "BANKNIFTY"], refreshHours: 168 },
};

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K] };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function mergeConfig(base: AppConfig, patch: DeepPartial<AppConfig>): AppConfig {
  const out = structuredClone(base) as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const current = out[key];
    if (isPlainObject(value) && isPlainObject(current)) {
      out[key] = mergeConfig(current as unknown as AppConfig, value as DeepPartial<AppConfig>) as unknown as Record<string, unknown>;
    } else {
      out[key] = value;
    }
  }
  return out as unknown as AppConfig;
}

function num(value: unknown, fallback: number): number {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
}

/** Normalises and range-checks a config. Throws on values that cannot be made sane. */
export function validateConfig(input: AppConfig): AppConfig {
  const c = structuredClone(input);

  c.server.port = Math.trunc(num(c.server.port, 4318));
  if (c.server.port < 1 || c.server.port > 65535) throw new Error("server.port must be 1-65535");

  for (const key of ["market", "history"] as const) {
    const m = c.mcp[key];
    if (typeof m.url !== "string" || !/^https?:\/\//.test(m.url)) {
      throw new Error(`mcp.${key}.url must be an http(s) URL`);
    }
    m.timeoutMs = Math.max(1000, Math.trunc(num(m.timeoutMs, 20000)));
  }

  const open = parseHHMM(c.session.open);
  const close = parseHHMM(c.session.close);
  const cutoff = parseHHMM(c.session.entryCutoff);
  if (close <= open) throw new Error("session.close must be after session.open");
  if (cutoff < open || cutoff > close) throw new Error("session.entryCutoff must fall inside the session");

  c.session.rangeMinutes = Math.min(120, Math.max(1, Math.trunc(num(c.session.rangeMinutes, 15))));
  if (open + c.session.rangeMinutes >= close) throw new Error("session.rangeMinutes leaves no trading window");
  c.session.pollSeconds = Math.min(600, Math.max(5, Math.trunc(num(c.session.pollSeconds, 60))));

  const f = c.filters;
  f.minPrice = Math.max(0, num(f.minPrice, 50));
  f.maxPrice = Math.max(f.minPrice, num(f.maxPrice, 10000));
  f.minTurnoverCr = Math.max(0, num(f.minTurnoverCr, 5));
  f.minRangePct = Math.max(0, num(f.minRangePct, 0.35));
  f.breakoutBufferPct = Math.max(0, num(f.breakoutBufferPct, 0.1));
  f.minRvol = Math.max(0, num(f.minRvol, 1));
  f.requireCloseAboveVWAP = Boolean(f.requireCloseAboveVWAP);
  f.requireHighAbovePrevClose = Boolean(f.requireHighAbovePrevClose);
  f.requireStrongCandle = Boolean(f.requireStrongCandle);
  f.minBreakoutDistancePct = Math.max(0, num(f.minBreakoutDistancePct, 0.05));
  f.requireTimeAfter = Math.max(0, Math.trunc(num(f.requireTimeAfter, 930)));
  f.requireIndexAlignment = Boolean(f.requireIndexAlignment);
  f.minConditionsPassed = Math.min(5, Math.max(1, Math.trunc(num(f.minConditionsPassed, 3))));
  f.preBreakoutBufferPct = Math.max(0, num(f.preBreakoutBufferPct, 0.3));
  f.preBreakoutMinRvol = Math.max(0, num(f.preBreakoutMinRvol, 1.2));
  f.preBreakoutMinScore = Math.max(0, Math.min(100, Math.trunc(num(f.preBreakoutMinScore, 70))));
  f.enablePreBreakoutAlerts = Boolean(f.enablePreBreakoutAlerts);

  const band = Array.isArray(f.atrPctBand) ? f.atrPctBand : [1.2, 5];
  const lo = Math.max(0, num(band[0], 1.2));
  const hi = Math.max(lo, num(band[1], 5));
  f.atrPctBand = [lo, hi];

  const t = c.alerts.telegram;
  t.enabled = Boolean(t.enabled);
  t.botTokenEnv = String(t.botTokenEnv || "TELEGRAM_BOT_TOKEN");
  t.chatIdEnv = String(t.chatIdEnv || "TELEGRAM_CHAT_ID");
  t.minScore = Math.min(100, Math.max(0, num(t.minScore, 0)));
  t.maxPerDay = Math.max(1, Math.trunc(num(t.maxPerDay, 40)));
  t.cooldownSeconds = Math.max(0, Math.trunc(num(t.cooldownSeconds, 300)));
  t.onlyDuringSession = Boolean(t.onlyDuringSession);
  t.heartbeat = Boolean(t.heartbeat);

  const gs = c.alerts.googleSheets;
  gs.enabled = Boolean(gs.enabled);
  gs.serviceAccountPath = gs.serviceAccountPath === undefined ? null : String(gs.serviceAccountPath || "");
  gs.sheetId = gs.sheetId === undefined ? null : String(gs.sheetId || "");

  if (!(c.score.profile in SCORE_PROFILES)) throw new Error(`score.profile must be one of ${Object.keys(SCORE_PROFILES).join(", ")}`);
  c.score.maxSignalsPerSide = Math.min(50, Math.max(1, Math.trunc(num(c.score.maxSignalsPerSide, 15))));

  const bands = [...c.strikes.bands].sort((a, b) => (a.upTo ?? Infinity) - (b.upTo ?? Infinity));
  if (!bands.length) throw new Error("strikes.bands cannot be empty");
  c.strikes.bands = bands.map((b) => ({
    upTo: b.upTo === null || b.upTo === undefined ? null : num(b.upTo, 0),
    interval: Math.max(0.05, num(b.interval, 5)),
  }));

  c.history.days = Math.min(252, Math.max(5, Math.trunc(num(c.history.days, 20))));
  c.history.bootstrapConcurrency = Math.min(16, Math.max(1, Math.trunc(num(c.history.bootstrapConcurrency, 4))));
  c.history.refreshHours = Math.max(1, num(c.history.refreshHours, 12));
  c.universe.refreshHours = Math.max(1, num(c.universe.refreshHours, 168));
  if (!Array.isArray(c.universe.indices) || !c.universe.indices.length) {
    throw new Error("universe.indices cannot be empty");
  }

  return c;
}

export async function loadConfig(): Promise<AppConfig> {
  let raw: Partial<AppConfig> = {};
  try {
    raw = JSON.parse(await readFile(CONFIG_PATH, "utf8")) as Partial<AppConfig>;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw new Error(`config.json is not valid JSON: ${(err as Error).message}`);
  }
  return validateConfig(mergeConfig(DEFAULT_CONFIG, raw as DeepPartial<AppConfig>));
}

/** Applies a partial patch over the stored config and persists it. */
export async function saveConfigPatch(patch: DeepPartial<AppConfig>): Promise<AppConfig> {
  const current = await loadConfig();
  const next = validateConfig(mergeConfig(current, patch));
  await writeFile(CONFIG_PATH, JSON.stringify(next, null, 2) + "\n");
  return next;
}
