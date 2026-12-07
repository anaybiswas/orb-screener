/**
 * Send a Telegram message from OpenCode via @OptimusTerminusBot (NEW bot).
 *
 * This is separate from the ORB screener's TradeX bot alerts.
 *
 * Usage:
 *   npx tsx scripts/opencode-telegram.ts "Your message here"
 *
 * Bot: @OptimusTerminusBot
 * Chat ID: 5816043556
 */
export {};

const BOT_TOKEN = "9004406712:AAEk46aoGELtxYTHxjrlx7c6yzhNP_nPuNQ";
const CHAT_ID = "5816043556";
const message = process.argv.slice(2).join(" ") || "Hello from OpenCode";

const text = encodeURIComponent(message);
const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage?chat_id=${CHAT_ID}&text=${text}&parse_mode=HTML`;

try {
  const res = await fetch(url);
  const json = await res.json();
  if (json.ok) {
    console.log("✓ Message sent to Telegram (@OptimusTerminusBot)");
  } else {
    console.error("✗ Telegram error:", json.description);
    process.exit(1);
  }
} catch (err) {
  console.error("✗ Network error:", (err as Error).message);
  process.exit(1);
}
