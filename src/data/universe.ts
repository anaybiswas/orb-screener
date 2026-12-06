import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DATA_DIR, HOLIDAYS_PATH, UNIVERSE_PATH } from "../paths.js";
import type { UniverseFile } from "../types.js";

interface CustomUniverse {
  generatedAt: string;
  source: string;
  symbols: string[];
  rejected?: string[];
}

export class Universe {
  private constructor(
    readonly file: UniverseFile,
    readonly holidays: Set<string>,
    readonly custom: CustomUniverse | null,
  ) {}

  static async load(universePath = UNIVERSE_PATH, holidaysPath = HOLIDAYS_PATH): Promise<Universe> {
    const raw = JSON.parse(await readFile(universePath, "utf8")) as UniverseFile;
    if (!Array.isArray(raw.screened) || !raw.screened.length) {
      throw new Error(`${universePath} has no screened symbols - run: npm run refresh:universe`);
    }

    const holidays = new Set<string>();
    try {
      const parsed = JSON.parse(await readFile(holidaysPath, "utf8")) as { holidays?: string[] };
      for (const d of parsed.holidays ?? []) holidays.add(d);
    } catch {
      // No holiday file is fine: staleness detection still protects against
      // screening on a closed-market snapshot.
    }

    let custom: CustomUniverse | null = null;
    try {
      const parsed = JSON.parse(await readFile(join(DATA_DIR, "universe.custom.json"), "utf8")) as CustomUniverse;
      if (Array.isArray(parsed.symbols) && parsed.symbols.length) custom = parsed;
    } catch {
      // No custom list: fall back to the index-derived universe.
    }

    return new Universe(raw, holidays, custom);
  }

  /**
   * Symbols to screen. A custom imported list is authoritative; otherwise this
   * is the F&O-enabled intersection of the requested indices.
   */
  symbolsFor(indices: string[]): string[] {
    if (this.custom) {
      return this.custom.symbols.filter((s) => s in this.file.fno).sort();
    }
    const wanted = new Set(indices.map((i) => i.toUpperCase()));
    const allowed = new Set<string>();
    for (const name of wanted) {
      for (const symbol of this.file.indices[name] ?? []) allowed.add(symbol.toUpperCase());
    }
    return [...allowed].filter((s) => s in this.file.fno).sort();
  }

  indicesOf(symbol: string): string[] {
    const s = symbol.toUpperCase();
    return Object.entries(this.file.indices)
      .filter(([, list]) => list.includes(s))
      .map(([name]) => name);
  }

  lotOf(symbol: string): number | null {
    return this.file.fno[symbol.toUpperCase()]?.lot ?? null;
  }

  isHoliday(date: string): boolean {
    return this.holidays.has(date);
  }

  get generatedAt(): string {
    return this.file.generatedAt;
  }

  get counts(): UniverseFile["counts"] {
    return this.file.counts;
  }

  get isCustom(): boolean {
    return this.custom !== null;
  }
}
