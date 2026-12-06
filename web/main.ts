/** Dashboard client. Receives full snapshots over SSE and re-renders. */

interface Quote {
  symbol: string;
  ltp: number;
  prevClose: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  turnoverCr: number;
  timestamp: string;
}

interface Strike {
  strike: number;
  optionType: "CE" | "PE";
  expiry: string;
  note: string;
}

interface Candidate {
  symbol: string;
  side: "call" | "put" | null;
  state: string;
  quote: Quote;
  openingRange: { high: number; low: number; capturedAt: string } | null;
  breakoutPct: number | null;
  rvol: number | null;
  atrPct: number | null;
  gapPct: number;
  turnoverCr: number;
  score: number;
  reasons: string[];
  strike: Strike | null;
  targets: { stop: number; t1: number; t2: number } | null;
  indices: string[];
  lot: number | null;
}

interface Snap {
  state: {
    phase: string;
    istTime: string;
    marketDate: string;
    rangeCapturedAt: string | null;
    rangeSource: "opening" | "approximate" | null;
    lastPollAt: string | null;
    feedTimestamp: string | null;
    feedSource: "market" | "history" | null;
    quotesBySource: { market: number; history: number };
    stale: boolean;
    staleReason: string | null;
    universeSize: number;
    quotesSeen: number;
    historyLoaded: number;
    errors: string[];
    alerts: { enabled: boolean; reason: string | null; sentToday: number; lastError: string | null };
    summary: { call: number; put: number; inside: number; failed: number };
    config: {
      session: { rangeMinutes: number; pollSeconds: number };
      filters: { breakoutBufferPct: number; minRvol: number; minTurnoverCr: number };
      score: { profile: string };
      universe: { indices: string[] };
    };
  };
  candidates: Candidate[];
  signals: Candidate[];
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const PHASES: Record<string, { label: string; cls: string }> = {
  "pre-open": { label: "pre-open", cls: "pill-off" },
  "capturing-range": { label: "capturing opening range", cls: "pill-warn" },
  live: { label: "live", cls: "pill-live" },
  "after-cutoff": { label: "after cutoff — no new entries", cls: "pill-warn" },
  closed: { label: "market closed", cls: "pill-off" },
  holiday: { label: "exchange holiday", cls: "pill-off" },
};

const fmt = (v: number | null | undefined, digits = 2): string =>
  v === null || v === undefined || !Number.isFinite(v) ? "–" : v.toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits });

const pct = (v: number | null | undefined): string => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  const cls = v > 0 ? "num-pos" : v < 0 ? "num-neg" : "muted";
  return `<span class="${cls}">${v > 0 ? "+" : ""}${v.toFixed(2)}%</span>`;
};

const sign = (v: number | null | undefined): string => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  return `<span class="${v > 0 ? "num-pos" : "muted"}">${v.toFixed(2)}%</span>`;
};

let latest: Snap | null = null;
let filterText = "";

function istClock(): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date()) + " IST";
  } catch {
    return "--:--:-- IST";
  }
}

function renderNotices(snap: Snap): void {
  const el = $("notices");
  const parts: string[] = [];
  const s = snap.state;

  if (s.phase === "closed" || s.phase === "holiday" || s.phase === "pre-open") {
    parts.push(
      `Market is <strong>${PHASES[s.phase]?.label ?? s.phase}</strong>. Live ORB signals resume at 09:15 IST — the table below shows the last available snapshot.`,
    );
  }
  if (s.rangeSource === "approximate") {
    parts.push(
      `Opening range was <strong>approximated</strong> because the app started mid-session (captured ${s.rangeCapturedAt}). It is the day's range so far, not the first ${s.config.session.rangeMinutes} minutes — treat breakout figures as indicative.`,
    );
  }
  if (s.stale && s.staleReason) parts.push(`<strong>Stale data:</strong> ${s.staleReason}`);
  if (s.quotesBySource.history > 0 && s.quotesBySource.market > 0) {
    parts.push(
      `<strong>Partial feed:</strong> ${s.quotesBySource.history} of ${s.quotesSeen} symbols are using last-known prices from the history server because the live market feed didn't return them. RVOL/ATR for those symbols may be stale.`,
    );
  } else if (s.quotesBySource.history > 0 && s.quotesBySource.market === 0) {
    parts.push(
      `<strong>Live feed unavailable:</strong> all prices are last-known from the history server. No breakout signals will fire until the market feed returns.`,
    );
  }
  if (s.historyLoaded < s.universeSize && s.universeSize > 0) {
    parts.push(
      `Volume/volatility history loading in the background (${s.historyLoaded}/${s.universeSize}). RVOL and ATR show as neutral until it completes.`,
    );
  }
  for (const err of s.errors ?? []) parts.push(`Feed error: ${err}`);

  if (!s.alerts.enabled) {
    parts.push(
      `Telegram alerts are <strong>off</strong> — ${s.alerts.reason ?? "not configured"}. Put <code>TELEGRAM_BOT_TOKEN</code> and <code>TELEGRAM_CHAT_ID</code> in <code>.env</code>, then restart.`,
    );
  } else if (s.alerts.lastError) {
    parts.push(`<strong>Telegram error:</strong> ${s.alerts.lastError}`);
  }

  el.innerHTML = parts.map((p) => `<div class="notice">${p}</div>`).join("");
}

