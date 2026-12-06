import { copyFile, mkdir } from "node:fs/promises";
import { build } from "esbuild";

const shared = {
  bundle: true,
  sourcemap: true,
  logLevel: "info",
};

await mkdir("public", { recursive: true });

await build({
  ...shared,
  entryPoints: ["src/server/index.ts"],
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: "dist/server.js",
  external: ["express"],
});

await build({
  ...shared,
  entryPoints: ["web/main.ts"],
  platform: "browser",
  format: "esm",
  target: "es2020",
  outfile: "public/app.js",
});

await copyFile("web/index.html", "public/index.html");
await copyFile("web/style.css", "public/style.css");

console.log("[build] dist/server.js + public/{index.html,app.js,style.css}");
