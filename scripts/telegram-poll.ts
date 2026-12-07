/**
 * Two-way Telegram bridge for OpenCode.
 *
 * Polls @OptimusTerminusBot for incoming messages and prints them.
 * Type a reply in this terminal and it gets sent back to the user.
 *
 * Usage:
 *   npm run telegram:poll
 *
 * Press Ctrl+C to stop.
 */
import { createInterface } from "node:readline";

const BOT_TOKEN = "9004406712:AAEk46aoGELtxYTHxjrlx7c6yzhNP_nPuNQ";
const CHAT_ID = "5816043556";
const POLL_INTERVAL_MS = 3000;

let offset: number | undefined;

const log = (msg: string): void => {
  const ts = new Date().toLocaleTimeString("en-IN", { hour12: false });
  console.log(`[${ts}] ${msg}`);
};

const sendMessage = async (text: string): Promise<void> => {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: CHAT_ID, text, parse_mode: "HTML" }),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(json.description ?? `HTTP ${res.status}`);
};

const poll = async (): Promise<void> => {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/getUpdates?timeout=25&limit=100${offset ? `&offset=${offset}` : ""}`;
  try {
    const res = await fetch(url);
    const json = await res.json();
    if (!json.ok) {
      log(`Poll error: ${json.description}`);
      return;
    }
    for (const update of json.result ?? []) {
      offset = update.update_id + 1;
      const message = update.message ?? update.channel_post;
      if (!message) continue;
      const from = message.from?.first_name ?? "unknown";
      const text = message.text ?? "[non-text message]";
      log(`\n━━━ New message from ${from} ━━━`);
      log(text);
      log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n");
      log("Type your reply and press Enter (or Ctrl+C to quit):");
    }
  } catch (err) {
    log(`Poll failed: ${(err as Error).message}`);
  }
};

const rl = createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: "> ",
});

const start = async (): Promise<void> => {
  log("Telegram poller started — listening for messages to @OptimusTerminusBot");
  log(`Chat ID: ${CHAT_ID}\n`);

  rl.prompt();

  rl.on("line", async (line: string) => {
    const input = line.trim();
    if (!input) {
      rl.prompt();
      return;
    }
    if (input === "/quit" || input === "/exit") {
      log("Stopped.");
      rl.close();
      process.exit(0);
    }
    try {
      await sendMessage(input);
      log("✓ Sent reply");
    } catch (err) {
      log(`✗ Send failed: ${(err as Error).message}`);
    }
    rl.prompt();
  });

  rl.on("close", () => {
    log("Stopped.");
    process.exit(0);
  });

  // Poll loop
  while (true) {
    await poll();
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
};

start().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