function stateTag(c: Candidate): string {
  const map: Record<string, string> = {
    call: '<span class="tag tag-call">CALL</span>',
    put: '<span class="tag tag-put">PUT</span>',
    inside: '<span class="tag">inside</span>',
    "failed-call": '<span class="tag tag-put">failed ↑</span>',
    "failed-put": '<span class="tag tag-put">failed ↓</span>',
  };
  return map[c.state] ?? `<span class="tag">${c.state}</span>`;
}

function signalTable(table: HTMLTableElement, rows: Candidate[], side: "call" | "put"): void {
  const head = `
    <thead><tr>
      <th>Symbol</th><th>LTP</th><th>OR high</th><th>OR low</th><th>Brk</th>
      <th>RVOL</th><th>ATR</th><th>Score</th><th>Suggestion</th><th>Stop</th><th>T1</th><th>T2</th>
    </tr></thead>`;

  if (!rows.length) {
    table.innerHTML = head + `<tbody><tr><td colspan="12" class="empty">No ${side} signals right now.</td></tr></tbody>`;
    return;
  }

  const body = rows
    .map((c) => {
      const s = c.strike;
      const suggestion = s
        ? `${fmt(s.strike, s.strike % 1 === 0 ? 0 : 2)} <span class="${side === "call" ? "tag tag-call" : "tag tag-put"}">${s.optionType}</span><div class="muted" style="font-size:10px">exp ${s.expiry}</div>`
        : "–";
      return `<tr title="${(c.reasons ?? []).join(" · ")}">
        <td class="sym">${c.symbol}</td>
        <td>${fmt(c.quote.ltp)}</td>
        <td>${fmt(c.openingRange?.high)}</td>
        <td>${fmt(c.openingRange?.low)}</td>
        <td>${sign(c.breakoutPct)}</td>
        <td>${c.rvol === null ? "–" : c.rvol.toFixed(1) + "x"}</td>
        <td>${c.atrPct === null ? "–" : c.atrPct.toFixed(1) + "%"}</td>
        <td class="score">${fmt(c.score, 1)}</td>
        <td>${suggestion}</td>
        <td>${fmt(c.targets?.stop)}</td>
        <td>${fmt(c.targets?.t1)}</td>
        <td>${fmt(c.targets?.t2)}</td>
      </tr>`;
    })
    .join("");

  table.innerHTML = head + `<tbody>${body}</tbody>`;
}

function watchlist(table: HTMLTableElement, rows: Candidate[]): void {
  const head = `
    <thead><tr>
      <th>Symbol</th><th>LTP</th><th>Chg</th><th>OR high</th><th>OR low</th><th>Brk</th>
      <th>RVOL</th><th>ATR</th><th>Gap</th><th>Turnover</th><th>Score</th><th>State</th><th>Indices</th>
    </tr></thead>`;

  const filtered = filterText ? rows.filter((c) => c.symbol.toLowerCase().includes(filterText)) : rows;
  if (!filtered.length) {
    table.innerHTML = head + `<tbody><tr><td colspan="13" class="empty">No symbols match.</td></tr></tbody>`;
    return;
  }

  const body = filtered
    .map((c) => {
      const chg = c.quote.prevClose > 0 ? ((c.quote.ltp - c.quote.prevClose) / c.quote.prevClose) * 100 : null;
      return `<tr>
        <td class="sym">${c.symbol}</td>
        <td>${fmt(c.quote.ltp)}</td>
        <td>${pct(chg)}</td>
        <td>${fmt(c.openingRange?.high)}</td>
        <td>${fmt(c.openingRange?.low)}</td>
        <td>${sign(c.breakoutPct)}</td>
        <td>${c.rvol === null ? "–" : c.rvol.toFixed(1) + "x"}</td>
        <td>${c.atrPct === null ? "–" : c.atrPct.toFixed(1) + "%"}</td>
        <td>${pct(c.gapPct)}</td>
        <td>₹${fmt(c.turnoverCr, 0)}cr</td>
        <td class="score">${c.score ? fmt(c.score, 1) : "–"}</td>
        <td>${stateTag(c)}</td>
        <td class="muted" style="font-size:11px">${c.indices.join(", ")}</td>
      </tr>`;
    })
    .join("");

  table.innerHTML = head + `<tbody>${body}</tbody>`;
}

function renderConfigForm(snap: Snap): void {
  const c = snap.state.config;
  const set = (id: string, value: string | number) => {
    const el = $<HTMLInputElement>(id);
    if (el && document.activeElement !== el) el.value = String(value);
  };
  set("cfg-range", c.session.rangeMinutes);
  set("cfg-buffer", c.filters.breakoutBufferPct);
  set("cfg-rvol", c.filters.minRvol);
  set("cfg-turnover", c.filters.minTurnoverCr);
  set("cfg-poll", c.session.pollSeconds);
  $<HTMLSelectElement>("cfg-profile").value = c.score.profile;
}

