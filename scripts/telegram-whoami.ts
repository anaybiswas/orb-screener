/**
 * Prints the chat ids that have recently messaged your bot, so you can copy one
 * into .env as TELEGRAM_CHAT_ID.
 *
 *   npm run telegram:whoami
 *
 * Reads TELEGRAM_BOT_TOKEN from .env or the environment. Nothing is sent.
 */
import { loadDotEnv } from "../src/util/env.js";

loadDotEnv();

const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
if (!token) {
  console.error("No TELEGRAM_BOT_TOKEN. Copy .env.example to .env and paste the token from @BotFather.");
  process.exit(1);
}

const api = (method: string): string => `https://api.telegram.org/bot${token}/${method}`;

try {
  const me = await (await fetch(api("getMe"))).json();
  if (!me.ok) {
    console.error(`Token rejected by Telegram: ${me.description ?? "unknown error"}`);
    process.exit(1);
  }
  console.log(`Bot: @${me.result.username} (${me.result.first_name})\n`);

  const updates = await (await fetch(api("getUpdates"))).json();
  if (!updates.ok) {
    console.error(`getUpdates failed: ${updates.description ?? "unknown error"}`);
    process.exit(1);
  }

  const chats = new Map();
  for (const update of updates.result ?? []) {
    const chat = update.message?.chat ?? update.channel_post?.chat ?? update.my_chat_member?.chat;
    if (chat) chats.set(chat.id, chat);
  }

  if (chats.size === 0) {
    console.log("No chats found. Open Telegram, send your bot a message (e.g. \"hi\"), then run this again.");
  } else {
    console.log("Chats that have messaged this bot:\n");
    for (const chat of chats.values()) {
      const label = chat.title ?? [chat.first_name, chat.last_name].filter(Boolean).join(" ") ?? chat.username ?? chat.type;
      console.log(`  TELEGRAM_CHAT_ID=${chat.id}    ${label} (${chat.type})`);
    }
    console.log("\nCopy one line into .env, then restart the screener.");
  }
} catch (err) {
  console.error(`Network error: ${(err as Error).message}`);
  process.exit(1);
}
