import type { AlertStatus, Signal, TelegramAlertConfig } from "../types.js";


const API = "https://api.telegram.org";

export interface SendResult {
  ok: boolean;
  error?: string;
}

/** Minimal Telegram Bot API client. */
export class TelegramClient {
  constructor(
    private readonly token: string,
    private readonly chatId: string,
    private readonly timeoutMs = 15000,
  ) {}

  async sendMessage(text: string): Promise<SendResult> {
    const url = `${API}/bot${this.token}/sendMessage`;
    const body = {
      chat_id: this.chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    };

    const post = async (): Promise<{ status: number; json: TelegramResponse }> => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return { status: res.status, json: (await res.json()) as TelegramResponse };
    };

    try {
      let { status, json } = await post();
      // Telegram asks you to wait retry_after seconds on 429.
      const retryAfter = json.parameters?.retry_after;
      if (status === 429 && typeof retryAfter === "number") {
        await new Promise((r) => setTimeout(r, Math.min(retryAfter, 10) * 1000));
        ({ status, json } = await post());
      }
      if (!json.ok) return { ok: false, error: json.description ?? `HTTP ${status}` };
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
}

interface TelegramResponse {
  ok: boolean;
  description?: string;
  parameters?: { retry_after?: number };
}

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const money = (v: number | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(v) ? "–" : `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The alert body. Deliberately states the data limitation every time. */
export function formatSignal(signal: Signal, clock: string): string {
  const bullish = signal.side === "call";
  const icon = bullish ? "🟢" : "🔴";
  const s = signal.strike;

  const lines = [
    `${icon} <b>${esc(signal.symbol)}</b> · ${bullish ? "CALL" : "PUT"} setup`,
    `<i>NSE F&amp;O · ${esc(clock)} IST · ${esc(signal.indices.join(", "))}</i>`,
    "",
    `LTP ${money(signal.quote.ltp)} (breakout ${(signal.breakoutPct ?? 0) >= 0 ? "+" : ""}${(signal.breakoutPct ?? 0).toFixed(2)}%)`,
    `Range ${money(signal.openingRange?.low)} – ${money(signal.openingRange?.high)}`,
    `RVOL ${signal.rvol === null ? "–" : `${signal.rvol.toFixed(1)}x`} · ATR ${signal.atrPct === null ? "–" : `${signal.atrPct.toFixed(1)}%`} · <b>score ${signal.score.toFixed(1)}</b>`,
    `Conditions ${signal.conditionsPassed}/${signal.totalConditions}`,
    "",
  ];

  if (s) {
    lines.push(`Suggested <b>${s.strike} ${s.optionType}</b>`);
    lines.push(`Expiry ${s.expiry} (computed)`);
  }
  if (signal.targets) {
    lines.push(`Stop ${money(signal.targets.stop)} · T1 ${money(signal.targets.t1)} · T2 ${money(signal.targets.t2)}`);
  }
  lines.push(`Lot ${signal.lot ?? "–"}`);
  lines.push("");
  lines.push("<i>Strike/expiry are derived from price only — no option chain, IV or OI data. Verify with your broker. Not investment advice.</i>");

  return lines.join("\n");
}

export interface AlerterOptions {
  minScore: number;
  maxPerDay: number;
  cooldownSeconds: number;
  onlyDuringSession: boolean;
}

export interface NotifyContext {
  date: string;
  clock: string;
  isSession: boolean;
}

export interface NotifyResult {
  sent: boolean;
  reason?: string;
}

/**
 * Applies alert policy (score floor, daily cap, per-symbol cooldown) and formats
 * the message. Sending is injected so it can be tested without the network.
 */
export class SignalAlerter {
  private day: string | null = null;
  private sentToday = 0;
  private readonly lastSent = new Map<string, number>();
  private lastError: string | null = null;
  private lastSkip: string | null = null;

  constructor(
    private readonly send: (text: string) => Promise<SendResult>,
    private readonly options: AlerterOptions,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get status(): Omit<AlertStatus, "enabled" | "reason"> {
    return { sentToday: this.sentToday, lastError: this.lastError };
  }

  get skipReason(): string | null {
    return this.lastSkip;
  }

  /** Call at the start of each poll cycle so transient send errors don't stick around forever. */
  clearError(): void {
    this.lastError = null;
  }

  private rollover(date: string): void {
    if (this.day !== date) {
      this.day = date;
      this.sentToday = 0;
    }
  }

  /** Sends a one-off message, ignoring score/cooldown policy. */
  async sendTest(clock: string): Promise<NotifyResult> {
    const result = await this.send(
      `<b>ORB Screener</b> test alert\nAlerts are wired up correctly. Market clock ${esc(clock)} IST.\n<i>Not investment advice.</i>`,
    );
    if (!result.ok) {
      this.lastError = result.error ?? "unknown error";
      return { sent: false, reason: result.error };
    }
    return { sent: true };
  }

  /**
   * Operational notices (armed, stale feed, daily summary). These bypass the
   * signal policy - they are not trade alerts - but still de-duplicate by key.
   */
  async sendNotice(text: string, key: string, cooldownMs = 0): Promise<NotifyResult> {
    const previous = this.lastSent.get(key);
    if (previous !== undefined && this.now() - previous < cooldownMs) {
      return { sent: false, reason: "cooldown" };
    }
    const result = await this.send(text);
    if (!result.ok) {
      this.lastError = result.error ?? "unknown error";
      return { sent: false, reason: `send failed: ${this.lastError}` };
    }
    this.lastError = null;
    this.lastSent.set(key, this.now());
    return { sent: true };
  }

  async notify(signal: Signal, ctx: NotifyContext): Promise<NotifyResult> {
    this.lastSkip = null;

    if (this.options.onlyDuringSession && !ctx.isSession) {
      this.lastSkip = "outside trading hours";
      return { sent: false, reason: this.lastSkip };
    }
    if (signal.score < this.options.minScore) {
      this.lastSkip = `score below ${this.options.minScore}`;
      return { sent: false, reason: this.lastSkip };
    }

    this.rollover(ctx.date);
    if (this.sentToday >= this.options.maxPerDay) {
      this.lastSkip = "daily cap reached";
      return { sent: false, reason: this.lastSkip };
    }

    const key = `${signal.symbol}:${signal.side}`;
    const previous = this.lastSent.get(key);
    const cooldownMs = this.options.cooldownSeconds * 1000;
    if (previous !== undefined && this.now() - previous < cooldownMs) {
      this.lastSkip = "cooldown";
      return { sent: false, reason: this.lastSkip };
    }

    const result = await this.send(formatSignal(signal, ctx.clock));
    if (!result.ok) {
      this.lastError = result.error ?? "unknown error";
      return { sent: false, reason: `send failed: ${this.lastError}` };
    }

    this.lastError = null;
    this.sentToday += 1;
    this.lastSent.set(key, this.now());
    return { sent: true };
  }
}

export interface AlertResolution {
  alerter: SignalAlerter | null;
  enabled: boolean;
  reason: string | null;
}

/** Builds an alerter from config + environment, or explains why alerts are off. */
export function resolveAlerter(
  config: TelegramAlertConfig,
  env: NodeJS.ProcessEnv,
  now: () => number = () => Date.now(),
): AlertResolution {
  if (!config.enabled) return { alerter: null, enabled: false, reason: "disabled in config" };

  const token = env[config.botTokenEnv]?.trim();
  const chatId = env[config.chatIdEnv]?.trim();
  if (!token || !chatId) {
    const missing = [!token && config.botTokenEnv, !chatId && config.chatIdEnv].filter(Boolean).join(", ");
    return { alerter: null, enabled: false, reason: `missing ${missing}` };
  }

  const client = new TelegramClient(token, chatId);
  const alerter = new SignalAlerter(
    (text) => client.sendMessage(text),
    {
      minScore: config.minScore,
      maxPerDay: config.maxPerDay,
      cooldownSeconds: config.cooldownSeconds,
      onlyDuringSession: config.onlyDuringSession,
    },
    now,
  );
  return { alerter, enabled: true, reason: null };
}

