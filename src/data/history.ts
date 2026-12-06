import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { mapLimit, type ToolCaller } from "../mcp/client.js";
import { CACHE_DIR } from "../paths.js";
import type { HistoryStats } from "../types.js";

const DEFAULT_CACHE_FILE = `${CACHE_DIR}/history.json`;

interface VolumeAnalysis {
  symbol?: string;
  avg_volume?: number;
  days_analysed?: number;
}

interface Volatility {
  daily_volatility_pct?: number;
  annualized_volatility_pct?: number;
}

interface CacheShape {
  generatedAt: string;
  days: number;
  stats: Record<string, HistoryStats>;
}

/**
 * Per-symbol 20-day average volume and volatility, fetched from the history
 * server and cached on disk. Bootstrapping is slow (one call pair per symbol)
 * so it runs in the background and the screener degrades gracefully until it
 * is populated.
 */
export class HistoryStore {
  private stats = new Map<string, HistoryStats>();
  private loadedAt: string | null = null;
  private progessListeners = new Set<(loaded: number, total: number) => void>();
  private inFlight = false;

  private readonly cacheFile: string | null;

  constructor(
    private readonly client: ToolCaller,
    private readonly refreshHours = 12,
    cacheFile: string | null = DEFAULT_CACHE_FILE,
  ) {
    this.cacheFile = cacheFile;
  }

  /** Symbols that actually have usable volume history. */
  get size(): number {
    let count = 0;
    for (const entry of this.stats.values()) if (entry.avgVolume20d !== null) count += 1;
    return count;
  }

  get(symbol: string): HistoryStats | undefined {
    return this.stats.get(symbol.toUpperCase());
  }

  onProgress(listener: (loaded: number, total: number) => void): () => void {
    this.progessListeners.add(listener);
    return () => this.progessListeners.delete(listener);
  }

  async load(): Promise<void> {
    try {
      if (!this.cacheFile) return;
      const parsed = JSON.parse(await readFile(this.cacheFile, "utf8")) as CacheShape;
      for (const [symbol, value] of Object.entries(parsed.stats ?? {})) {
        this.stats.set(symbol, value);
      }
      this.loadedAt = parsed.generatedAt ?? null;
    } catch {
      this.loadedAt = null;
    }
  }

  private isFresh(entry: HistoryStats | undefined): boolean {
    if (!entry) return false;
    // A null average volume means the fetch failed, so retry it rather than
    // treating the symbol as done.
    if (entry.avgVolume20d === null) return false;
    const ageMs = Date.now() - Date.parse(entry.fetchedAt);
    return Number.isFinite(ageMs) && ageMs < this.refreshHours * 3_600_000;
  }

  /** Fetches stats for any symbol that is missing or stale. Safe to call repeatedly. */
  async bootstrap(symbols: string[], days: number, concurrency: number): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const pending = symbols.filter((s) => !this.isFresh(this.get(s)));
      if (!pending.length) return;
      let done = 0;
      const total = pending.length;
      await mapLimit(pending, concurrency, async (symbol) => {
        try {
          const [volume, vol] = await Promise.all([
            this.client.callTool<VolumeAnalysis>("get_volume_analysis", { symbol, days }).catch(() => null),
            this.client.callTool<Volatility>("get_volatility", { symbol, days }).catch(() => null),
          ]);
          const avgVolume = Number(volume?.avg_volume);
          const annualVol = Number(vol?.annualized_volatility_pct);
          const dailyVol = Number(vol?.daily_volatility_pct);
          this.stats.set(symbol, {
            symbol,
            avgVolume20d: Number.isFinite(avgVolume) && avgVolume > 0 ? avgVolume : null,
            annualVolPct: Number.isFinite(annualVol) ? annualVol : null,
            dailyVolPct: Number.isFinite(dailyVol) ? dailyVol : null,
            fetchedAt: new Date().toISOString(),
          });
        } catch {
          // Keep whatever was cached; the scorer treats missing stats as neutral.
        } finally {
          done += 1;
          for (const listener of this.progessListeners) listener(done, total);
        }
      });
      await this.persist(days);
    } finally {
      this.inFlight = false;
    }
  }

  async persist(days: number): Promise<void> {
    if (!this.cacheFile) return;
    await mkdir(dirname(this.cacheFile), { recursive: true });
    const payload: CacheShape = {
      generatedAt: new Date().toISOString(),
      days,
      stats: Object.fromEntries([...this.stats].filter(([, v]) => this.isFresh(v))),
    };
    await writeFile(this.cacheFile, JSON.stringify(payload, null, 2) + "\n");
    this.loadedAt = payload.generatedAt;
  }

  get lastLoadedAt(): string | null {
    return this.loadedAt;
  }
}
