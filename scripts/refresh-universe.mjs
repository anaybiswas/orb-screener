#!/usr/bin/env node
/**
 * Builds data/universe.json from official NSE archives.
 *
 * Sources (public, no cookies):
 *   - fo_mktlots.csv          -> F&O enabled underlyings + contract lot sizes
 *   - ind_nifty50list.csv     -> Nifty 50 constituents
 *   - ind_nifty100list.csv    -> Nifty 100 constituents
 *   - ind_nifty200list.csv    -> Nifty 200 constituents
 *   - ind_niftybanklist.csv   -> Bank Nifty constituents
 */
import { writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://nsearchives.nseindia.com/content";
const HEADERS = { "User-Agent": "Mozilla/5.0", Accept: "text/csv,*/*" };

const INDEX_FILES = {
  NIFTY50: `${BASE}/indices/ind_nifty50list.csv`,
  NIFTY100: `${BASE}/indices/ind_nifty100list.csv`,
  NIFTY200: `${BASE}/indices/ind_nifty200list.csv`,
  BANKNIFTY: `${BASE}/indices/ind_niftybanklist.csv`,
};

const INDEX_UNDERLYING = /^(NIFTY|BANKNIFTY|FINNIFTY|MIDCPNIFTY|NIFTYNXT50)/;

async function fetchText(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return (await res.text()).replace(/^\uFEFF/, "");
}

/** Minimal CSV splitter that tolerates quoted fields. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field.trim()); field = ""; }
    else if (c === "\n") { row.push(field.trim()); rows.push(row); row = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field.length || row.length) { row.push(field.trim()); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.length));
}

function constituents(text) {
  const rows = parseCsv(text);
  const header = rows.shift().map((h) => h.toLowerCase());
  const symCol = header.indexOf("symbol");
  if (symCol < 0) throw new Error("no Symbol column in index constituent file");
  return [...new Set(rows.map((r) => (r[symCol] || "").toUpperCase()).filter(Boolean))];
}

/** fo_mktlots.csv: UNDERLYING, SYMBOL, <MONTH columns...>. First month column = current lot size. */
function parseLots(text) {
  const rows = parseCsv(text);
  const header = rows.shift().map((h) => h.toUpperCase());
  const symCol = header.indexOf("SYMBOL");
  const undCol = header.indexOf("UNDERLYING");
  if (symCol < 0) throw new Error("no SYMBOL column in fo_mktlots.csv");
  const lotCol = header.findIndex((h, i) => i > symCol && /^[A-Z]{3}-\d{2}$/.test(h));
  if (lotCol < 0) throw new Error("no contract-month column in fo_mktlots.csv");

  const stocks = {};
  const indexUnderlyings = {};
  for (const r of rows) {
    const symbol = (r[symCol] || "").toUpperCase();
    const lot = Number((r[lotCol] || "").replace(/[^0-9]/g, ""));
    if (!symbol || !lot) continue;
    const entry = { lot, underlying: r[undCol] || symbol };
    if (INDEX_UNDERLYING.test(symbol)) indexUnderlyings[symbol] = entry;
    else stocks[symbol] = entry;
  }
  return { stocks, indexUnderlyings, lotColumn: header[lotCol] };
}

const [lotsText, ...indexTexts] = await Promise.all([
  fetchText(`${BASE}/fo/fo_mktlots.csv`),
  ...Object.values(INDEX_FILES).map(fetchText),
]);

const { stocks, indexUnderlyings, lotColumn } = parseLots(lotsText);
const indices = {};
Object.keys(INDEX_FILES).forEach((name, i) => { indices[name] = constituents(indexTexts[i]); });

// Screened universe = F&O enabled AND inside one of the requested indices.
const fnoSymbols = new Set(Object.keys(stocks));
const inIndices = new Set(Object.values(indices).flat());
const candidates = [...inIndices].filter((s) => fnoSymbols.has(s)).sort();
const skipped = [...inIndices].filter((s) => !fnoSymbols.has(s)).sort();

const universe = {
  generatedAt: new Date().toISOString(),
  sources: { lots: `${BASE}/fo/fo_mktlots.csv`, indices: INDEX_FILES, lotColumn },
  counts: {
    fnoStocks: Object.keys(stocks).length,
    fnoIndexUnderlyings: Object.keys(indexUnderlyings).length,
    indices: Object.fromEntries(Object.entries(indices).map(([k, v]) => [k, v.length])),
    candidates: candidates.length,
    inIndicesButNotFno: skipped.length,
  },
  // Symbols in an index but without F&O - surfaced for transparency, never screened.
  inIndicesButNotFno: skipped,
  fno: stocks,
  fnoIndices: indexUnderlyings,
  indices,
  screened: candidates,
};

await mkdir(join(ROOT, "data"), { recursive: true });
await writeFile(join(ROOT, "data", "universe.json"), JSON.stringify(universe, null, 2) + "\n");

console.log(`wrote data/universe.json`);
console.log(`  lot column        : ${lotColumn}`);
console.log(`  F&O stock symbols : ${universe.counts.fnoStocks}`);
console.log(`  index constituents: ${JSON.stringify(universe.counts.indices)}`);
console.log(`  screened set      : ${candidates.length} (F&O ∩ indices, deduped)`);
console.log(`  excluded (no F&O) : ${skipped.length} -> ${skipped.join(", ") || "none"}`);
