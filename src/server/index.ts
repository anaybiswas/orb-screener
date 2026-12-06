import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { join } from "node:path";
import express from "express";
import { loadConfig, saveConfigPatch } from "../config.js";
import { Universe } from "../data/universe.js";
import { ScreenerEngine } from "../engine.js";
import { PUBLIC_DIR } from "../paths.js";
import type { AppConfig } from "../types.js";
import { loadDotEnv } from "../util/env.js";

async function main(): Promise<void> {
  loadDotEnv();
  const config = await loadConfig();
  const universe = await Universe.load();
  const engine = new ScreenerEngine(config, universe);

  await engine.init();
  engine.startHistoryBootstrap();
  engine.start();

  const app = express();
  app.use(express.json({ limit: "256kb" }));

  app.get("/api/snapshot", (_req, res) => {
    res.json(engine.getSnapshot());
  });

  app.get("/api/state", (_req, res) => {
    res.json(engine.getSnapshot().state);
  });

  app.get("/api/signals", (_req, res) => {
    res.json(engine.getSnapshot().signals);
  });

  app.get("/api/config", (_req, res) => {
    res.json(engine.configRef);
  });

  app.patch("/api/config", async (req, res) => {
    try {
      const next = await saveConfigPatch(req.body as Partial<AppConfig>);
      engine.setConfig(next);
      res.json({ ok: true, config: next });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post("/api/alerts/test", async (_req, res) => {
    const result = await engine.testAlert();
    res.status(result.ok ? 200 : 502).json(result);
  });

  app.post("/api/refresh", async (_req, res) => {
    try {
      const snapshot = await engine.refreshNow();
      res.json({ ok: true, state: snapshot.state });
    } catch (err) {
      res.status(502).json({ ok: false, error: (err as Error).message });
    }
  });

  // Server-sent events: push a snapshot after every poll.
  app.get("/api/events", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`retry: 3000\n\n`);
    const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    send(engine.getSnapshot());

    const listener = (snapshot: unknown) => send(snapshot);
    engine.on("snapshot", listener);
    const heartbeat = setInterval(() => res.write(`: ping\n\n`), 25_000);

    req.on("close", () => {
      clearInterval(heartbeat);
      engine.off("snapshot", listener);
    });
  });

  if (!existsSync(join(PUBLIC_DIR, "app.js"))) {
    console.warn("[orb] public/app.js missing - run `npm run build` to compile the dashboard");
  }
  app.use(express.static(PUBLIC_DIR, { extensions: ["html"] }));

  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error("[orb] request failed:", err.message);
    res.status(500).json({ ok: false, error: err.message });
  });

  const server = createServer(app);
  const port = Number(process.env.PORT) || config.server.port;
  server.listen(port, () => {
    console.log(`[orb] dashboard   http://0.0.0.0:${port}`);
    console.log(`[orb] universe    ${engine.universeSize} F&O symbols across ${config.universe.indices.join(", ")}`);
    console.log(`[orb] feed        ${config.mcp.market.url}`);
    console.log(`[orb] history     ${config.mcp.history.url}`);
  });

  const shutdown = () => {
    engine.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[orb] fatal:", (err as Error).stack ?? err);
  process.exit(1);
});
