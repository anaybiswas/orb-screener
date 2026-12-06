#!/usr/bin/env node
/**
 * Replaces the screened universe with your own symbol list.
 *
 *   node scripts/import-universe.mjs my-list.csv
 *   node scripts/import-universe.mjs my-list.txt
 *   node scripts/import-universe.mjs broker-export.csv --column tradingsymbol
 *
 * Accepts CSV/TSV or a plain one-symbol-per-line list. Symbols are normalised
 * (NSE: prefix and -EQ/-BE suffixes stripped) and intersected with the current
 * F&O list, so anything without an F&O contract is reported instead of quietly
 * being screened.
 *
 * Output: data/universe.custom.json - delete it to fall back to the index lists.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function usage(message) {
  if (message) console.error(`error: ${message}\n`);
  console.error("usage: node scripts/import-universe.mjs <file.csv|file.txt> [--column NAME]");
  process.exit(1);
}

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const columnFlag = args.indexOf("--column");
const forcedColumn = columnFlag >= 0 ? args[columnFlag + 1] : null;
if (!file) usage("no input file given");

const raw = (await readFile(file, "utf8")).replace(/^\uFEFF/, "");

function normalise(value) {
  return value
    .trim()
    .replace(/^"|"$/g, "")
    .replace(/^NSE:/i, "")
    .replace(/\s*[-_](EQ|BE|BL|BT|IL|IQ)$/i, "")
    .replace(/\s+EQ$/i, "")
    .toUpperCase();
}

/** Returns candidate symbols from the file. */
function extract(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length);
  if (!lines.length) return [];

  const delimiter = ["\t", ",", ";"].find((d) => (lines[0] ?? "").includes(d));
  const cols = (line) => line.split(delimiter ?? ",").map((c) => c.trim().replace(/^"|"$/g, ""));

  const header = cols(lines[0]);
  const looksLikeHeader = header.some((h) => /^(symbol|tradingsymbol|ticker|scrip|nsecode)$/i.test(h));

  if (!looksLikeHeader) {
    // Plain list: one symbol per line.
    return lines.map(normalise).filter(Boolean);
  }

  const wanted = forcedColumn ?? header.find((h) => /^(symbol|tradingsymbol|ticker|scrip|nsecode)$/i.test(h));
  const index = header.findIndex((h) => h.toLowerCase() === String(wanted).toLowerCase());
  if (index < 0) usage(`column "${wanted}" not found; header is: ${header.join(", ")}`);

  return lines
    .slice(1)
    .map((line) => normalise(cols(line)[index] ?? ""))
    .filter(Boolean);
}

const universe = JSON.parse(await readFile(join(ROOT, "data", "universe.json"), "utf8"));
const fno = new Set(Object.keys(universe.fno));

const requested = [...new Set(extract(raw))];
const matched = requested.filter((s) => fno.has(s));
const unmatched = requested.filter((s) => !fno.has(s));

if (!matched.length) {
  console.error(`none of the ${requested.length} symbols in ${file} have an F&O contract.`);
  console.error(`first few rejected: ${unmatched.slice(0, 10).join(", ")}`);
  process.exit(1);
}

await mkdir(join(ROOT, "data"), { recursive: true });
await writeFile(
  join(ROOT, "data", "universe.custom.json"),
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      source: file,
      column: forcedColumn ?? "auto",
      symbols: matched,
      rejected: unmatched,
    },
    null,
    2,
  ) + "\n",
);

console.log(`imported ${matched.length} symbols from ${file}`);
console.log(`  kept    : ${matched.slice(0, 12).join(", ")}${matched.length > 12 ? ", …" : ""}`);
console.log(`  rejected: ${unmatched.length} (no F&O contract)${unmatched.length ? ` -> ${unmatched.slice(0, 12).join(", ")}${unmatched.length > 12 ? ", …" : ""}` : ""}`);
console.log(`wrote data/universe.custom.json - restart the server to apply.`);