function render(snap: Snap): void {
  latest = snap;
  const s = snap.state;

  const phase = PHASES[s.phase] ?? { label: s.phase, cls: "pill-muted" };
  const pill = $("phase");
  pill.textContent = phase.label;
  pill.className = `pill ${phase.cls}`;

  $("clock").textContent = istClock();

  const alertsEl = $("alerts");
  if (s.alerts.enabled) {
    alertsEl.textContent = `alerts on · ${s.alerts.sentToday}`;
    alertsEl.className = "pill pill-live";
    alertsEl.title = `Telegram alerts enabled · ${s.alerts.sentToday} sent today`;
  } else {
    alertsEl.textContent = "alerts off";
    alertsEl.className = "pill pill-off";
    alertsEl.title = s.alerts.reason ?? "Telegram alerts disabled";
  }

  $("count-call").textContent = String(s.summary.call);
  $("count-put").textContent = String(s.summary.put);
  $("count-inside").textContent = String(s.summary.inside);
  $("count-failed").textContent = String(s.summary.failed);
  $("count-universe").textContent = `${s.quotesSeen}/${s.universeSize}`;
  $("count-history").textContent = `${s.historyLoaded}/${s.universeSize}`;

  const sourceTag = s.quotesBySource.history > 0
    ? ` (${s.quotesBySource.market} live · ${s.quotesBySource.history} last-known)`
    : "";
  $("watchlist-meta").textContent =
    `${s.quotesSeen} symbols · feed ${s.feedTimestamp ?? "–"} [${s.feedSource ?? "–"}${sourceTag}] · range ${s.rangeSource ?? "pending"}` +
    (s.rangeCapturedAt ? ` (${s.rangeCapturedAt})` : "");

  renderNotices(snap);

  const calls = snap.signals.filter((c) => c.side === "call");
  const puts = snap.signals.filter((c) => c.side === "put");
  signalTable($<HTMLTableElement>("table-call"), calls, "call");
  signalTable($<HTMLTableElement>("table-put"), puts, "put");
  watchlist($<HTMLTableElement>("table-all"), snap.candidates);
  renderConfigForm(snap);
}

async function saveSettings(): Promise<void> {
  const msg = $("save-msg");
  const btn = $<HTMLButtonElement>("save");
  btn.disabled = true;
  msg.textContent = "saving…";
  const body = {
    session: { rangeMinutes: Number($<HTMLInputElement>("cfg-range").value), pollSeconds: Number($<HTMLInputElement>("cfg-poll").value) },
    filters: {
      breakoutBufferPct: Number($<HTMLInputElement>("cfg-buffer").value),
      minRvol: Number($<HTMLInputElement>("cfg-rvol").value),
      minTurnoverCr: Number($<HTMLInputElement>("cfg-turnover").value),
    },
    score: { profile: $<HTMLSelectElement>("cfg-profile").value },
  };
  try {
    const res = await fetch("/api/config", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const json = (await res.json()) as { ok: boolean; error?: string };
    if (!json.ok) throw new Error(json.error ?? "save failed");
    msg.textContent = "saved — applies from the next poll";
    setTimeout(() => (msg.textContent = ""), 4000);
  } catch (err) {
    msg.textContent = `error: ${(err as Error).message}`;
  } finally {
    btn.disabled = false;
  }
}

function connect(): void {
  const source = new EventSource("/api/events");
  source.onmessage = (event) => {
    try {
      render(JSON.parse(event.data) as Snap);
    } catch (err) {
      console.error("bad snapshot", err);
    }
  };
  source.onerror = () => {
    $("phase").textContent = "reconnecting…";
    $("phase").className = "pill pill-warn";
  };
}

$("refresh").addEventListener("click", async (e) => {
  const btn = e.currentTarget as HTMLButtonElement;
  btn.disabled = true;
  try {
    await fetch("/api/refresh", { method: "POST" });
  } finally {
    btn.disabled = false;
  }
});

$("save").addEventListener("click", () => void saveSettings());

$("test-alert").addEventListener("click", async (e) => {
  const btn = e.currentTarget as HTMLButtonElement;
  const msg = $("save-msg");
  btn.disabled = true;
  msg.textContent = "sending test…";
  try {
    const res = await fetch("/api/alerts/test", { method: "POST" });
    const json = (await res.json()) as { ok: boolean; reason?: string };
    msg.textContent = json.ok ? "test sent — check Telegram" : `test failed: ${json.reason ?? "unknown"}`;
  } catch (err) {
    msg.textContent = `test failed: ${(err as Error).message}`;
  } finally {
    btn.disabled = false;
    setTimeout(() => (msg.textContent = ""), 6000);
  }
});

$<HTMLInputElement>("filter").addEventListener("input", (e) => {
  filterText = (e.target as HTMLInputElement).value.trim().toLowerCase();
  if (latest) watchlist($<HTMLTableElement>("table-all"), latest.candidates);
});

setInterval(() => {
  $("clock").textContent = istClock();
}, 1000);

connect();
