import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ROOT } from "../paths.js";

/**
 * CSV logger - no authentication required. Writes every signal to a local CSV
 * file so you can import it into Google Sheets, Excel, or any tracking tool.
 *
 * Columns: timestamp, symbol, side, state, ltp, breakoutPct, rvol, score,
 *          conditionsPassed, totalConditions, strike, stop, t1, t2, lot,
 *          outcome (empty - fill in manually: Bullseye / Fake / Pending)
 */
export class CsvSignalLogger {
  private readonly file: string;
  private headerWritten = false;

  constructor(file = join(ROOT, "data", "signals-log.csv")) {
    this.file = file;
  }

  async log(signal: {
    symbol: string;
    side: string;
    state: string;
    ltp: number;
    breakoutPct: number | null;
    rvol: number | null;
    score: number;
    conditionsPassed: number;
    totalConditions: number;
    strike: { strike: number; optionType: string } | null;
    targets: { stop: number; t1: number; t2: number } | null;
    lot: number | null;
    firstSeenAt: string;
  }): Promise<void> {
    const row = this.formatRow(signal);

    if (!this.headerWritten) {
      await this.writeHeader();
      this.headerWritten = true;
    }

    await appendFile(this.file, row + "\n");
  }

  private writeHeader(): Promise<void> {
    const header =
      "timestamp,symbol,side,state,ltp,breakoutPct,rvol,score,conditionsPassed,totalConditions,strike,optionType,stop,t1,t2,lot,outcome,notes\n";
    return appendFile(this.file, header);
  }

  private formatRow(s: {
    symbol: string;
    side: string;
    state: string;
    ltp: number;
    breakoutPct: number | null;
    rvol: number | null;
    score: number;
    conditionsPassed: number;
    totalConditions: number;
    strike: { strike: number; optionType: string } | null;
    targets: { stop: number; t1: number; t2: number } | null;
    lot: number | null;
    firstSeenAt: string;
  }): string {
    const esc = (v: string | number | null | undefined): string => {
      if (v === null || v === undefined) return "";
      const s = String(v);
      if (s.includes(",") || s.includes('"') || s.includes("\n")) {
        return `"${s.replace(/"/g, '""')}"`;
      }
      return s;
    };

    return [
      s.firstSeenAt,
      esc(s.symbol),
      esc(s.side),
      esc(s.state),
      s.ltp,
      s.breakoutPct === null ? "" : s.breakoutPct.toFixed(2),
      s.rvol === null ? "" : s.rvol.toFixed(2),
      s.score.toFixed(1),
      s.conditionsPassed,
      s.totalConditions,
      s.strike?.strike ?? "",
      s.strike?.optionType ?? "",
      s.targets?.stop ?? "",
      s.targets?.t1 ?? "",
      s.targets?.t2 ?? "",
      s.lot ?? "",
      "", // outcome - fill in manually: Bullseye / Fake / Pending
      "", // notes
    ].join(",");
  }
}
