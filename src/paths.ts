import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Works both when running from source (tsx: <root>/src/...) and from the
 * esbuild bundle (<root>/dist/server.js) - both are one level below the root.
 */
export const ROOT = join(here, "..");
export const DATA_DIR = join(ROOT, "data");
export const CACHE_DIR = join(DATA_DIR, "cache");
export const CONFIG_PATH = join(ROOT, "config.json");
export const PUBLIC_DIR = join(ROOT, "public");
export const WEB_DIR = join(ROOT, "web");
export const UNIVERSE_PATH = join(DATA_DIR, "universe.json");
export const HOLIDAYS_PATH = join(DATA_DIR, "holidays.json");
